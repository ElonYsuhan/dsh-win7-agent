'use strict'

const assert = require('assert')
const fs = require('fs')
const path = require('path')
const os = require('os')
const http = require('http')
const { spawn } = require('child_process')
const { once } = require('events')
const { PluginHost } = require('../src/main/plugins/plugin-host')
const { Settings } = require('../src/main/agent/settings')
const example = require('../examples/workflows/external-v2')
const terminal = ['succeeded', 'failed', 'partial', 'uncertain', 'cancelled', 'interrupted']
const inputs = { requirement: '构建一个用于协议验证的空场景', project_id: 'test-project-001', project_name: '隔离测试工程' }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(check, label) {
  for (let index = 0; index < 1000; index++) {
    const result = await check()
    if (result) return result
    await sleep(20)
  }
  throw Error('Timeout ' + label)
}
async function request(origin, route, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(origin + route, {
      method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json' },
    }, response => {
      let data = ''
      response.on('data', bytes => { data += bytes })
      response.on('end', () => {
        try {
          const parsed = JSON.parse(data)
          if (route.startsWith('/_test/') && response.statusCode >= 400) throw Error('Test control failed: ' + JSON.stringify(parsed))
          resolve(parsed)
        } catch (error) { reject(error) }
      })
    })
    req.on('error', reject)
    req.end(body ? JSON.stringify(body) : undefined)
  })
}
async function startFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-v2-integration-'))
  const python = path.join(__dirname, '../src/main/workflows/vendor/python/win32-x64/python.exe')
  const stub = spawn(python, ['-I', '-S', '-u',
    path.join(__dirname, 'fixtures/external-workflow-v2/gateway-stub/server.py'), '--port', '0'],
  { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let banner = '', errors = ''
  stub.stdout.on('data', bytes => { banner += bytes })
  stub.stderr.on('data', bytes => { errors = (errors + bytes).slice(-4000) })
  const origin = await waitFor(() => {
    if (stub.exitCode !== null) throw Error(errors)
    return /http:\/\/127\.0\.0\.1:\d+/.exec(banner)?.[0]
  }, 'stub startup')
  const config = example.trustedConfig(origin)
  config.workflowConnectors[0].timeoutMs = 1000
  let host
  const modelRequests = []
  function open() {
    const settings = new Settings(home)
    settings.update({ workspacePath: home })
    host = new PluginHost({ settings, workspaceRoot: home, ...config, corePlugins: {
      'core/llm': { name: 'core/llm', apply(ctx) {
        ctx.provide('llm', { request: async request => {
          modelRequests.push({ model: request.settings.model, temperature: request.settings.temperature,
            timeoutMs: request.settings.requestTimeoutMs, maxTokens: request.maxTokens })
          return { content: JSON.stringify({ scenarioVersion: '2.0', project: { projectId: inputs.project_id }, entities: [] }) }
        } })
      } },
    } })
    return host.ready()
  }
  try {
    await open()
    const definition = host.get('workflows').save(example.createWorkflow())
    return {
      origin, config, definition, inputs, home, modelRequests,
      get host() { return host },
      get workflows() { return host.get('workflows') },
      detail(id) { return host.get('workflows').detail({ id }) },
      async restart() { await host.dispose(); await open() },
      request: (route, body) => request(origin, route, body),
      async close() {
        await host.dispose()
        stub.kill()
        await once(stub, 'close')
        fs.rmSync(home, { recursive: true, force: true })
      },
    }
  } catch (error) {
    if (host) await host.dispose()
    stub.kill()
    throw error
  }
}
async function main() {
  const fixture = await startFixture()
  const submit = (id, decision = 'approve') => {
    const step = fixture.detail(id).steps.find(item => item.id === 'approve')
    return fixture.workflows.submit({ id, nodeId: step.id, taskId: step.taskId,
      decision, conclusion: '测试确认', values: { acknowledged: true } })
  }
  try {
    const cases = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/external-workflow-v2/workflow-cases/cases.json'))).cases
    assert(fixture.definition.nodes.filter(node => node.type === 'python').every(node => /^[a-f0-9]{64}$/.test(node.python.sourceSha256)), 'Workflow revision must pin trusted script content')
    for (const item of cases) {
      await fixture.request('/_test/reset', {})
      const late = ['uncertain-write', 'running', 'partial-success', 'duplicate-request'].includes(item.id)
      if (!late) await fixture.request('/_test/mode', { caseId: 'happy-path', mode: item.mode })
      const run = fixture.workflows.run({ id: fixture.definition.id, inputs })
      await waitFor(() => fixture.detail(run.id).status !== 'pending' && fixture.detail(run.id).status !== 'running', item.id + ' first phase')
      let state = fixture.detail(run.id)
      if (state.status === 'waiting') {
        let ledger = await fixture.request('/_test/requests')
        assert(!ledger.requests.some(entry => /compile|modules\/build$/.test(entry.path)), 'No write before approval')
        if (late) await fixture.request('/_test/mode', { caseId: 'happy-path', mode: item.mode })
        if (item.id === 'running') {
          await fixture.restart()
          assert.strictEqual(fixture.detail(run.id).status, 'waiting')
        }
        submit(run.id, item.id === 'human-reject' ? 'reject' : 'approve')
        await waitFor(() => terminal.includes(fixture.detail(run.id).status) ||
          item.id === 'running' && fixture.detail(run.id).steps.some(step => step.externalWait), item.id + ' second phase')
        if (item.id === 'running' && !terminal.includes(fixture.detail(run.id).status)) {
          await fixture.restart()
          fixture.workflows.list()
          await waitFor(() => terminal.includes(fixture.detail(run.id).status), 'external query recovery')
        }
        state = fixture.detail(run.id)
        assert.throws(() => submit(run.id), /已处理|过期/)
      }
      const ledger = await fixture.request('/_test/requests')
      const builds = ledger.requests.filter(entry => entry.path === '/api/v1/modules/build')
      assert(builds.length <= 1, 'No duplicate build submission')
      const expected = { 'happy-path': 'succeeded', 'human-reject': 'cancelled', 'partial-success': 'partial',
        running: 'succeeded', 'uncertain-write': 'uncertain', 'duplicate-request': 'succeeded' }[item.id] || 'failed'
      assert.strictEqual(state.status, expected, item.id + ': ' + state.error)
      if (item.id === 'human-reject') assert.strictEqual(builds.length, 0)
      if (item.id === 'duplicate-request') {
        const body = builds[0].body
        const repeat = await fixture.request('/api/v1/modules/build', body)
        assert.strictEqual(repeat.buildId, state.steps.find(step => step.id === 'build').data.body.buildId)
        const remote = await fixture.request('/_test/state')
        assert.strictEqual(Object.keys(remote.state.builds).length, 1)
      }
      console.log('PASS V2 ' + item.id + ' → ' + state.status)
    }
    await fixture.request('/_test/reset', {})
    const businessRun = fixture.workflows.run({ id: fixture.definition.id, inputs })
    await waitFor(() => fixture.detail(businessRun.id).status === 'waiting', 'business-failure approval')
    await fixture.request('/_test/mode', { caseId: 'happy-path', mode: 'business-failure-200' })
    submit(businessRun.id)
    await waitFor(() => terminal.includes(fixture.detail(businessRun.id).status), 'HTTP 200 business failure')
    assert.strictEqual(fixture.detail(businessRun.id).status, 'failed')
    console.log('PASS V2 HTTP 200 business rejection stays failed')
    await fixture.request('/_test/reset', {})
    const invalidProject = fixture.workflows.run({ id: fixture.definition.id, inputs: { requirement: '隔离测试', project_id: 'missing' } })
    await waitFor(() => terminal.includes(fixture.detail(invalidProject.id).status), 'invalid project')
    assert.strictEqual(fixture.detail(invalidProject.id).status, 'failed')
    assert(!(await fixture.request('/_test/requests')).requests.some(entry => entry.method === 'POST'), 'Unknown explicit project must not write or substitute')
    console.log('PASS V2 unknown explicit project rejects before external writes')
    const settings = fixture.host.get('agentConfig').settings
    settings.update({ models: [{ id: 'workflow-test', name: '流程测试模型', baseURL: 'http://127.0.0.1:1', model: 'test-plan', modelList: ['test-plan'] }] })
    const selectedModel = fixture.workflows.save({ name: '模型节点配置', nodes: [
      { id: 'start', type: 'start' },
      { id: 'model', type: 'ai', ai: { version: 1, model: { providerId: 'workflow-test', model: 'test-plan' }, temperature: 0.2, maxTokens: 512, timeoutMs: 1000 } },
      { id: 'end', type: 'end' },
    ], edges: [{ from: 'start', to: 'model' }, { from: 'model', to: 'end' }] })
    const modelRun = fixture.workflows.run({ id: selectedModel.id })
    await waitFor(() => terminal.includes(fixture.detail(modelRun.id).status), 'selected model')
    assert.strictEqual(fixture.detail(modelRun.id).status, 'succeeded')
    assert.deepStrictEqual(fixture.modelRequests[fixture.modelRequests.length - 1], { model: 'test-plan', temperature: 0.2, maxTokens: 512, timeoutMs: 1000 })
    console.log('PASS V2 configured model selection, temperature, output and timeout')
    const release = fixture.host.get('workflowNodes').register({ type: 'null_probe', name: '空值协议探针' }, async () => ({ output: 'null', data: null }))
    try {
      const definition = fixture.workflows.save({ name: '空值完整透传', nodes: [
        { id: 'start', type: 'start' },
        { id: 'source', type: 'null_probe', outputSchema: { type: 'null' } },
        { id: 'end', type: 'end', bindings: { value: { nodeId: 'source', path: '' } },
          inputSchema: { type: 'object', properties: { value: { type: 'null' } }, required: ['value'] } },
      ], edges: [{ from: 'start', to: 'source' }, { from: 'source', to: 'end' }] })
      const run = fixture.workflows.run({ id: definition.id })
      await waitFor(() => terminal.includes(fixture.detail(run.id).status), 'null result')
      const state = fixture.detail(run.id)
      assert.strictEqual(state.status, 'succeeded', state.error)
      assert.strictEqual(state.steps.find(step => step.id === 'source').data, null)
      assert.deepStrictEqual(state.steps.find(step => step.id === 'end').data, { value: null })
      console.log('PASS V2 typed null preserved through downstream bindings')
    } finally { await release() }
    for (const taskId of ['probe-error-success', 'probe-large-pending']) {
      await fixture.request('/_test/reset', {})
      const definition = fixture.workflows.save({ name: '等待边界校验', nodes: [
        { id: 'start', type: 'start' },
        { id: 'wait', type: 'rest_wait', rest: { connectorId: 'external-v2', path: '/api/v1/runs/' + taskId, method: 'GET' },
          wait: { version: 1, statusPath: 'body.status', pending: ['running'], intervalMs: 100, timeoutMs: 10000, maxQueries: 10 } },
        { id: 'end', type: 'end' },
      ], edges: [{ from: 'start', to: 'wait' }, { from: 'wait', to: 'end' }] })
      const run = fixture.workflows.run({ id: definition.id })
      await waitFor(() => terminal.includes(fixture.detail(run.id).status), taskId)
      const state = fixture.detail(run.id)
      assert.strictEqual(state.status, taskId === 'probe-error-success' ? 'failed' : 'succeeded', state.error)
      if (taskId === 'probe-large-pending') {
        const facts = fs.readFileSync(path.join(fixture.home, 'workflows/runs', run.id + '.jsonl'), 'utf8')
        assert(Buffer.byteLength(facts) < 50000, 'Pending responses must not repeatedly inflate the run journal')
        assert.strictEqual(state.steps.find(step => step.id === 'wait').externalWait.queries, 3)
      }
      console.log('PASS V2 ' + taskId)
    }
    const configFile = path.join(fixture.home, 'workflow-runtime.json')
    const runtimeConfig = require('../src/main/workflows/runtime-config')
    fs.writeFileSync(configFile, JSON.stringify({ version: 1, ...fixture.config }))
    const loaded = runtimeConfig.load({ settings: { file: path.join(fixture.home, 'settings.json') } })
    assert.deepStrictEqual(loaded.workflowPython, fixture.config.workflowPython)
    assert.deepStrictEqual(runtimeConfig.load({ settings: loaded.settings, workflowConnectors: [] }).workflowConnectors, [])
    fs.writeFileSync(configFile, JSON.stringify({ version: 1, workflowConnectors: [], unknown: true }))
    assert.throws(() => runtimeConfig.load({ settings: loaded.settings }), /INVALID/)
    console.log('PASS V2 trusted startup configuration and explicit overrides')
  } finally { await fixture.close() }
}
module.exports = { startFixture, waitFor, inputs }
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1 })
