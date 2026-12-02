'use strict'

const assert = require('assert')
const http = require('http')
const Schema = require('../src/main/contracts/workflow-schema')
const Rest = require('../src/main/contracts/workflow-rest')
const { requestResult, requestText } = require('../src/main/workflows/http-node')
const plugin = require('../src/main/runtime/plugins/workflow-connectors')

async function main() {
  assert.strictEqual(Schema.pathValue({ body: { items: [{ value: null }] } }, 'body.items[0].value'), null)
  assert.throws(() => Schema.pathValue({ items: [] }, 'items[0].value'), /缺少/)
  assert.throws(() => Schema.pathValue({}, 'constructor.prototype'), /路径/)
  assert.throws(() => Schema.pathValue({}, 'items[-1]'), /路径/)
  assert.strictEqual(Schema.validate(null, Schema.schema({ type: 'null' })), null)
  assert.throws(() => Schema.validate('null', Schema.schema({ type: 'null' })), /null/)
  Schema.validate('x'.repeat(20000), Schema.schema({ type: 'string', maxLength: 20000 }))
  assert.throws(() => Schema.boundedData({ a: { a: { a: 1 } } }, { depth: 1 }), /嵌套/)
  assert.throws(() => Schema.boundedData({ a: ['x', 'y'] }, { items: 1 }), /数组/)
  assert.throws(() => Schema.boundedData({ a: 'text' }, { characters: 2 }), /长度/)
  assert.throws(() => Rest.configuration({ url: 'http://user:key@example.test/' }), /凭据/)
  assert.throws(() => Rest.configuration({ connectorId: 'fixture', path: '/../private' }), /路径/)
  assert.throws(() => Rest.configuration({ connectorId: 'fixture', path: '/%2e%2e/private' }), /路径/)
  assert.deepStrictEqual(Rest.configuration({ connectorId: 'fixture', path: '/echo', method: 'POST', bodyField: 'body_json' }), { connectorId: 'fixture', path: '/echo', method: 'POST', responseType: 'json', bodyField: 'body_json' })
  assert.throws(() => Rest.configuration({ connectorId: 'fixture', path: '/echo', bodyField: '__proto__' }), /绑定字段/)
  assert.throws(() => Rest.configuration({ connectorId: 'fixture', path: '/echo', bodyField: 'data.body' }), /绑定字段/)
  assert.throws(() => Rest.connector({ id: 'fixture', baseUrl: 'http://127.0.0.1', methods: ['GET'], paths: ['/'], headers: { 'x-api-key': 'plaintext' } }), /凭据/)

  let calls = 0, writes = 0, credentialChecks = 0
  const sockets = new Set()
  const secret = 'fixture-credential-"-with-json-quote'
  const server = http.createServer((request, response) => {
    calls++
    const url = new URL(request.url, 'http://127.0.0.1')
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      if (request.method === 'POST') { writes++; server.emit('fixture-write-observed') }
      if (url.pathname === '/slow') return
      if (url.pathname === '/drop') { request.socket.destroy(); return }
      if (url.pathname === '/oversized') { response.end('x'.repeat(2000)); return }
      if (url.pathname === '/text') { response.end('legacy text'); return }
      if (url.pathname === '/broken') { response.end('{broken'); return }
      if (url.pathname === '/redirect') { response.writeHead(302, { location: '/auth' }).end('{}'); return }
      if (url.pathname === '/error') { response.writeHead(422, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 'INPUT_INCOMPLETE', message: 'fixture' })); return }
      if (url.pathname === '/server-error') { response.writeHead(503).end(JSON.stringify({ code: 'STUB_UNAVAILABLE' })); return }
      if (url.pathname === '/auth') {
        assert.strictEqual(request.headers.authorization, 'Bearer ' + secret)
        assert.strictEqual(request.headers['x-workflow-run-id'], 'run-fixture')
        assert.strictEqual(request.headers['idempotency-key'], 'request-fixture')
        credentialChecks++
        response.setHeader('set-cookie', 'credential=not-for-workflow')
        response.end(JSON.stringify({ echo: secret })); return
      }
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ path: url.pathname, method: request.method, value: body ? JSON.parse(body) : null, items: [{ id: 'item-1' }] }))
    })
  })
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = 'http://127.0.0.1:' + server.address().port
  let cleanup, connectors
  const config = {
    workflowConnectors: [{ id: 'fixture', baseUrl, paths: ['/echo', '/items/{id}', '/error', '/server-error', '/auth', '/slow', '/drop', '/broken', '/redirect', '/oversized'], methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], remote: true, timeoutMs: 120, responseBytes: 1024 },
      { id: 'private', baseUrl, paths: ['/echo'], methods: ['GET'] },
      { id: 'credential', baseUrl, paths: ['/auth'], methods: ['POST'], remote: true, authentication: { credentialRef: 'fixture-secret' } }],
    workflowCredentials: { 'fixture-secret': { scheme: 'fixture-encrypted-v1', data: 'encrypted-test-record' } },
  }
  const context = {
    agentConfig: config,
    secretProtection: { async unprotect(record) { assert.strictEqual(record.scheme, 'fixture-encrypted-v1'); return Buffer.from(secret) } },
    provide(name, value) { assert.strictEqual(name, 'workflowConnectors'); connectors = value },
    effect(dispose) { cleanup = dispose() },
  }
  plugin.apply(context)
  const signal = () => new AbortController().signal
  const rest = (path, method = 'GET') => ({ connectorId: 'fixture', path, method })
  try {
    assert.strictEqual(await requestText({ url: baseUrl + '/text', method: 'GET', signal: signal() }), 'legacy text')
    const headers = await requestResult({ url: baseUrl + '/echo', method: 'GET', signal: signal() })
    assert.strictEqual(headers.httpStatus, 200)
    assert.strictEqual(headers.body.items[0].id, 'item-1')
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const result = await connectors.request({ rest: rest('/echo', method), body: JSON.stringify({ value: ['a', null, 3] }), signal: signal(), serviceSessionId: 'remote' })
      assert.deepStrictEqual(result.data.body.value, { value: ['a', null, 3] })
    }
    const nested = await connectors.request({ rest: rest('/items/{id}'), parameters: { id: 'a b' }, signal: signal() })
    assert.strictEqual(nested.data.body.path, '/items/a%20b')
    assert.strictEqual((await connectors.request({ rest: rest('/error'), signal: signal() })).data.error.code, 'INPUT_INCOMPLETE')
    assert.strictEqual((await connectors.request({ rest: rest('/broken'), signal: signal() })).data.error.code, 'JSON_PARSE_ERROR')
    assert.strictEqual((await connectors.request({ rest: rest('/broken', 'POST'), signal: signal() })).data.error.uncertain, true)
    const beforeRedirect = calls
    assert.strictEqual((await connectors.request({ rest: rest('/redirect'), signal: signal() })).data.httpStatus, 302)
    assert.strictEqual(calls, beforeRedirect + 1)
    const beforeWrite = writes
    const failedWrite = await connectors.request({ rest: rest('/server-error', 'POST'), signal: signal() })
    assert.strictEqual(writes, beforeWrite + 1)
    assert.strictEqual(failedWrite.data.error.uncertain, true)
    const bodyError = await connectors.request({ rest: rest('/error'), signal: signal() })
    assert.strictEqual(bodyError.data.body.code, 'INPUT_INCOMPLETE')
    assert.strictEqual(bodyError.data.httpStatus, 422)
    assert.strictEqual((await connectors.request({ rest: rest('/slow'), signal: signal() })).data.error.code, 'TIMEOUT')
    assert.strictEqual((await connectors.request({ rest: rest('/drop', 'POST'), signal: signal() })).data.error.uncertain, true)
    assert.strictEqual((await connectors.request({ rest: rest('/oversized'), signal: signal() })).data.error.code, 'RESPONSE_LIMIT')
    const controller = new AbortController()
    const cancelled = connectors.request({ rest: rest('/slow'), signal: controller.signal })
    setTimeout(() => controller.abort(), 20)
    assert.strictEqual((await cancelled).data.error.code, 'ABORTED')
    const writeController = new AbortController()
    const writeObserved = new Promise(resolve => server.once('fixture-write-observed', resolve))
    const cancelledWrite = connectors.request({ rest: rest('/slow', 'POST'), signal: writeController.signal })
    await writeObserved
    writeController.abort()
    const cancelledResult = (await cancelledWrite).data
    assert.strictEqual(cancelledResult.error.code, 'ABORTED')
    assert.strictEqual(cancelledResult.error.uncertain, true)
    const beforeSend = new AbortController()
    beforeSend.abort()
    assert.strictEqual((await requestResult({ url: baseUrl + '/echo', method: 'POST', signal: beforeSend.signal })).error.uncertain, false)
    const catalog = connectors.catalog(true)
    assert(!catalog.some(item => item.id === 'private'))
    const beforeDenied = calls
    await assert.rejects(connectors.request({ rest: { connectorId: 'private', path: '/echo' }, signal: signal(), serviceSessionId: 'remote' }), /UNAVAILABLE/)
    await assert.rejects(connectors.request({ rest: rest('/not-allowed'), signal: signal() }), /PATH_DENIED/)
    await assert.rejects(connectors.request({ rest: rest('/items/{id}'), parameters: { id: '../x' }, signal: signal() }), /路径/)
    await assert.rejects(connectors.request({ rest: rest('/echo'), expectedFingerprint: 'old', signal: signal() }), /CHANGED/)
    assert.strictEqual(calls, beforeDenied)
    const secured = { connectorId: 'credential', path: '/auth', method: 'POST' }
    const snapshot = connectors.snapshot([{ id: 'secured', rest: secured }], true)
    const authenticated = await connectors.request({ rest: secured, signal: signal(), serviceSessionId: 'remote', expectedFingerprint: snapshot.secured, correlation: { workflowRunId: 'run-fixture', idempotencyKey: 'request-fixture' } })
    assert.strictEqual(credentialChecks, 1)
    assert(!JSON.stringify(authenticated).includes(secret))
    assert(!authenticated.output.includes(JSON.stringify(secret).slice(1, -1)))
    assert(!authenticated.data.headers['set-cookie'])
    config.workflowCredentials['fixture-secret'].data = 'rotated'
    await assert.rejects(connectors.request({ rest: secured, signal: signal(), expectedFingerprint: snapshot.secured }), /CHANGED/)
    const closing = connectors.request({ rest: rest('/slow'), signal: signal() })
    await cleanup()
    assert.strictEqual((await closing).data.error.code, 'ABORTED')
    await assert.rejects(connectors.request({ rest: rest('/echo'), signal: signal() }), /CLOSED/)
    console.log('Workflow REST passed: bounded JSON and array paths; five HTTP methods; two connector policies; preserved 4xx/5xx/parse errors; timeout, cancellation, limits, no redirect/write retry, encrypted credential injection/redaction, policy pinning and lifecycle cleanup')
  } finally {
    await cleanup()
    for (const socket of sockets) socket.destroy()
    await new Promise(resolve => server.close(resolve))
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
