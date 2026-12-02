'use strict'

// HTTP loopback negotiation only. Imported by llm-stream-smoke; never self-runs.
const assert = require('assert/strict')
const http = require('http')
const { requestChat } = require('../src/main/agent/llm')
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key)
const tool = { type: 'function', function: { name: 'fixture_read', parameters: { type: 'object', properties: {} } } }
const supported = {
  supported: ['enable_thinking', 'tool_choice'], tool_calls: { tool_choice: ['auto', 'required'] },
  max_tokens_default: 'unbounded (backend managed)', max_tokens_cap: null
}

function success(response) {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n')
}
function failure(response, message, status = 400) {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ error: { message } }))
}
function bounded(promise, ms, label) {
  let timer
  return Promise.race([promise, new Promise((resolve, reject) => { timer = setTimeout(() => reject(Error(label)), ms) })])
    .finally(() => clearTimeout(timer))
}
async function fixture(options, run) {
  const state = { health: options.health, healthStatus: options.healthStatus || 200, healthRequests: [], chats: [], sockets: new Set() }
  const server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/health') {
      state.healthRequests.push({ path: request.url, authorization: request.headers.authorization })
      if (options.onHealth) return options.onHealth(request, response, state)
      response.writeHead(state.healthStatus, { 'content-type': 'application/json' })
      response.end(JSON.stringify(state.health))
      return
    }
    if (request.method !== 'POST') { response.writeHead(404); response.end(); return }
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', chunk => { raw += chunk })
    request.on('end', () => {
      let body
      try { body = JSON.parse(raw) } catch (_) { failure(response, 'invalid fixture body'); return }
      state.chats.push({ body, path: request.url })
      if (options.onChat) options.onChat(body, response, state)
      else success(response)
    })
  })
  server.on('connection', socket => { state.sockets.add(socket); socket.on('close', () => state.sockets.delete(socket)) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  state.baseURL = 'http://127.0.0.1:' + server.address().port + '/gateway/v1'
  state.send = (overrides = {}) => requestChat({
    settings: { baseURL: state.baseURL, model: options.model || 'local-planning-fixture', maxTokens: 32768, thinking: false, ...(overrides.settings || {}) },
    messages: [{ role: 'user', content: 'ordinary fixture request' }], tools: [tool],
    localPlanning: true, toolChoice: 'required', preferBackendOutputBudget: true,
    ...Object.fromEntries(Object.entries(overrides).filter(([key]) => key !== 'settings'))
  })
  try { await run(state) } finally {
    for (const socket of state.sockets) socket.destroy()
    await new Promise(resolve => server.close(resolve))
  }
}
function noControls(body) {
  assert(!own(body, 'enable_thinking'), 'unsupported thinking control must be omitted')
  assert(!own(body, 'tool_choice'), 'unsupported tool control must be omitted')
}

module.exports = async function localPlanningSmoke() {
  await fixture({ health: supported, model: 'negotiated-model' }, async state => {
    assert.equal((await state.send()).content, 'ok')
    const first = state.chats[0]
    assert.equal(first.path, '/gateway/v1/chat/completions')
    assert.equal(state.healthRequests[0].path, '/health', 'probe remains on the same origin, independently of API prefix')
    assert.equal(first.body.enable_thinking, false)
    assert.equal(first.body.tool_choice, 'required')
    assert(!own(first.body, 'max_tokens'), 'the conventional default ceiling yields to an explicitly unbounded local backend')
    assert(!own(first.body, 'localPlanning') && !own(first.body, 'preferBackendOutputBudget'), 'internal negotiation options never leak into model JSON')
    await state.send({ settings: { thinking: true }, tools: [] })
    assert.equal(state.chats[1].body.enable_thinking, true)
    assert(!own(state.chats[1].body, 'tool_choice'), 'required is never sent without actual tools')
    await state.send({ settings: { thinking: 'true' }, toolChoice: undefined })
    noControls(state.chats[2].body)
    for (const [overrides, expected] of [
      [{ maxTokens: 1024 }, 1024],
      [{ maxTokens: 32768 }, 32768],
      [{ settings: { maxTokens: 8192 } }, 8192],
      [{ preferBackendOutputBudget: false }, 32768]
    ]) {
      await state.send(overrides)
      assert.equal(state.chats[state.chats.length - 1].body.max_tokens, expected, 'explicit request budgets and custom settings remain authoritative')
    }
    assert.equal(state.healthRequests.length, 1, 'repeated planning requests use cached health metadata')
    await state.send({ localPlanning: false })
    const ordinary = state.chats[state.chats.length - 1].body
    noControls(ordinary)
    assert.equal(ordinary.max_tokens, 32768, 'ordinary requests keep their configured output budget')
    assert.equal(state.healthRequests.length, 1, 'ordinary requests do not probe health')
    await state.send({ settings: { model: 'another-negotiated-model' } })
    assert.equal(state.healthRequests.length, 2, 'health capabilities are cached per endpoint and model')
    const now = Date.now
    try {
      Date.now = () => now() + 61000
      await state.send()
    } finally { Date.now = now }
    assert.equal(state.healthRequests.length, 3, 'expired 60-second negotiation metadata is refreshed')
  })
  console.log('PASS local planning negotiation: same-origin health, boolean thinking, real required tools, cache and authoritative output budgets')

  for (const [health, status] of [[{ supported: [] }, 200], [supported, 404], [{ supported: 'enable_thinking' }, 200]]) {
    await fixture({ health, healthStatus: status, model: 'unsupported-health-' + status + '-' + typeof health.supported }, async state => {
      await state.send()
      await state.send()
      state.chats.forEach(({ body }) => { noControls(body); assert.equal(body.max_tokens, 32768) })
      assert.equal(state.healthRequests.length, 1, 'unsupported or missing health is cached without speculative model parameters')
    })
  }
  await fixture({ health: { ...supported, tool_calls: { tool_choice: ['auto'] }, max_tokens_cap: 4096 }, model: 'limited-controls-model' }, async state => {
    await state.send()
    assert.equal(state.chats[0].body.enable_thinking, false)
    assert(!own(state.chats[0].body, 'tool_choice'), 'required must be positively supported by the backend mode list')
    assert.equal(state.chats[0].body.max_tokens, 32768, 'a bounded backend cannot silently discard the configured budget')
  })
  console.log('PASS missing or partial health support never invents thinking, required-tool or unbounded-budget support')

  for (const field of ['enable_thinking', 'tool_choice']) {
    await fixture({ health: supported, model: 'rejected-' + field,
      onChat(body, response) {
        if (body.model === 'rejected-' + field && own(body, field)) failure(response, 'unknown parameter: ' + field, 422)
        else success(response)
      }
    }, async state => {
      await state.send()
      assert.equal(state.chats.length, 2, 'an explicit parameter rejection receives exactly one fallback retry')
      assert.equal(state.chats[0].body.tool_choice, 'required')
      assert.equal(state.chats[0].body.enable_thinking, false)
      noControls(state.chats[1].body)
      await state.send()
      assert.equal(state.chats.length, 3)
      noControls(state.chats[2].body)
      await state.send({ settings: { model: 'accepted-other-model-' + field } })
      assert.equal(state.chats.length, 4)
      assert.equal(state.chats[3].body.enable_thinking, false, 'one model rejecting controls cannot disable them for another model')
      assert.equal(state.chats[3].body.tool_choice, 'required')
      assert.equal(state.healthRequests.length, 2)
    })
  }
  await fixture({ health: supported, model: 'always-reject-controls', onChat(body, response) { failure(response, 'unsupported enable_thinking') } }, async state => {
    await assert.rejects(state.send(), /LLM_HTTP_400/)
    assert.equal(state.chats.length, 2, 'a failed fallback is surfaced rather than retried indefinitely')
  })
  console.log('PASS explicit local-control rejection: one downgrade, endpoint/model cache and no cross-model disablement')

  await fixture({ health: supported, model: 'generic-engine-error', onChat(body, response, state) {
    if (state.chats.length === 1) failure(response, 'the engine rejected this request. Check /health for what this build supports, and that the prompt fits the context.')
    else success(response)
  } }, async state => {
    await assert.rejects(state.send(), /LLM_HTTP_400/)
    assert.equal(state.chats.length, 1, 'generic engine rejection is not evidence that local controls are unsupported')
    await state.send()
    assert.equal(state.chats.length, 2)
    assert.equal(state.chats[1].body.enable_thinking, false, 'generic engine errors must not poison negotiation cache')
    assert.equal(state.chats[1].body.tool_choice, 'required')
  })
  console.log('PASS generic engine 400 remains an actual model error and does not downgrade supported parameters')

  let healthSeen, healthClosed
  const seen = new Promise(resolve => { healthSeen = resolve })
  const closed = new Promise(resolve => { healthClosed = resolve })
  await fixture({ model: 'cancelled-health-model', onHealth(request, response, state) {
    if (state.healthRequests.length === 1) { response.once('close', healthClosed); healthSeen(); return }
    response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(supported))
  } }, async state => {
    const controller = new AbortController()
    const pending = state.send({ signal: controller.signal })
    await bounded(seen, 1000, 'health probe was not reached')
    controller.abort()
    await assert.rejects(bounded(pending, 1000, 'cancelled health probe hung'), /ABORTED|aborted/i)
    await bounded(closed, 1000, 'cancelled health socket was not released')
    assert.equal(state.chats.length, 0, 'cancellation during health probing must never start a model request')
    await state.send()
    assert.equal(state.healthRequests.length, 2, 'a cancelled probe does not cache an unsupported result')
    assert.equal(state.chats.length, 1)
    assert.equal(state.chats[0].body.tool_choice, 'required')
  })
  console.log('PASS health probe cancellation: prompt completion, socket release, no model dispatch and clean subsequent negotiation')
}
