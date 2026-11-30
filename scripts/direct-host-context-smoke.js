'use strict'
// Real loopback direct-host API and model; no user data or business effects.
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const crypto = require('crypto')
const { createService } = require('../service')
const { Knowledge } = require('../src/main/knowledge/service')
function request(port, method, route, token, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : JSON.stringify(body)
    const req = http.request({ hostname: '127.0.0.1', port, path: route, method, agent: false, headers: { origin: 'http://127.0.0.1:8080', authorization: 'Bearer ' + token, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) } }, res => {
      let text = ''; res.on('data', chunk => { text += chunk }); res.on('end', () => { try { resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }) } catch (error) { reject(error) } })
    })
    req.on('error', reject); req.setTimeout(5000, () => req.destroy(Error('FIXTURE_HTTP_TIMEOUT'))); req.end(data)
  })
}
async function main() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-direct-context-'))
  const key = 'direct-fixture-key-0123456789'
  let service, clientId = crypto.randomUUID(), scenario = 'plain', capabilityCalls = 0, slowAborted = 0
  const modelBodies = [], hostCalls = [], mcpCalls = [], clients = new Map()
  const skillId = '01-app-builtin/sageflow-work-entry'
  const mcpName = 'mcp__workflow_fixture__echo'
  let extensionCalls = []
  let metadataRequests = 0
  const model = http.createServer((req, res) => {
    if (req.method === 'GET') { metadataRequests += 1; res.writeHead(404); res.end(); return }
    let raw = ''; req.on('data', chunk => { raw += chunk }); req.on('end', () => {
      const body = JSON.parse(raw)
      if (req.url === '/fixture-mcp') {
        if (body.id === undefined) { res.writeHead(202); res.end(); return }
        const result = body.method === 'initialize'
          ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'workflow-fixture', version: '1.0.0' } }
          : body.method === 'tools/list' ? { tools: [{ name: 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] }
            : { content: [{ type: 'text', text: 'mcp:' + body.params.arguments.text }] }
        if (body.method === 'tools/call') mcpCalls.push(body.params)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }))
        return
      }
      modelBodies.push(body)
      const activeResult = body.messages.find(message => message.role === 'tool' && message.tool_call_id === 'active-fixture')
      const rejectedContext = scenario === 'provider-context-overflow'
        ? body.messages.some(message => message.role === 'assistant' && String(message.content).includes('historical text '))
        : scenario === 'provider-context-overflow-after-tool'
          ? activeResult && body.messages.some(message => message.role === 'tool' && String(message.content).includes('archived payload '))
          : scenario === 'provider-context-unrecoverable'
      if (rejectedContext) {
        res.writeHead(400, { 'content-type': 'application/json' })
        const message = scenario === 'provider-context-overflow-after-tool'
          ? 'This model\'s maximum context length is 1,048,576 tokens. However, you requested 1,099,393 tokens (1,066,625 in the messages, 32,768 in the completion).'
          : 'maximum context length exceeded'
        res.end(JSON.stringify({ error: { message } }))
        return
      }
      if (scenario === 'stuck') return
      if (scenario === 'slow') {
        const timer = setTimeout(() => {
          if (res.writableEnded) return
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '慢响应' } }] }) + '\n\ndata: [DONE]\n\n')
        }, 8000)
        res.on('close', () => { clearTimeout(timer); if (!res.writableEnded) slowAborted += 1 })
        return
      }
      const headless = body.messages.some(message => typeof message.content === 'string' && message.content.includes('HEADLESS_WORKFLOW_FIXTURE'))
      const extension = scenario === 'extensions' && extensionCalls.shift()
      const priorTools = body.messages.filter(message => message.role === 'tool').length
      const hostTool = scenario === 'navigate-then-read' ? [
        ['hesyn_call', { capabilityId: 'app.navigate', input: { destination: 'scene', projectId: 'project-a' } }],
        ['entity_list', {}]
      ][priorTools] : scenario === 'project-catalog' && priorTools === 0 && ['hesyn_call', { capabilityId: 'project.list', input: {} }]
      const delta = extension
        ? { tool_calls: [{ index: 0, id: 'extension-' + extension.name, type: 'function', function: { name: extension.name, arguments: JSON.stringify(extension.args) } }] }
        : hostTool
        ? { tool_calls: [{ index: 0, id: 'navigate-fixture-' + priorTools, type: 'function', function: {
          name: 'host__hesyn__' + hostTool[0], arguments: JSON.stringify(hostTool[1])
        } }] }
        : scenario === 'provider-context-overflow-after-tool' && !activeResult
        ? { tool_calls: [{ index: 0, id: 'active-fixture', type: 'function', function: { name: 'host__hesyn__hesyn_call', arguments: '{"capabilityId":"project.list","input":{}}' } }] }
        : scenario === 'proactive-task-card' && !body.messages.some(message => message.tool_call_id === 'history-read-fixture')
        ? { tool_calls: [{ index: 0, id: 'history-read-fixture', type: 'function', function: { name: 'history_read', arguments: '{"messageIndex":3,"firstLine":2,"lastLine":3}' } }] }
        : scenario === 'capture' && !body.messages.some(message => message.role === 'tool')
        ? { tool_calls: [{ index: 0, id: 'capture-fixture', type: 'function', function: { name: 'host__hesyn__scene_capture', arguments: '{}' } }] }
        : scenario === 'host-approval' && !body.messages.some(message => message.role === 'tool')
        ? { tool_calls: [{ index: 0, id: 'host-approval-fixture', type: 'function', function: { name: 'host__hesyn__hesyn_call', arguments: '{"capabilityId":"project.update","input":{}}' } }] }
        : scenario === 'capabilities' && capabilityCalls++ === 0
        ? { tool_calls: [{ index: 0, id: 'capability-fixture', type: 'function', function: { name: 'host__hesyn__hesyn_capabilities', arguments: '{}' } }] }
        : headless ? (body.messages.some(message => message.role === 'tool')
          ? { content: '{"outcome":"completed","result":"headless-ok"}' }
          : { tool_calls: [{ index: 0, id: 'headless-host-probe', type: 'function', function: { name: 'host__hesyn__entity_list', arguments: '{}' } }] })
          : { content: scenario === 'capabilities' ? '当前有 3 项能力。' : '普通回答正常。' }
      res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\ndata: [DONE]\n\n')
    })
  })
  const port = () => service.server.address().port
  // 模拟一个 HESYN 面板：一条 SSE、自己的上下文、自己的工具结果回传。
  function connect(id) {
    return new Promise((resolve, reject) => {
      const client = { id, stream: null, commands: [], events: [], contextRequests: 0, autoReply: true }
      const req = http.get({ hostname: '127.0.0.1', port: port(), path: '/api/v1/direct/stream?clientId=' + id, headers: { authorization: 'Bearer ' + key }, agent: false }, res => {
        if (res.statusCode !== 200) { res.resume(); reject(Error('DIRECT_STREAM_' + res.statusCode)); return }
        client.stream = req
        let buffer = ''
        res.on('error', () => {})
        res.on('data', chunk => {
          buffer += chunk
          let index
          while ((index = buffer.indexOf('\n\n')) !== -1) {
            const frame = buffer.slice(0, index); buffer = buffer.slice(index + 2)
            const line = frame.split('\n').find(row => row.startsWith('data: ')); if (!line) continue
            const command = JSON.parse(line.slice(6))
            client.commands.push(command)
            if (command.method === 'event') { client.events.push(command.event); continue }
            if (command.method === 'context.get') {
              client.contextRequests++
              if (client.navigationSnapshot)
                request(port(), 'POST', '/api/v1/direct/tool-result', key, {
                  clientId: id, protocolVersion: 1, id: command.id, status: 'succeeded', result: client.navigationSnapshot
                }).catch(() => {})
              continue
            }
            if (command.method === 'tools.call') {
              hostCalls.push({ clientId: id, command })
              if (!client.autoReply) continue
              if (command.tool === 'hesyn_batch' && client.batchResult) {
                const result = client.batchResult
                request(port(), 'POST', '/api/v1/direct/tool-result', key, { clientId: id, protocolVersion: 1, id: command.id, status: result.status, result }).catch(() => {})
                continue
              }
              if (client.nextToolError) {
                const error = client.nextToolError
                client.nextToolError = null
                request(port(), 'POST', '/api/v1/direct/tool-result', key, {
                  clientId: id, protocolVersion: 1, id: command.id, status: 'failed', result: { error }
                }).catch(() => {})
                continue
              }
              const result = command.args?.capabilityId === 'app.navigate'
                ? { status: 'succeeded', ...(client.navigationSnapshot ? { timings: { approvalMs: 12, executionMs: 8 } } : {}), result: {
                    navigated: true, moduleReady: false,
                    ...(client.navigationSnapshot ? { path: client.navigationSnapshot.page.path } : {})
                  } }
                : command.args?.capabilityId === 'project.list'
                  ? { status: 'succeeded', result: client.projectCatalog || [{ id: 'project-a', name: '测试项目' }] }
                : command.tool === 'entity_list' ? { items: [], fixture: 'own-project' } : { capabilities: [{ id: 'one' }, { id: 'two' }, { id: 'three' }] }
              const reply = () => request(port(), 'POST', '/api/v1/direct/tool-result', key, { clientId: id, protocolVersion: 1, id: command.id, status: 'succeeded', result }).catch(() => {})
              if (result.timings) setTimeout(reply, 35)
              else reply()
            }
          }
        })
        clients.set(id, client); resolve(client)
      })
      req.on('error', reject)
    })
  }
  async function closeClient(client) {
    client.stream.destroy()
    clients.delete(client.id)
    const expected = clients.size
    const deadline = Date.now() + 3000
    while (Date.now() < deadline) {
      const info = await request(port(), 'GET', '/api/v1/direct/info', key)
      if (info.body && info.body.clients === expected) {
        assert.strictEqual(service.plugins.requireService('hostConnector').online('hesyn'), expected > 0)
        return
      }
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    throw Error('CLIENT_CLOSE_TIMEOUT')
  }
  async function waitFor(check, message, timeout = 4000) {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 20)) }
    throw Error('TIMEOUT: ' + message)
  }
  async function send(route, token, id, text = '现在有多少个能力', images, history, capabilities) {
    const response = await request(port(), 'POST', route + '/messages', token, { text, requestId: id, ...(images ? { images } : {}), ...(history ? { history } : {}), ...(capabilities ? { rendererCapabilities: capabilities } : {}) })
    assert.strictEqual(response.status, 202, JSON.stringify(response.body))
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const result = await request(port(), 'GET', route + '/events?after=0', token)
      const finished = result.body.events.map(row => row.event).find(event => event.type === 'finished' && event.requestId === id)
      if (finished) return finished
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw Error('DIRECT_MESSAGE_STALLED: model requests=' + modelBodies.length)
  }
  async function openSession(projectId) {
    const created = await request(port(), 'POST', '/api/v1/direct/session', key, projectId ? { projectId } : {})
    assert.strictEqual(created.status, 201, JSON.stringify(created.body))
    const route = '/api/v1/sessions/' + created.body.sessionId
    const launched = await request(port(), 'POST', route + '/panel-token', key, { credential: created.body.credential })
    assert.strictEqual(launched.status, 200, JSON.stringify(launched.body))
    return { sessionId: created.body.sessionId, route, token: launched.body.token }
  }
  let panelA, clientA, panelB, clientB
  try {
    await new Promise(resolve => model.listen(0, '127.0.0.1', resolve))
    const knowledge = new Knowledge(home)
    let baseId, sourceId
    try {
      baseId = (await knowledge.create({ name: '项目资料' })).id
      const imported = await knowledge.importBuffer({ baseId, name: 'fixture.md' }, Buffer.from('The fixture handbook uses SQLite for indexing.'))
      const deadline = Date.now() + 5000
      while (!(await knowledge.list()).jobs.some(job => job.id === imported.id && job.phase === 'ready') && Date.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 25))
      sourceId = (await knowledge.searchBase({ baseId, query: 'SQLite' })).items[0]?.sourceId
      assert(sourceId)
    } finally { await knowledge.close() }
    service = await createService({ home, config: { publicOrigin: 'http://127.0.0.1:8080', host: '127.0.0.1', port: 0, users: [], hosts: [], directKey: key, allowPanelSettings: true,
      sageflowExtensions: { mcpTools: [mcpName], projectKnowledge: { 'project-a': baseId } }
    } })
    service.plugins.options.settings.update({ baseURL: 'http://127.0.0.1:' + model.address().port + '/v1', apiKey: 'fixture', model: 'fixture-model', maxIterations: 4, maxTokens: 4096 })
    async function context(sceneId, marker, owner = clientId) { return request(port(), 'POST', '/api/v1/direct/context', key, { clientId: owner, sceneId, page: { kind: marker }, equipment: [{ name: 'fixture-large-detail'.repeat(256) }] }) }

    clientA = await connect(clientId)
    assert.strictEqual((await context('project-a', 'first-context')).status, 200)
    panelA = await openSession('project-a')
    let first = await send(panelA.route, panelA.token, 'direct_context_first')
    assert.notStrictEqual(first.failed, true); assert(first.messages.some(m => m.role === 'assistant' && m.content === '普通回答正常。'))
    assert(Number.isSafeInteger(first.messages[0].elapsedMs) && first.messages[0].elapsedMs >= 0)
    assert.strictEqual(clientA.contextRequests, 0); assert.strictEqual(modelBodies.length, 1)
    assert(modelBodies[0].messages.some(m => m.role === 'user' && m.content.includes('first-context')))
    assert(!JSON.stringify(modelBodies[0].messages).includes('fixture-large-detail'))
    assert.strictEqual(modelBodies[0].max_tokens, 4096)
    assert.strictEqual(metadataRequests, 0)
    console.log('PASS published direct context permits ordinary answers without a context.get RPC')
    // 面板令牌来自 Authorization 头：跨源页面写模型设置不再被 ORIGIN_DENIED 拒绝。
    const foreignOrigin = 'http://192.168.50.9:7777'
    assert.strictEqual((await request(port(), 'PUT', '/api/v1/settings/models', panelA.token, { maxIterations: 7 }, foreignOrigin)).status, 200)
    assert.strictEqual((await request(port(), 'GET', '/api/v1/settings/models', panelA.token)).body.maxIterations, 7)
    // 取消：慢模型请求必须在 cancel 后快速结束，不能继续跑到模型返回。
    scenario = 'slow'
    const cancelStart = Date.now()
    const pendingCancel = send(panelA.route, panelA.token, 'direct_cancel_slow')
    await new Promise(resolve => setTimeout(resolve, 250))
    assert.strictEqual((await request(port(), 'POST', panelA.route + '/cancel', panelA.token, {})).status, 200)
    const cancelledRun = await pendingCancel
    assert(cancelledRun.failed === true || (cancelledRun.execution && cancelledRun.execution.status === 'cancelled'), 'cancelled run must finish as failed or cancelled')
    assert(cancelledRun.messages[0].elapsedMs >= 0)
    assert(Date.now() - cancelStart < 3000, 'cancel must stop the run promptly')
    scenario = 'plain'
    console.log('PASS cancel aborts the in-flight model request promptly')
    // 即使模型连接卡住不返回，取消也必须结束服务侧运行，不能等底层请求。
    scenario = 'stuck'
    const stuckStart = Date.now()
    const pendingStuck = send(panelA.route, panelA.token, 'direct_cancel_stuck')
    await new Promise(resolve => setTimeout(resolve, 250))
    assert.strictEqual((await request(port(), 'POST', panelA.route + '/cancel', panelA.token, {})).status, 200)
    const stuckRun = await pendingStuck
    assert(stuckRun.failed === true || (stuckRun.execution && stuckRun.execution.status === 'cancelled'), 'stuck run must finish as cancelled')
    assert(Date.now() - stuckStart < 2000, 'cancel must finish even when the model request is stuck')
    scenario = 'plain'
    console.log('PASS cancel finishes even when the model request is stuck')

    const before = modelBodies.length
    await request(port(), 'POST', '/api/v1/direct/context', key, { clientId, active: false })
    const missing = await send(panelA.route, panelA.token, 'direct_context_missing')
    assert.strictEqual(missing.failed, true); assert(missing.messages.some(m => String(m.content).includes('HOST_CONTEXT_UNAVAILABLE'))); assert.strictEqual(modelBodies.length, before)
    assert.strictEqual((await context('project-b', 'wrong-project')).status, 200)
    const mismatch = await send(panelA.route, panelA.token, 'direct_context_mismatch')
    assert.strictEqual(mismatch.failed, true); assert(mismatch.messages.some(m => String(m.content).includes('HOST_SESSION_PROJECT_MISMATCH'))); assert.strictEqual(modelBodies.length, before)
    console.log('PASS missing context and project mismatch fail closed immediately, without model or tool effects')

    assert.strictEqual((await context('project-a', 'fresh-context')).status, 200)
    scenario = 'capabilities'
    const capability = await send(panelA.route, panelA.token, 'direct_context_capabilities')
    assert.notStrictEqual(capability.failed, true); assert(capability.messages.some(m => m.role === 'assistant' && m.content === '当前有 3 项能力。'))
    assert.strictEqual(hostCalls.length, 1); assert.strictEqual(hostCalls[0].command.tool, 'hesyn_capabilities'); assert.strictEqual(clientA.contextRequests, 0)
    assert(modelBodies[before].messages.some(m => m.role === 'user' && m.content.includes('fresh-context')))
    console.log('PASS refreshed context and real direct SSE capability call produce a normal final answer')
    scenario = 'capture'
    const captureMark = modelBodies.length
    const beforeCapture = hostCalls.length
    await send(panelA.route, panelA.token, 'direct_context_capture')
    assert(!modelBodies[captureMark].tools.some(tool => tool.function.name === 'host__hesyn__scene_capture'))
    assert(modelBodies[captureMark + 1].messages.some(message => message.role === 'tool' &&
      message.content.includes('UNKNOWN_TOOL: host__hesyn__scene_capture')))
    const connector = service.plugins.requireService('hostConnector')
    for (const [tool, args] of [
      ['scene_capture', {}],
      ['hesyn_call', { capabilityId: 'scene.capture' }],
      ['hesyn_batch', { operations: [{ capabilityId: 'scene.capture' }] }],
      ['hesyn_plan', { operations: [{ capabilityId: 'scene.capture' }] }]
    ]) {
      await assert.rejects(connector.request('hesyn', { method: 'tools.call', tool, args }, { connectionKey: clientId }), /HOST_CAPABILITY_RETIRED/)
    }
    assert.strictEqual(hostCalls.length, beforeCapture)
    console.log('PASS screenshot verification is unavailable to the model and rejected before direct, batch or plan dispatch')

    const operationsWithPartialResult = [
      { operationId: 'first-item', capabilityId: 'fixture.add', input: {} },
      { operationId: 'failed-item', capabilityId: 'fixture.update', input: {} },
      { operationId: 'waiting-item', capabilityId: 'fixture.remove', input: {} }
    ]
    clientA.batchResult = {
      status: 'partial',
      results: [{ operationId: 'first-item', status: 'succeeded' }, { operationId: 'failed-item', status: 'failed' }],
      notStarted: ['waiting-item']
    }
    assert.deepStrictEqual(await connector.request('hesyn', {
      method: 'tools.call', tool: 'hesyn_batch', sessionId: panelA.sessionId, userId: 'direct',
      args: { operations: operationsWithPartialResult }
    }, { connectionKey: clientId }), clientA.batchResult)
    delete clientA.batchResult
    console.log('PASS partial batches retain successes, failures and unstarted IDs across the Agent bridge')

    const historical = await openSession('project-a')
    assert.strictEqual((await context('project-c', 'current-project-c')).status, 200)
    const globalTicket = { clientId, conversationScope: 'global' }
    const signed = await request(port(), 'POST', '/api/v1/direct/session', key,
      { ...globalTicket, sessionId: historical.sessionId })
    assert.strictEqual(signed.status, 200, JSON.stringify(signed.body))
    assert.strictEqual(signed.body.sessionId, historical.sessionId)
    const token = await request(port(), 'POST', historical.route + '/panel-token', key, { credential: signed.body.credential })
    assert.strictEqual(token.status, 200)
    scenario = 'capabilities'
    capabilityCalls = 0
    const callCount = hostCalls.length
    const global = await send(historical.route, token.body.token, 'global_chat_other_project')
    assert.notStrictEqual(global.failed, true)
    assert.strictEqual(hostCalls.length, callCount + 1)
    assert.strictEqual(hostCalls[callCount].clientId, clientId)
    assert.strictEqual(hostCalls[callCount].command.expectedProjectId, 'project-c')
    assert(modelBodies.some(body => body.messages.some(message =>
      typeof message.content === 'string' && message.content.includes('conversationOriginalProjectId') &&
      message.content.includes('current-project-c'))))
    capabilityCalls = 0
    clientA.nextToolError = { code: 'STALE_CONTEXT', message: '当前项目已切换，请确认目标场景后重新发起操作。' }
    await send(historical.route, token.body.token, 'global_chat_late_tool')
    assert(modelBodies[modelBodies.length - 1].messages.some(message =>
      message.role === 'tool' && String(message.content).includes('STALE_CONTEXT: 当前项目已切换')))
    assert.strictEqual((await context(null, 'current-home')).status, 200)
    assert.notStrictEqual((await send(historical.route, token.body.token, 'global_chat_return_home')).failed, true)
    console.log('PASS global chat reopens project history, follows the exact window and pins tool calls to the turn project')
    assert.strictEqual((await request(port(), 'POST', '/api/v1/direct/context', key, {
      clientId, sceneId: null, page: { kind: 'home', ready: true },
      visibleProjects: ['a', 'b', 'c', ...Array.from({ length: 12 }, (_, index) => 'tail-' + index)]
        .map((id) => ({ id, name: '测试项目 ' + id }))
    })).status, 200)
    const navigationModels = modelBodies.length
    const navigationCalls = hostCalls.length
    const opened = await send(historical.route, token.body.token, 'direct_open_third', '是的，进入到第三个项目')
    assert.notStrictEqual(opened.failed, true)
    assert(opened.messages.some(message => message.role === 'assistant' && message.content.includes('测试项目 c')))
    assert.strictEqual(modelBodies.length, navigationModels)
    assert.strictEqual(hostCalls.length, navigationCalls + 1)
    assert.deepStrictEqual(hostCalls[navigationCalls].command.args,
      { capabilityId: 'app.navigate', input: { destination: 'scene', projectId: 'c', projectIndex: 3 } })
    assert(opened.messages[0].elapsedMs >= 0)
    const last = await send(historical.route, token.body.token, 'direct_open_last', '打开最后一个项目，列表最后一个')
    assert(last.messages.some(message => message.role === 'assistant' && message.content.includes('第 15 个项目')))
    assert.strictEqual(hostCalls.length, navigationCalls + 2)
    assert.deepStrictEqual(hostCalls.at(-1).command.args.input, { destination: 'scene', projectId: 'tail-11', projectIndex: 15 })
    clientA.projectCatalog = Array.from({ length: 15 }, (_, index) => ({ id: 'fixture-' + index, name: '样例 ' + index }))
    clientA.projectCatalog[0] = { id: 'a', name: '测试项目 a' }
    clientA.projectCatalog[13] = { id: 'project-03', name: 'test03' }
    const named = await send(historical.route, token.body.token, 'direct_open_named', '帮我打开「测试项目 a」')
    assert(named.messages.some(message => message.role === 'assistant' && message.content.includes('测试项目 a')))
    assert.deepStrictEqual(hostCalls.at(-1).command.args.input, { destination: 'scene', projectId: 'a' })
    const bare = await send(historical.route, token.body.token, 'direct_open_bare', '打开test03')
    assert(bare.messages.some(message => message.role === 'assistant' && message.content.includes('已切到「test03」')))
    assert.deepStrictEqual(hostCalls.at(-1).command.args.input, { destination: 'scene', projectId: 'project-03' })
    clientA.projectCatalog[14] = { id: 'duplicate-03', name: 'TEST03' }
    const ambiguous = await send(historical.route, token.body.token, 'direct_open_ambiguous', '打开 test03')
    assert(ambiguous.messages.some(message => message.role === 'assistant' && message.content.includes('多个同名项目')))
    assert.strictEqual(hostCalls.at(-1).command.args.capabilityId, 'project.list')
    delete clientA.projectCatalog
    assert.strictEqual(modelBodies.length, navigationModels)
    const timingRows = fs.readFileSync(service.repo.auditFile, 'utf8').trim().split('\n').map(JSON.parse)
    for (const [requestId, toolCalls] of [['direct_open_last', 1], ['direct_open_bare', 2]]) {
      const timing = timingRows.find(row => row.action === 'message.timing' && row.requestId === requestId)
      assert(timing, 'missing timing for ' + requestId)
      assert.strictEqual(timing.mode, 'simple')
      assert.strictEqual(timing.status, 'completed')
      assert.strictEqual(timing.toolCalls, toolCalls)
      assert.strictEqual(timing.agentMs, 0)
      assert.strictEqual(timing.elapsedMs, timing.routingMs + timing.hostMs)
    }
    console.log('PASS named and ordinal navigation use the full project list and report per-turn timing without model calls')
    assert.strictEqual((await context('project-a', 'scene')).status, 200)
    const returned = await send(historical.route, token.body.token, 'direct_return_home', '回主页')
    assert(returned.messages.some(message => message.role === 'assistant' && message.content.includes('已切到主页')))
    assert.deepStrictEqual(hostCalls.at(-1).command.args.input, { destination: 'home' })
    assert.strictEqual(modelBodies.length, navigationModels)
    const previousTarget = { hostInstanceId: clientId, sessionId: 'host-test', projectId: null, sceneId: null, contextGeneration: 10, sceneEpoch: 0 }
    assert.strictEqual((await request(port(), 'POST', '/api/v1/direct/context', key, {
      clientId, sceneId: null, page: { kind: 'home', path: '/', ready: true }, target: previousTarget, hostApproval: true
    })).status, 200)
    const nextTarget = { ...previousTarget, projectId: 'project-a', sceneId: 'project-a', contextGeneration: 12, sceneEpoch: 1 }
    clientA.navigationSnapshot = { target: nextTarget, page: { kind: 'scene', path: '/workbench/scene' } }
    const beforeNavigateAndRead = hostCalls.length
    scenario = 'navigate-then-read'
    const followed = await send(historical.route, token.body.token, 'navigate_then_read', '打开项目之后查看当前场景')
    assert.notStrictEqual(followed.failed, true)
    const [navigation, nextCall] = hostCalls.slice(beforeNavigateAndRead)
    assert.deepStrictEqual(navigation.command.target, previousTarget)
    assert.strictEqual(nextCall.command.tool, 'entity_list')
    assert.strictEqual(nextCall.command.expectedProjectId, 'project-a')
    const navigationTiming = fs.readFileSync(service.repo.auditFile, 'utf8').trim().split('\n').map(JSON.parse)
      .find(row => row.action === 'message.timing' && row.requestId === 'navigate_then_read')
    assert.strictEqual(navigationTiming.hostApprovalMs, 12)
    assert.strictEqual(navigationTiming.hostExecutionMs, 8)
    assert(navigationTiming.hostMs >= navigationTiming.hostApprovalMs + navigationTiming.hostExecutionMs)
    delete clientA.navigationSnapshot
    scenario = 'plain'
    assert.strictEqual((await request(port(), 'POST', '/api/v1/direct/context', key, {
      clientId, sceneId: 'project-a', target: nextTarget, hostApproval: true,
      capabilities: [
        { id: 'project.list', available: true, permission: 'read', inputSchema: { type: 'object', additionalProperties: false } },
        { id: 'project.get', available: false, permission: 'read', inputSchema: { type: 'object' } },
        { id: 'widget.search', available: true, permission: 'read', inputSchema: { type: 'object' } }
      ]
    })).status, 200)

    const largeProjectCatalog = Array.from({ length: 24 }, (_, index) => ({
      id: 'catalog-' + index, name: 'Catalog project ' + index, description: 'sample '.repeat(850)
    }))
    assert(JSON.stringify(largeProjectCatalog).length > 120000)
    const history = [
      { role: 'user', content: 'oldest user message' },
      { role: 'assistant', content: 'historical text '.repeat(5000) }
    ]
    clientA.projectCatalog = largeProjectCatalog
    const modelStart = modelBodies.length
    scenario = 'project-catalog'
    const listedWithModel = await send(historical.route, token.body.token, 'complete_model_catalog', '这些项目各自的描述是什么？', undefined, history)
    assert.notStrictEqual(listedWithModel.failed, true)
    const toolMessage = modelBodies.at(-1).messages.find(message => message.role === 'tool')
    assert.strictEqual(modelBodies.length, modelStart + 2)
    const projectContext = modelBodies[modelStart].messages.find(message => message.role === 'user' && message.content.includes('projectCapabilities'))
    assert(projectContext.content.includes('"projectCapabilities":[{"id":"project.list","inputSchema":{"type":"object","additionalProperties":false}}]'))
    assert.deepStrictEqual(JSON.parse(toolMessage.content).result, largeProjectCatalog)
    assert.deepStrictEqual(modelBodies.at(-1).messages.slice(1, 3), history)
    const called = hostCalls.length
    const description = await send(historical.route, token.body.token, 'direct_project_description', '查看「Catalog project 23」的项目描述')
    assert(description.messages.some(message => message.role === 'assistant' && message.content ===
      '「Catalog project 23」的项目描述：' + largeProjectCatalog[23].description.trim()))
    assert.strictEqual(hostCalls.length, called + 1)
    assert.strictEqual(hostCalls.at(-1).command.args.capabilityId, 'project.list')
    assert.strictEqual(modelBodies.length, modelStart + 2)
    delete clientA.projectCatalog
    scenario = 'provider-context-overflow'
    const resumedContext = await send(historical.route, token.body.token, 'provider_context_retry', '继续分析', undefined, history)
    assert.notStrictEqual(resumedContext.failed, true)
    assert.deepStrictEqual(resumedContext.messages.slice(0, history.length), history)
    assert.strictEqual(modelBodies.length, modelStart + 4)
    assert(modelBodies.at(-1).messages.some(message => message.role === 'user' && message.content.includes('继续分析')))
    assert(!modelBodies.at(-1).messages.some(message => message.role === 'assistant' && String(message.content).includes('historical text '.repeat(100))))

    scenario = 'provider-context-overflow-after-tool'
    const archivedReceipt = JSON.stringify({
      operationId: 'archived-update', status: 'succeeded', result: { id: 'test-project', detail: 'archived payload '.repeat(8500) }
    })
    const archivedHistory = [
      { role: 'user', content: '先前的测试操作' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'archived-fixture', type: 'function', function: { name: 'host__hesyn__hesyn_call', arguments: '{"capabilityId":"project.update","input":{}}' } }] },
      { role: 'tool', tool_call_id: 'archived-fixture', content: archivedReceipt }
    ]
    const recoveryModelStart = modelBodies.length, recoveryHostStart = hostCalls.length
    const afterTool = await send(historical.route, token.body.token, 'provider_context_active_turn', '继续查测试项目', undefined, archivedHistory)
    assert.notStrictEqual(afterTool.failed, true)
    assert.strictEqual(modelBodies.length, recoveryModelStart + 3)
    assert.strictEqual(hostCalls.length, recoveryHostStart + 1)
    const latestRequest = modelBodies.at(-1).messages
    const oldTool = latestRequest.find(message => message.role === 'tool' && message.tool_call_id === 'archived-fixture')
    assert(oldTool.content.includes('"operationId":"archived-update"') && oldTool.content.includes('"status":"succeeded"'))
    assert(!oldTool.content.includes('archived payload '))
    const currentTool = modelBodies[recoveryModelStart + 1].messages.find(message => message.role === 'tool' && message.tool_call_id === 'active-fixture')
    assert.deepStrictEqual(latestRequest.find(message => message.role === 'tool' && message.tool_call_id === 'active-fixture'), currentTool)
    assert.strictEqual(afterTool.messages.find(message => message.tool_call_id === 'archived-fixture').content, archivedReceipt)

    scenario = 'provider-context-unrecoverable'
    const finalContextStart = modelBodies.length
    const contextFailure = await send(historical.route, token.body.token, 'provider_context_error', '继续分析', undefined, [])
    assert.strictEqual(contextFailure.failed, true)
    assert(contextFailure.messages.some(message => typeof message.content === 'string' && message.content.includes('模型的上下文容量不足')))
    assert.strictEqual(modelBodies.length, finalContextStart + 1)

    const oldLog = ['开始编译', 'npm run typecheck', 'src/example.ts:12 error TS2322: Type mismatch',
      ...Array.from({ length: 1200 }, () => '旧编译详细日志 diagnostic details')].join('\n')
    const recentTurns = [1, 2, 3].flatMap(value => [
      { role: 'user', content: '最近任务输入第' + value + '轮，原文保留。' },
      { role: 'assistant', content: '最近任务回答第' + value + '轮，原文保留。' }
    ])
    const cardHistory = [
      { role: 'user', content: '修复测试编译错误。\n必须保留旧配置。' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'old-build-fixture', type: 'function', function: { name: 'host__hesyn__hesyn_call', arguments: '{"capabilityId":"project.list","input":{}}' } }] },
      { role: 'tool', tool_call_id: 'old-build-fixture', content: oldLog },
      { role: 'assistant', content: '已完成依赖检查。\n下一步修复类型错误。' },
      ...recentTurns
    ]
    scenario = 'proactive-task-card'
    service.plugins.options.settings.update({ contextWindowTokens: 8192, maxTokens: 1024 })
    const cardStart = modelBodies.length, cardHostStart = hostCalls.length
    const cardResult = await send(historical.route, token.body.token, 'proactive_context_card', '继续处理记录中的编译错误', undefined, cardHistory)
    service.plugins.options.settings.update({ contextWindowTokens: 131072, maxTokens: 4096 })
    assert.notStrictEqual(cardResult.failed, true)
    assert.strictEqual(modelBodies.length, cardStart + 2)
    assert.strictEqual(hostCalls.length, cardHostStart)
    const cardRequest = modelBodies[cardStart].messages
    const card = cardRequest.find(message => message.role === 'user' && message.content.includes('任务进度卡'))
    for (const snippet of ['修复测试编译错误', '必须保留旧配置', '已完成依赖检查', '下一步修复类型错误', '历史消息 3，第 3 行', 'TS2322']) assert(card.content.includes(snippet), snippet)
    assert.deepStrictEqual(cardRequest.slice(2, 2 + recentTurns.length), recentTurns)
    assert(!cardRequest.some(message => typeof message.content === 'string' && message.content.includes('旧编译详细日志 diagnostic details')))
    const read = modelBodies.at(-1).messages.find(message => message.tool_call_id === 'history-read-fixture')
    assert.strictEqual(JSON.parse(read.content).text, 'npm run typecheck\nsrc/example.ts:12 error TS2322: Type mismatch')
    assert.deepStrictEqual(cardResult.messages.slice(0, cardHistory.length), cardHistory)
    scenario = 'plain'
    console.log('PASS automatic task card keeps three original turns, recalls exact log lines, and retries context rejection without repeating tools')

    const oldOwner = clientId
    await closeClient(clientA)
    clientId = crypto.randomUUID(); clientA = await connect(clientId); scenario = 'plain'
    const reconnectBefore = modelBodies.length
    const stale = await send(panelA.route, panelA.token, 'direct_context_reconnect')
    assert.strictEqual(stale.failed, true); assert(stale.messages.some(m => String(m.content).includes('HOST_CONTEXT_UNAVAILABLE'))); assert.strictEqual(modelBodies.length, reconnectBefore)
    assert.strictEqual((await context('project-a', 'stale-owner', oldOwner)).status, 409)
    assert.strictEqual((await context('project-a', 'reconnected-context')).status, 200)
    assert.notStrictEqual((await send(panelA.route, panelA.token, 'direct_context_recovered')).failed, true)
    assert(modelBodies[reconnectBefore].messages.some(m => m.role === 'user' && m.content.includes('reconnected-context')))
    console.log('PASS reconnect clears old context; stale owners are rejected and fresh context restores the session')

    // 图片：data URL 作为 vision 输入转发，完成事件保留图片段；非法图片和超量图片明确拒绝。
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    const imageMark = modelBodies.length
    const withImage = await send(panelA.route, panelA.token, 'direct_image_message', '看这张图', [png])
    assert.notStrictEqual(withImage.failed, true)
    const hasImagePart = content => Array.isArray(content) && content.some(part => part && ((part.type === 'image_url' && part.image_url && part.image_url.url === png) || (part.type === 'image' && part.dataUrl === png)))
    assert(withImage.messages.some(m => m.role === 'user' && hasImagePart(m.content)))
    assert(modelBodies[imageMark].messages.some(m => hasImagePart(m.content) && m.content.some(part => part && part.type === 'image_url')))
    const imageOnly = await send(panelA.route, panelA.token, 'direct_image_only', '', [png])
    assert.notStrictEqual(imageOnly.failed, true)
    assert(imageOnly.messages.some(m => m.role === 'user' && hasImagePart(m.content)))
    const historyMark = modelBodies.length
    assert.notStrictEqual((await send(panelA.route, panelA.token, 'direct_image_history', '继续', undefined, imageOnly.messages)).failed, true)
    assert(modelBodies[historyMark].messages.some(m => hasImagePart(m.content) && m.content.some(part => part && part.type === 'image_url')), 'history images must stay visible to the model')
    assert.strictEqual((await request(port(), 'POST', panelA.route + '/messages', panelA.token, { text: 'x', requestId: 'direct_image_invalid', images: ['data:text/plain;base64,eA=='] })).status, 400)
    assert.strictEqual((await request(port(), 'POST', panelA.route + '/messages', panelA.token, { text: 'x', requestId: 'direct_image_many', images: [png, png, png, png, png] })).status, 400)
    console.log('PASS image data URLs reach the model, survive the finished event and invalid images are rejected')

    // 生成式 UI：面板声明渲染能力后 Agent 获得 render_ui；非法能力与越权 UI 请求被拒。
    const capabilities = require('../src/main/contracts/generative-ui').capabilities()
    const bindingTools = service.repo.data.sessions[panelA.sessionId] && service.repo.data.sessions[panelA.sessionId].tools
    assert(bindingTools && bindingTools.render_ui, 'service session must allow render_ui')
    assert(bindingTools && bindingTools.workflow_run, 'service session must allow workflow_run')
    // 独立 Service 默认不加载 memory-store；共享宿主（桌面内置 Service）下才会暴露成长包工具。
    if (service.plugins.tools.get('memory_search')) assert(bindingTools && bindingTools.memory_search && bindingTools.memory_remember, 'service session must allow growth-package memory tools')
    const uiMark = modelBodies.length
    assert.notStrictEqual((await send(panelA.route, panelA.token, 'direct_ui_capabilities', '画一张图', undefined, undefined, capabilities)).failed, true)
    assert(modelBodies[uiMark].messages.some(m => m.role === 'system' && String(m.content).includes('render_ui')))
    assert.strictEqual((await request(port(), 'POST', panelA.route + '/messages', panelA.token, { text: 'x', requestId: 'direct_ui_invalid', rendererCapabilities: 'nope' })).status, 400)
    assert.strictEqual((await request(port(), 'POST', panelA.route + '/ui', panelA.token, { action: 'read', request: { sessionId: 'other' } })).status, 400)
    const workflowList = await request(port(), 'GET', panelA.route + '/workflows', panelA.token)
    assert.strictEqual(workflowList.status, 200, JSON.stringify(workflowList.body))
    assert(Array.isArray(workflowList.body.workflows) && Array.isArray(workflowList.body.runs))
    // 宿主能力网关：hostApi 随上下文下发，会话级接口直接发现并调用能力。
    const hostApiCalls = []
    let hostApiOperation = null, rejectOperation = null
    const hostServer = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/api/v1/host/capabilities') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ capabilities: [{ id: 'scene.read', hostName: 'scene_read' }, { id: 'scene.capture', hostName: 'scene_capture' }] }))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/host/sessions/host-session/operations') {
        let raw = ''
        req.on('data', chunk => { raw += chunk })
        req.on('end', () => {
          const parsed = JSON.parse(raw)
          hostApiCalls.push(parsed)
          hostApiOperation = parsed.operationId
          if (parsed.capabilityId === 'scene.reject') rejectOperation = parsed.operationId
          res.writeHead(202, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ operationId: parsed.operationId, status: 'running' }))
        })
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/host/operations/' + hostApiOperation) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(hostApiOperation === rejectOperation
          ? { operationId: hostApiOperation, status: 'rejected', receipt: { error: '参数校验失败' } }
          : { operationId: hostApiOperation, status: 'succeeded', receipt: { revision: 2 } }))
        return
      }
      res.writeHead(404); res.end('{}')
    })
    await new Promise(resolve => hostServer.listen(0, '127.0.0.1', resolve))
    const hostBase = 'http://127.0.0.1:' + hostServer.address().port
    const hostApi = { baseUrl: hostBase, sessionId: 'host-session', projectId: 'host-project', token: 'token-12345678' }
    assert.strictEqual((await request(port(), 'POST', '/api/v1/direct/context', key, { clientId, sceneId: 'project-a', hostApi: { baseUrl: 'ftp://x' } })).status, 400)
    assert.strictEqual((await request(port(), 'POST', '/api/v1/direct/context', key, { clientId, sceneId: 'project-a', hostApi })).status, 200)
    const hostCapabilities = await request(port(), 'GET', panelA.route + '/host/capabilities', panelA.token)
    assert.strictEqual(hostCapabilities.status, 200, JSON.stringify(hostCapabilities.body))
    assert.deepStrictEqual(hostCapabilities.body.capabilities, [{ id: 'scene.read', hostName: 'scene_read' }])
    const retired = await request(port(), 'POST', panelA.route + '/host/call', panelA.token, { capabilityId: 'scene.capture', input: {} })
    assert.strictEqual(retired.status, 410, JSON.stringify(retired.body))
    assert.strictEqual(hostApiCalls.length, 0)
    const hostCall = await request(port(), 'POST', panelA.route + '/host/call', panelA.token, { capabilityId: 'scene.read', input: { limit: 1 }, confirmed: true })
    assert.strictEqual(hostCall.status, 200, JSON.stringify(hostCall.body))
    assert.strictEqual(hostCall.body.status, 'succeeded')
    assert.strictEqual(hostApiCalls.length, 1)
    assert.strictEqual(hostApiCalls[0].capabilityId, 'scene.read')
    // 流程节点/Agent 工具走同一网关：tool 执行使用会话绑定的 hostApi。
    const hostTool = service.plugins.tools.get('hesyn_host_call')
    assert(hostTool, 'service host-api tool must be registered')
    const toolOutput = JSON.parse(await hostTool.execute({ capabilityId: 'scene.read', input: { limit: 2 }, confirmed: true }, { agent: { serviceBinding: { id: panelA.sessionId } } }))
    assert.strictEqual(toolOutput.status, 'succeeded')
    assert.strictEqual(hostApiCalls.length, 2)
    assert.strictEqual(hostApiCalls[1].capabilityId, 'scene.read')
    await assert.rejects(hostTool.execute({ capabilityId: 'scene.reject' }, { agent: { serviceBinding: { id: panelA.sessionId } } }), /HOST_API_CALL_REJECTED: 参数校验失败/)
    // 全流程：真实工作流引擎的 tool 节点经 hostApi 网关完成场景能力调用。
    const httpWorkflows = service.plugins.get('workflows')
    const httpGraph = httpWorkflows.save({
      name: '能力网关搭建',
      nodes: [
        { id: 'start', type: 'start', title: '开始', pos: [40, 120] },
        { id: 'build', type: 'tool', title: '调用能力', pos: [200, 120], tool: { name: 'hesyn_host_call', permission: 'workspace', arguments: { capabilityId: 'scene.entity.create', input: { name: '测试实体' }, confirmed: true } }, agent: { timeoutMs: 60000 } },
        { id: 'end', type: 'end', title: '结束', pos: [360, 120] }
      ],
      edges: [{ from: 'start', to: 'build' }, { from: 'build', to: 'end' }]
    })
    const httpRun = httpWorkflows.runForSession({ id: httpGraph.id, confirmed: true }, service.repo.data.sessions[panelA.sessionId])
    await waitFor(() => ['succeeded', 'failed', 'cancelled'].includes(httpWorkflows.detail({ id: httpRun.id }).status), 'workflow http capability run', 15000)
    const httpDetail = httpWorkflows.detail({ id: httpRun.id })
    assert.strictEqual(httpDetail.status, 'succeeded', httpDetail.error || JSON.stringify(httpDetail.steps))
    assert.strictEqual(hostApiCalls.length, 4)
    assert.strictEqual(hostApiCalls[3].capabilityId, 'scene.entity.create')
    console.log('PASS workflow tool node invokes HESYN capability gateway over HTTP with session hostApi')
    await new Promise(resolve => hostServer.close(resolve))
    console.log('PASS hostApi from direct context drives capability discovery and operation polling')
    assert.strictEqual((await request(port(), 'POST', panelA.route + '/workflows/run', panelA.token, { workflowId: 'demo' })).status, 400)
    console.log('PASS renderer capabilities reach the agent, render_ui is allowed and invalid UI requests are rejected')
    console.log('PASS workflow list is exposed to the panel and starting a run requires explicit confirmation')

    // ---- 多面板同时在线：各自连接、上下文与项目隔离 ----
    const clientBId = crypto.randomUUID()
    clientB = await connect(clientBId)
    const info = await request(port(), 'GET', '/api/v1/direct/info', key)
    assert.strictEqual(info.status, 200); assert.strictEqual(info.body.clients, 2); assert.strictEqual(info.body.online, true)
    assert.strictEqual((await context('project-b', 'client-b-context', clientBId)).status, 200)
    panelB = await openSession('project-b')
    const workflowService = service.plugins.requireService('workflows')
    const workflow = workflowService.save({ name: '会话隔离验证', version: 2,
      nodes: [{ id: 'start', type: 'start' }, { id: 'human', type: 'human' }, { id: 'end', type: 'end' }],
      edges: [{ from: 'start', to: 'human' }, { from: 'human', to: 'end' }] })
    const startedRun = await request(port(), 'POST', panelA.route + '/workflows/run', panelA.token, { workflowId: workflow.id, confirmed: true })
    assert.strictEqual(startedRun.status, 201, JSON.stringify(startedRun.body))
    const workflowRoute = '/workflows/runs/' + startedRun.body.runId
    const workflowSnapshot = await request(port(), 'GET', panelA.route, panelA.token)
    assert.strictEqual(workflowSnapshot.body.workflowRun.runId, startedRun.body.runId)
    assert.strictEqual((await request(port(), 'GET', panelB.route, panelB.token)).body.workflowRun, null)
    assert.strictEqual((await request(port(), 'GET', panelB.route + workflowRoute, panelB.token)).status, 404)
    assert.strictEqual((await request(port(), 'POST', panelB.route + workflowRoute + '/stop', panelB.token, {})).status, 404)
    assert.strictEqual((await request(port(), 'POST', panelB.route + workflowRoute + '/submit', panelB.token, {})).status, 404)
    assert.strictEqual((await request(port(), 'GET', panelB.route + workflowRoute + '/artifact?id=end', panelB.token)).status, 404)
    assert.strictEqual((await request(port(), 'GET', panelA.route + workflowRoute, panelA.token)).status, 200)
    const fixtureUrl = 'http://127.0.0.1:' + model.address().port
    service.plugins.options.settings.update({ mcpServers: [{ name: 'workflow_fixture', transport: 'http', url: fixtureUrl + '/fixture-mcp', permission: 'read' }] })
    await service.plugins.requireService('mcp').reload()
    const toolName = 'host__hesyn__entity_list'
    const capabilityCatalog = (await request(port(), 'GET', panelA.route + '/workflows', panelA.token)).body.capabilities
    assert(capabilityCatalog.tools.some(tool => tool.name === toolName))
    assert(!capabilityCatalog.tools.some(tool => String(tool.name).startsWith('mcp__')), 'remote sessions must not expose MCP tools')
    const skill = '01-app-builtin/workflow-process-designer'
    assert(capabilityCatalog.skills.some(item => item.id === skill))
    const nodes = [
      { id: 'start', type: 'start' },
      { id: 'fixed', type: 'tool', pos: [340, 120], tool: { name: toolName, arguments: {}, permission: 'readonly' } },
      { id: 'agent', type: 'agent', text: 'HEADLESS_WORKFLOW_FIXTURE', skills: [skill], agent: { tools: [toolName] } },
      { id: 'end', type: 'end', deliverable: { format: 'text', name: '验证结论' } }
    ]
    const draftRoute = panelA.route + '/workflows/drafts'
    const createdDraft = await request(port(), 'POST', draftRoute, panelA.token, { name: '宿主节点验证', version: 2, nodes,
      edges: nodes.slice(1).map((node, index) => ({ from: nodes[index].id, to: node.id })) })
    assert.strictEqual(createdDraft.status, 201, JSON.stringify(createdDraft.body))
    const definition = createdDraft.body.definition
    const draftId = definition.id
    assert.strictEqual((await request(port(), 'GET', panelB.route + '/workflows/drafts/' + draftId, panelB.token)).status, 404)
    assert(!(await request(port(), 'GET', panelB.route + '/workflows', panelB.token)).body.workflows.some(item => item.id === draftId))
    const edited = { ...definition, description: '修订时保留原有布局', nodes: definition.nodes.map(({ pos, ...node }) => node) }
    const savedDraft = await request(port(), 'PUT', draftRoute + '/' + draftId, panelA.token, edited)
    assert.strictEqual(savedDraft.status, 200, JSON.stringify(savedDraft.body))
    assert.deepStrictEqual(savedDraft.body.definition.nodes[1].pos, [340, 120])
    assert.strictEqual((await request(port(), 'PUT', draftRoute + '/' + draftId, panelA.token, edited)).status, 409)
    const workflowBefore = hostCalls.length
    const remoteRun = await request(port(), 'POST', panelA.route + '/workflows/run', panelA.token, { workflowId: draftId, confirmed: true })
    assert.strictEqual(remoteRun.status, 201, JSON.stringify(remoteRun.body))
    const id = remoteRun.body.runId
    await waitFor(() => ['succeeded', 'failed', 'waiting'].includes(workflowService.detail({ id }).status), 'remote Tool, Agent and MCP nodes', 12000)
    const detail = workflowService.detail({ id })
    assert.strictEqual(detail.status, 'succeeded', JSON.stringify(detail.steps.map(({ id, status, error, waitReason }) => ({ id, status, error, waitReason }))))
    const routed = hostCalls.slice(workflowBefore)
    assert.strictEqual(routed.length, 2)
    assert(routed.every(call => call.clientId === clientId && call.command.sessionId === panelA.sessionId && call.command.tool === 'entity_list'))
    assert(modelBodies.some(body => body.messages.some(message => typeof message.content === 'string' && message.content.includes('HEADLESS_WORKFLOW_FIXTURE') && message.content.includes('workflow-process-designer'))))
    const delivered = detail.deliverables.find(item => item.status === 'delivered')
    assert(delivered)
    const content = await request(port(), 'GET', panelA.route + '/workflows/runs/' + id + '/artifact?id=' + delivered.id, panelA.token)
    assert.strictEqual(content.status, 200)
    assert(Buffer.from(content.body.bytes, 'base64').length > 0)
    assert.strictEqual((await context('project-b', 'changed-project')).status, 200)
    const callsBeforeMismatch = hostCalls.length
    const wrongProject = await request(port(), 'POST', panelA.route + '/workflows/run', panelA.token, { workflowId: draftId, confirmed: true })
    assert.strictEqual(wrongProject.status, 400)
    assert.strictEqual(hostCalls.length, callsBeforeMismatch)
    assert.strictEqual((await context('project-a', 'reconnected-context')).status, 200)
    const operations = [
      { operationId: 'batch-first', capabilityId: 'fixture.first', input: {} },
      { operationId: 'batch-second', capabilityId: 'fixture.second', input: {} }
    ]
    const writeNodes = [
      { id: 'start', type: 'start' },
      { id: 'create', type: 'tool', tool: { name: 'host__hesyn__entity_create', permission: 'workspace', arguments: { resourceId: 'isolated-fixture', point: {} } } },
      { id: 'capability', type: 'tool', tool: { name: 'host__hesyn__hesyn_call', permission: 'workspace', arguments: { capabilityId: 'fixture.write', input: {} } } },
      { id: 'batch', type: 'tool', tool: { name: 'host__hesyn__hesyn_batch', permission: 'workspace', arguments: { operations } } },
      { id: 'end', type: 'end' }
    ]
    const writeDraft = await request(port(), 'POST', draftRoute, panelA.token, { name: '宿主写入审批', version: 2, nodes: writeNodes,
      edges: writeNodes.slice(1).map((node, index) => ({ from: writeNodes[index].id, to: node.id })) })
    assert.strictEqual(writeDraft.status, 201, JSON.stringify(writeDraft.body))
    const writesBefore = hostCalls.length
    const writeRun = await request(port(), 'POST', panelA.route + '/workflows/run', panelA.token, { workflowId: writeDraft.body.definition.id, confirmed: true })
    assert.strictEqual(writeRun.status, 201, JSON.stringify(writeRun.body))
    const approvalsRoute = panelA.route + '/approvals'
    async function pendingWorkflowApproval() {
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const result = await request(port(), 'GET', approvalsRoute, panelA.token)
        const approval = result.body.approvals.find(item => item.workflow)
        if (approval) return approval
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      throw Error('Workflow write approval did not reach the session: ' + JSON.stringify(workflowService.detail({ id: writeRun.body.runId }).steps))
    }
    for (let step = 0; step < 3; step++) {
      const approval = await pendingWorkflowApproval()
      assert.strictEqual(hostCalls.length, writesBefore + step, 'the host must not receive any call before explicit approval')
      const decision = await request(port(), 'POST', approvalsRoute + '/' + approval.id, panelA.token, { approved: true, remember: 'session' })
      assert.strictEqual(decision.status, 200)
      assert.strictEqual(decision.body.remember, undefined, 'workflow approval must never grant the whole session')
    }
    await waitFor(() => workflowService.detail({ id: writeRun.body.runId }).status === 'succeeded', 'approved remote writes')
    assert.deepStrictEqual(hostCalls.slice(writesBefore).map(call => [call.clientId, call.command.tool]), [
      [clientId, 'entity_create'], [clientId, 'hesyn_call'], [clientId, 'hesyn_batch']
    ])
    assert.deepStrictEqual(hostCalls[writesBefore + 2].command.args.operations, operations)
    console.log('PASS remote Host writes and generic Host capability calls require and receive individual approvals')
    console.log('PASS scoped draft revisions, real SSE tool/Agent calls, bound skill, no remote MCP, delivery and project switch rejection')
    // 各自消息只带自己的上下文，不串用另一个面板的项目快照。
    let mark = modelBodies.length
    await send(panelA.route, panelA.token, 'multi_message_a')
    assert(modelBodies[mark].messages.some(m => m.role === 'user' && m.content.includes('reconnected-context')))
    assert(!modelBodies[mark].messages.some(m => m.role === 'user' && m.content.includes('client-b-context')))
    mark = modelBodies.length
    await send(panelB.route, panelB.token, 'multi_message_b')
    assert(modelBodies[mark].messages.some(m => m.role === 'user' && m.content.includes('client-b-context')))
    assert(!modelBodies[mark].messages.some(m => m.role === 'user' && m.content.includes('reconnected-context')))
    console.log('PASS two panels stay connected with isolated project context')

    // 宿主取票前会刷新本页上下文：会话必须绑定刚上报上下文的面板，而不是最后打开的页面。
    assert.strictEqual((await context('project-a', 'panel-a-refresh-before-ticket')).status, 200)
    const latestSession = await request(port(), 'POST', '/api/v1/direct/session', key, {})
    assert.strictEqual(latestSession.status, 201, JSON.stringify(latestSession.body))
    const latestRoute = '/api/v1/sessions/' + latestSession.body.sessionId
    const latestToken = (await request(port(), 'POST', latestRoute + '/panel-token', key, { credential: latestSession.body.credential })).body.token
    const latestReply = await send(latestRoute, latestToken, 'multi_newest_session')
    assert.notStrictEqual(latestReply.failed, true)
    assert(modelBodies[modelBodies.length - 1].messages.some(m => m.role === 'user' && m.content.includes('panel-a-refresh-before-ticket')))
    console.log('PASS session creation follows the panel that just refreshed its context, so each page binds independently')

    // 工具调用只下发到会话所属面板；其他面板不能代答结果，也收不到该会话的事件。
    capabilityCalls = 0; scenario = 'capabilities'; clientA.autoReply = false
    const firstPendingCall = hostCalls.length
    let toolRun = null
    try {
      toolRun = send(panelA.route, panelA.token, 'multi_tool_a')
      await waitFor(() => hostCalls.slice(firstPendingCall).some(item => item.clientId === clientId && item.command.sessionId === panelA.sessionId), 'tool call routed to owning panel')
      const call = hostCalls.filter(item => item.command.sessionId === panelA.sessionId).pop().command
      assert(!hostCalls.some(item => item.clientId === clientBId && item.command.id === call.id))
      const forged = await request(port(), 'POST', '/api/v1/direct/tool-result', key, { clientId: clientBId, protocolVersion: 1, id: call.id, status: 'succeeded', result: { capabilities: [] } })
      assert.strictEqual(forged.status, 409); assert.strictEqual(forged.body.error, 'HOST_RESULT_UNKNOWN')
      const envelope = { clientId, protocolVersion: 1, id: call.id, status: 'succeeded' }
      const oversized = await request(port(), 'POST', '/api/v1/direct/tool-result', key, {
        ...envelope, result: { file: { base64: 'A'.repeat(8 * 1024 * 1024) } }
      })
      assert.strictEqual(oversized.status, 413)
      assert.strictEqual(oversized.body.error, 'BODY_TOO_LARGE')
      const accepted = await request(port(), 'POST', '/api/v1/direct/tool-result', key, {
        ...envelope,
        result: {
          capabilities: [{ id: 'one' }, { id: 'two' }, { id: 'three' }],
          file: { name: 'scene.jpg', mimeType: 'image/jpeg', base64: 'A'.repeat(150000) }
        }
      })
      assert.strictEqual(accepted.status, 200, JSON.stringify(accepted.body))
      assert.notStrictEqual((await toolRun).failed, true)
    } finally {
      clientA.autoReply = true
      if (toolRun) await toolRun.catch(() => {})
    }
    assert(clientA.events.some(event => event.sessionId === panelA.sessionId))
    assert(!clientB.events.some(event => event.sessionId === panelA.sessionId))
    console.log('PASS tool calls and tool events stay on the owning panel')

    // 面板断开只影响自己的会话；另一个面板的项目不受牵连。
    clientA.autoReply = false
    const beforeDisconnect = hostCalls.length
    const interrupted = await request(port(), 'POST', panelA.route + '/workflows/run', panelA.token, { workflowId: draftId, confirmed: true })
    assert.strictEqual(interrupted.status, 201)
    await waitFor(() => hostCalls.length === beforeDisconnect + 1, 'workflow tool call pending in disconnected client')
    await closeClient(clientA)
    await waitFor(() => workflowService.detail({ id: interrupted.body.runId }).status === 'failed', 'disconnected workflow stops without replay')
    const interruptedDetail = workflowService.detail({ id: interrupted.body.runId })
    assert(interruptedDetail.steps.find(step => step.id === 'fixed').error.includes('HOST_RESULT_UNCERTAIN'))
    assert.strictEqual(hostCalls.length, beforeDisconnect + 1)
    assert.strictEqual(workflowService.detail({ id: interrupted.body.runId }).steps.find(step => step.id === 'agent').status, 'skipped')
    const orphan = await send(panelA.route, panelA.token, 'multi_message_orphan')
    assert.strictEqual(orphan.failed, true); assert(orphan.messages.some(m => String(m.content).includes('HOST_CONTEXT_UNAVAILABLE')))
    assert.notStrictEqual((await send(panelB.route, panelB.token, 'multi_message_b_after_a')).failed, true)
    const one = await request(port(), 'GET', '/api/v1/direct/info', key)
    assert.strictEqual(one.body.clients, 1)
    console.log('PASS disconnecting one panel leaves the other panel working')

    // 面板换新 clientId 重连后，同一项目回来自动接回原会话；其他项目仍是另一个面板。
    clientId = crypto.randomUUID(); clientA = await connect(clientId)
    assert.strictEqual((await context('project-a', 'panel-a-reconnected')).status, 200)
    const resumed = await send(panelA.route, panelA.token, 'multi_message_resumed')
    assert.notStrictEqual(resumed.failed, true)
    assert(modelBodies[modelBodies.length - 1].messages.some(m => m.role === 'user' && m.content.includes('panel-a-reconnected')))
    assert.notStrictEqual((await send(panelB.route, panelB.token, 'multi_message_b_after_reconnect')).failed, true)
    // 第三个面板可以继续加入，不会被前两个挡住。
    const clientCId = crypto.randomUUID(); const clientC = await connect(clientCId)
    const three = await request(port(), 'GET', '/api/v1/direct/info', key)
    assert.strictEqual(three.body.clients, 3)
    await closeClient(clientC)
    console.log('PASS reconnected panel resumes its project and further panels can join')

    const globalRequest = { conversationScope: 'global', clientId }
    const created = await request(port(), 'POST', '/api/v1/direct/session', key, globalRequest)
    assert.strictEqual(created.status, 201)
    const globalRoute = '/api/v1/sessions/' + created.body.sessionId
    const globalPanel = await request(port(), 'POST', globalRoute + '/panel-token', key, { credential: created.body.credential })
    assert.strictEqual(globalPanel.status, 200)
    await closeClient(clientA)
    clientA = await connect(clientId)
    const resumeRequest = { ...globalRequest, sessionId: created.body.sessionId }
    for (const payload of [globalRequest, resumeRequest]) {
      const unavailable = await request(port(), 'POST', '/api/v1/direct/session', key, payload)
      assert.strictEqual(unavailable.status, 409)
      assert.strictEqual(unavailable.body.error, 'HOST_CONTEXT_UNAVAILABLE')
    }
    const message = { text: '重连后的首条消息', requestId: 'global_ready_after_reconnect' }
    const rejected = await request(port(), 'POST', globalRoute + '/messages', globalPanel.body.token, message)
    assert.strictEqual(rejected.status, 412)
    assert.strictEqual(rejected.body.error, 'HOST_CONTEXT_UNAVAILABLE')
    assert.strictEqual((await context('project-a', 'global-recovered')).status, 200)
    const renewed = await request(port(), 'POST', '/api/v1/direct/session', key, resumeRequest)
    assert.strictEqual(renewed.status, 200)
    assert.strictEqual(renewed.body.sessionId, created.body.sessionId)
    assert.notStrictEqual((await send(globalRoute, globalPanel.body.token, message.requestId, message.text)).failed, true)
    console.log('PASS global tickets wait for a fresh snapshot and rejected messages are safe to send after reconnect')

    const target = { sessionId: 'host-authorization', hostInstanceId: clientId, projectId: 'project-a', sceneId: 'project-a', sceneEpoch: 0, contextGeneration: 1 }
    assert.strictEqual((await request(port(), 'POST', '/api/v1/direct/context', key, {
      clientId, sceneId: 'project-a', target, hostApproval: true,
      chatApproval: { sessionId: created.body.sessionId, mode: 'full' },
      capabilities: [{ id: 'project.list', available: true }]
    })).status, 200)
    const modelCount = modelBodies.length
    clientA.projectCatalog = largeProjectCatalog.map(({ id, name }) => ({ id, name }))
    const listed = await send(globalRoute, globalPanel.body.token, 'global_fast_list_projects', '列出所有项目')
    assert(listed.messages.some(message => message.role === 'assistant' && message.content.includes('「Catalog project 23」')))
    assert.strictEqual(modelBodies.length, modelCount)
    delete clientA.projectCatalog
    scenario = 'host-approval'
    const beforeDelegation = hostCalls.length
    const delegated = await send(globalRoute, globalPanel.body.token, 'global_host_approval', '更新测试项目名称')
    assert.notStrictEqual(delegated.failed, true)
    assert.strictEqual(hostCalls.length, beforeDelegation + 1)
    assert.strictEqual(hostCalls[beforeDelegation].command.hostApproval, true)
    assert.deepStrictEqual(hostCalls[beforeDelegation].command.target, target)
    console.log('PASS project list bypasses the model and eligible writes reach the bound host without Agent approval')
    const generalPrompt = modelBodies.at(-1).messages.find(message => message.role === 'system').content
    assert(generalPrompt.includes('当前工作模式：一般操作'))
    assert(generalPrompt.includes('当前 SageFlow 权限：完全权限'))
    assert(generalPrompt.includes('# SageFlow 工作入口'))
    assert(!generalPrompt.includes('SAVED_WORKFLOWS_JSON:'))
    scenario = 'plain'
    await send(globalRoute, globalPanel.body.token, 'global_complex_work', '设计一个包含复核的工作流')
    const complexPrompt = modelBodies.at(-1).messages.find(message => message.role === 'system').content
    assert(complexPrompt.includes('当前工作模式：复杂流程'))
    assert(complexPrompt.includes('当前 SageFlow 权限：完全权限'))
    assert(complexPrompt.includes('SAVED_WORKFLOWS_JSON:'))
    assert.strictEqual((await request(port(), 'POST', '/api/v1/direct/context', key, {
      clientId, sceneId: 'project-a', target, hostApproval: true,
      chatApproval: { sessionId: crypto.randomUUID(), mode: 'full' }
    })).status, 200)
    await send(globalRoute, globalPanel.body.token, 'global_other_session_approval', '询问权限模式')
    const otherSessionPrompt = modelBodies.at(-1).messages.find(message => message.role === 'system').content
    assert(otherSessionPrompt.includes('当前 SageFlow 权限：用户确认'))
    console.log('PASS SageFlow approval prompt follows the setting for the same chat only')

    const extensionRoute = globalRoute + '/extensions'
    const catalog = await request(port(), 'GET', extensionRoute, globalPanel.body.token)
    assert.strictEqual(catalog.status, 200)
    assert.deepStrictEqual(catalog.body.skillIds, [skillId])
    const names = catalog.body.tools.map(tool => tool.name)
    for (const name of ['load_skill', 'search_skills', 'knowledge_search', 'knowledge_read_source', mcpName]) assert(names.includes(name), name)
    assert.strictEqual((await request(port(), 'GET', extensionRoute, panelB.token)).status, 401)
    scenario = 'extensions'
    extensionCalls = [
      { name: 'load_skill', args: { name: '04-user-skills/frontend-visual-audit' } },
      { name: 'load_skill', args: { name: skillId } },
      { name: 'knowledge_search', args: { query: 'SQLite' } }
    ]
    const extensionMark = modelBodies.length
    await send(globalRoute, globalPanel.body.token, 'extension_fixture_read', '查看授权技能和项目资料')
    const results = modelBodies.slice(extensionMark).at(-1).messages.filter(message => message.role === 'tool')
    assert(results.some(message => message.content.includes('DENIED: skill')))
    assert(results.some(message => message.content.includes(sourceId)))
    assert(results.some(message => message.content.includes('# SageFlow 工作入口')))
    extensionCalls = [{ name: mcpName, args: { text: 'catalog-fixture' } }, { name: 'knowledge_read_source', args: { id: sourceId } }]
    const mcpMark = mcpCalls.length
    await send(globalRoute, globalPanel.body.token, 'extension_fixture_source', '读取来源并调用已授权工具')
    assert.strictEqual(mcpCalls.length, mcpMark + 1)
    assert(modelBodies.at(-1).messages.some(message => message.role === 'tool' && message.content.includes('fixture handbook')))
    extensionCalls = [{ name: 'knowledge_search', args: { query: 'termwithnomatchingdocument' } }]
    await send(globalRoute, globalPanel.body.token, 'extension_fixture_empty', '查找未收录的资料')
    assert(modelBodies.at(-1).messages.some(message => message.role === 'tool' && message.content === '{"items":[]}'))
    assert.strictEqual((await context('project-b', 'no-local-knowledge')).status, 200)
    const unrelated = await request(port(), 'GET', extensionRoute, globalPanel.body.token)
    assert(!unrelated.body.tools.some(tool => tool.name.startsWith('knowledge_')))
    extensionCalls = [{ name: 'knowledge_read_source', args: { id: sourceId } }]
    await send(globalRoute, globalPanel.body.token, 'extension_fixture_unbound', '查看其他项目资料')
    assert(modelBodies.at(-1).messages.some(message => message.role === 'tool' && message.content.includes('outside session tool policy')))
    console.log('PASS session catalog, restricted skills, local citations, MCP and unlinked project checks')

  } finally {
    if (clientA) clientA.stream.destroy()
    if (clientB) clientB.stream.destroy()
    if (service) await service.close()
    await new Promise(resolve => model.close(resolve))
    fs.rmSync(home, { recursive: true, force: true })
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
