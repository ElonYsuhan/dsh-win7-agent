'use strict'

// 真实 Chromium（Electron 22.3.27 / Chromium 108）验证 AgentPanel：
// 跨源加载、挂载、发送、流式回复、工具与审批、卸载/重新挂载、页面刷新、
// Service 重启后重新注入票据、销毁，以及宿主 Origin 下的 IndexedDB 恢复。
// 同时用自签名证书验证 HTTPS 入口；自签名仅用于本机测试，不代表生产证书。
// 使用测试 Host 与确定性模型替身，不是 HESYN 或授权模型验收。

const assert = require('assert')
const crypto = require('crypto')
const fs = require('fs')
const http = require('http')
const https = require('https')
const os = require('os')
const path = require('path')
const vm = require('vm')
const { spawnSync } = require('child_process')
const { createService } = require('../service')
const { HostConnector } = require('../src/main/host-connector/client')
const { BrowserDriver } = require('../src/main/agent/browser-driver')
const { hash } = require('../src/main/service/repository')
const VERSION = require('../src/panel/manifest.json').version

const ROOT = path.resolve(__dirname, '..')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function wait(check, label, attempts) {
  for (let index = 0; index < (attempts || 200); index++) {
    try { const value = await check(); if (value) return value } catch (_) {}
    await sleep(100)
  }
  throw Error('Timeout: ' + label)
}
function listen(server) { return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port))) }
function close(server) { return new Promise(resolve => server.close(resolve)) }
function electronBinary() {
  const configured = process.env.AGENT_NODE16_EXECUTABLE || process.env.AGENT_ELECTRON
  if (configured && fs.existsSync(configured)) return configured
  for (const base of [path.join(ROOT, 'node_modules/electron'), path.resolve(ROOT, '../../../node_modules/electron')]) {
    const info = path.join(base, 'path.txt')
    if (fs.existsSync(info)) return path.join(base, 'dist', fs.readFileSync(info, 'utf8').trim())
  }
  throw Error('未找到 Electron 22 运行时；请设置 AGENT_NODE16_EXECUTABLE 或准备 node_modules。')
}
async function freePort() {
  const server = http.createServer()
  const port = await listen(server)
  await close(server)
  return port
}

function hostPage(serviceOrigin, panelVersion) {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' ${serviceOrigin}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ${serviceOrigin}; worker-src 'self' blob:">
<title>Host 工作台</title></head><body>
<div id="host"></div>
<script type="module" src="/host.js"></script></body></html>`
}

function hostScript(serviceOrigin, panelVersion) {
  const base = serviceOrigin + '/panel/' + panelVersion
  const previous = process.argv.includes('--versions') ? "import '" + serviceOrigin + "/panel/1.0.22/agent-panel.js'\n" : ''
  return `${previous}import AgentPanel from ${JSON.stringify(base + '/agent-panel.js')}
import { createHostStorage } from ${JSON.stringify(base + '/host-storage.js')}
const state = { panel: null, sessionId: localStorage.getItem('panel-session') || '', attached: 0, detached: 0, events: [] }
const storage = createHostStorage({ databaseName: 'agent-panel-e2e' })
async function ticket(request) {
  // 组件内置历史/新建会传入目标会话；未传时沿用当前会话（空字符串表示新建）。
  const requested = request && typeof request.sessionId === 'string' ? request.sessionId : state.sessionId
  const response = await fetch('/ticket?sessionId=' + encodeURIComponent(requested)) // win7-exempt: 模板将注入 Chromium 页面执行，非 Node 侧代码
  if (!response.ok) throw new Error('ticket failed: ' + response.status)
  const value = await response.json()
  state.sessionId = value.sessionId
  localStorage.setItem('panel-session', value.sessionId)
  return { sessionId: value.sessionId, credential: value.credential }
}
const options = {
  endpoint: ${JSON.stringify(serviceOrigin)},
  sessionId: state.sessionId || undefined,
  auth: { ticket },
  storage,
  theme: 'dark',
  hostConnector: { attach() { state.attached += 1 }, detach() { state.detached += 1 } },
  onNewSession() { state.newSession = (state.newSession || 0) + 1 },
  onHistory() { state.history = (state.history || 0) + 1 },
  onEvent(event) { state.events.push(event.type) }
}
window.__panelState = state
window.__options = options
window.__mount = async () => {
  if (state.panel) return true
  state.panel = await AgentPanel.mount(document.getElementById('host'), options)
  window.__panel = state.panel
  return true
}
window.__unmount = () => { if (state.panel) { AgentPanel.unmount(state.panel); state.panel = null } }
window.__destroy = () => { if (state.panel) { state.panel.destroy(); state.panel = null } }
window.__ready = () => Boolean(window.__panel && window.__panel.connected && window.__panel.shadowRoot)`
}

async function workflowSmoke(browser, service, modelWorkflow) {
  const workflowSession = await browser.evaluate('window.__panel.sessionId')
  const workflows = service.plugins.requireService('workflows')
  const flow = workflows.save({
    name: '编码工作流', version: 2,
    nodes: [
      { id: 'start', type: 'start' },
      { id: 'human', type: 'human', title: '需求上传', interaction: { version: 1, type: 'handle' },
        inputSchema: { type: 'object', required: ['description'], properties: { description: { type: 'string', minLength: 10, maxLength: 4000 } } },
        processing: { version: 1, blocks: [{ type: 'form' }, { type: 'attachments' }] } },
      { id: 'review', type: 'human', title: '审核需求', interaction: { version: 1, type: 'review' } },
      { id: 'end', type: 'end' }
    ],
    edges: [{ from: 'start', to: 'human' }, { from: 'human', to: 'review' }, { from: 'review', to: 'end' }]
  })
  modelWorkflow.id = flow.id
  const workflowForm = 'window.__panel.shadowRoot.querySelector(".panel-workflow-fields textarea")'
  const send = text => browser.evaluate(`(() => {
    const panel = window.__panel
    panel._input.value = ${JSON.stringify(text)}
    panel._input.dispatchEvent(new Event('input'))
    panel._submit()
    return true
  })()`)
  await send('推荐编码工作流')
  await wait(() => browser.evaluate(`!window.__panel.running && Boolean(window.__panel.shadowRoot.querySelector('.panel-workflow-suggest'))`), 'recommendation in the completed chat turn')
  await browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-workflow-suggest .panel-button').click(); true`)
  await wait(() => browser.evaluate(`Boolean(window.__panel.shadowRoot.querySelector('.panel-workflow-suggest ol:not([hidden]) li'))`), 'recommendation opens the real workflow node list')
  const latest = workflows.save({ ...flow, description: '启动前更新定义' })
  const start = 'window.__panel.shadowRoot.querySelector(".panel-workflow-suggest .panel-ui-button")'
  await browser.evaluate(`${start}.click(); true`)
  await wait(() => browser.evaluate(`${start}?.textContent === '确认启动 v${latest.revision}'`), 'old card confirms the latest revision')
  const next = workflows.save({ ...latest, description: '确认期间更新定义' })
  await browser.evaluate(`${start}.click(); true`)
  await wait(() => browser.evaluate(`${start}?.textContent === '开启工作流' && !${start}.disabled`), 'stale confirmation rejected')
  assert.equal(workflows.sessionRun(workflowSession), null)
  await browser.evaluate(`${start}.click(); true`)
  await wait(() => browser.evaluate(`${start}?.textContent === '确认启动 v${next.revision}'`), 'confirmation uses current revision')
  await browser.evaluate(`${start}.click(); true`)
  await wait(() => browser.evaluate(`Boolean(${workflowForm})`), 'latest-revision form opens')
  const cardRun = workflows.sessionRun(workflowSession)
  assert.equal(workflows.detail({ id: cardRun.runId }).revision, next.revision)
  workflows.stop({ id: cardRun.runId })
  await wait(() => browser.evaluate(`!${workflowForm}`), 'test instance closes')

  try {
    await send('启动编码工作流')
    await wait(() => browser.evaluate(`(() => {
      const approval = window.__panel.shadowRoot.querySelector('.panel-approval .panel-primary')
      if (approval) approval.click()
      return Boolean(approval || ${workflowForm})
    })()`), 'workflow approval or waiting form')
    await wait(() => browser.evaluate(`Boolean(${workflowForm})`), 'waiting workflow form while the Agent is still replying')
    assert.equal(await browser.evaluate('window.__panel.running'), true)
    assert(service.repo.events(workflowSession, 0).some(entry => entry.event.type === 'workflow:run'), 'service must publish an explicit run event')
    await browser.evaluate(`${workflowForm}.value = '完成编码工作流的测试需求描述'`)
    await browser.evaluate(`Array.from(window.__panel.shadowRoot.querySelectorAll('.panel-workflow-progress summary')).pop().click(); true`)
    assert.equal(await browser.evaluate(`Array.from(window.__panel.shadowRoot.querySelectorAll('.panel-workflow-progress')).pop().open`), true)
    if (process.argv.includes('--screenshot')) {
      await browser.evaluate(`window.__panel.setTheme('light'); window.__panel._scrollToBottom(); true`)
      fs.writeFileSync(path.join(ROOT, 'release/validation/panel-workflow-1.0.35.png'), Buffer.from(await browser.screenshot(), 'base64'))
    }
  } catch (error) {
    console.error('Workflow event trace:', service.repo.events(workflowSession, 0).map(({ event }) => [event.type, event.name, event.outcome, event.result, event.message]))
    throw error
  } finally {
    modelWorkflow.finish?.()
  }
  const workflowRun = workflows.sessionRun(workflowSession)
  assert(workflowRun)
  await wait(() => browser.evaluate('!window.__panel.running'), 'agent turn finished')
  const suggestionStaysInHistory = `(() => {
    const root = window.__panel.shadowRoot
    const cards = root.querySelectorAll('.panel-workflow-suggest')
    const followUp = [...root.querySelectorAll('.panel-bubble.user')].find(bubble => bubble.textContent.includes('启动编码工作流'))
    return cards.length === 1 && followUp &&
      Boolean(cards[0].compareDocumentPosition(followUp) & Node.DOCUMENT_POSITION_FOLLOWING)
  })()`
  assert(await browser.evaluate(suggestionStaysInHistory), 'recommendation stays above the following turn after it finishes')
  assert.equal(await browser.evaluate(`${workflowForm}?.value`), '完成编码工作流的测试需求描述', 'turn completion preserves the live form and draft')
  await browser.evaluate(`(async () => {
    const panel = window.__panel
    const options = panel._options
    panel.disconnect()
    await panel.connect(options)
    return true
  })()`, { awaitPromise: true })
  await wait(() => browser.evaluate(`Boolean(${workflowForm})`), 'workflow restored from the same session')
  assert(await browser.evaluate(suggestionStaysInHistory), 'recommendation restores at its original tool message after reconnect')
  await browser.evaluate(`(() => {
    const root = window.__panel.shadowRoot
    ${workflowForm}.value = '完成编码工作流的测试需求描述'
    const transfer = new DataTransfer()
    transfer.items.add(new File([new Uint8Array(150 * 1024)], '需求.txt'))
    root.querySelector('.panel-workflow-form input[type=file]').files = transfer.files
    root.querySelector('.panel-workflow-decisions button').click()
    return true
  })()`)
  const runId = workflowRun.runId
  await wait(() => browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-workflow-run-status')?.textContent.includes('审核需求')`), 'next workflow form is pushed into the same panel')
  await browser.evaluate(`[...window.__panel.shadowRoot.querySelectorAll('.panel-workflow-decisions button')].find(button => button.textContent === '已审阅，继续').click(); true`)
  await wait(() => workflows.detail({ id: runId }).status === 'succeeded', 'workflow submitted and completed')
  await wait(() => browser.evaluate(`!${workflowForm}`), 'completed workflow clears its form')
  await wait(() => browser.evaluate(`Boolean(window.__panel.shadowRoot.querySelector('.panel-workflow-artifact-row button'))`), 'deliverable download control')
  const artifact = workflows.detail({ id: runId }).deliverables.find(item => item.status === 'delivered')
  assert(artifact)
  const chunk = await browser.evaluate(`window.__panel._request(${JSON.stringify('/workflows/runs/' + runId + '/artifact?id=' + artifact.id)})`, { awaitPromise: true })
  assert(chunk.size > 0 && chunk.bytes, 'download must read real deliverable bytes')
  console.log('PASS 工作流真实人工表单跨回合保留、重连恢复、附件提交和完成')
}

async function main() {
  const workflowOnly = process.argv.includes('--workflow')
  const ragflowMode = process.argv.includes('--ragflow')
  const ragflowKey = 'ragflow-' + 'r'.repeat(28)
  const ragflowQuote = '访客在前台登记后领取访客卡。'
  const directKey = workflowOnly ? 'fixture-browser-direct-key' : ''
  const directClientId = crypto.randomUUID()
  const overflowEvents = Number(process.env.AGENT_PANEL_OVERFLOW_EVENTS || 650)
  assert(Number.isSafeInteger(overflowEvents) && overflowEvents > 500 && overflowEvents <= 1000000, 'overflow fixture count must be 501..1000000')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-panel-browser-'))
  const hostHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-panel-browser-host-'))
  const userToken = 'u'.repeat(32), hostToken = 'h'.repeat(32)
  const modelBodies = []
  const modelWorkflow = {}
  const model = http.createServer((req, res) => {
    let data = ''
    req.on('data', chunk => { data += chunk })
    req.on('end', () => {
      if (ragflowMode && req.url.startsWith('/api/v1/')) {
        res.setHeader('content-type', 'application/json')
        if (req.headers.authorization !== 'Bearer ' + ragflowKey) {
          res.writeHead(401); res.end('{}'); return
        }
        if (req.url.startsWith('/api/v1/datasets?')) {
          res.end(JSON.stringify({ code: 0, data: [{ id: 'office-guide', name: '办公室指南' }] })); return
        }
        if (req.url === '/api/v1/retrieval') {
          const request = JSON.parse(data)
          assert.deepStrictEqual(request.dataset_ids, ['office-guide'])
          res.end(JSON.stringify({ code: 0, data: { chunks: [{ id: 'office-1', document_keyword: 'office.md', content: ragflowQuote }] } })); return
        }
        res.writeHead(404); res.end('{}'); return
      }
      modelBodies.push(JSON.parse(data))
      const hasTool = modelBodies[modelBodies.length - 1].messages.some(message => message.role === 'tool')
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const messages = modelBodies[modelBodies.length - 1].messages
      const lastUser = messages.map(item => item.role).lastIndexOf('user')
      const userText = String(messages[lastUser]?.content)
      if (ragflowMode) {
        const hasResult = messages.slice(lastUser + 1).some(item => item.role === 'tool')
        const delta = hasResult
          ? { content: '检索结果：' + ragflowQuote }
          : { tool_calls: [{ index: 0, id: 'ragflow_search_fixture', type: 'function', function: {
            name: 'ragflow_retrieve',
            arguments: JSON.stringify({ query: '如何办理访客卡', datasetIds: ['office-guide'] })
          } }] }
        res.end('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\ndata: [DONE]\n\n')
        return
      }
      if (process.argv.includes('--attachments')) {
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '已读取' } }] }) + '\n\n')
        setTimeout(() => res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '附件。' } }] }) + '\n\ndata: [DONE]\n\n'), 800)
        return
      }
      const workflowTool = userText.includes('启动编码工作流') ? 'workflow_run' : userText.includes('推荐编码工作流') ? 'workflow_suggest' : ''
      if (modelWorkflow.id && workflowTool) {
        const finish = delta => res.end('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\ndata: [DONE]\n\n')
        if (!messages.slice(lastUser + 1).some(item => item.role === 'tool')) {
          const args = { workflowId: modelWorkflow.id, ...(workflowTool === 'workflow_suggest' ? { reason: '可办理当前需求' } : {}) }
          finish({ tool_calls: [{ index: 0, id: workflowTool + '_call', type: 'function', function: { name: workflowTool, arguments: JSON.stringify(args) } }] })
        } else if (workflowTool === 'workflow_suggest') {
          finish({ content: '已推荐编码工作流。' })
        } else {
          const timer = setTimeout(() => modelWorkflow.finish?.(), 15000)
          modelWorkflow.finish = () => { clearTimeout(timer); finish({ content: '已启动工作流。' }); modelWorkflow.finish = null }
        }
        return
      }
      if (!hasTool || (userText.includes('停止测试') && !messages.slice(lastUser + 1).some(message => message.role === 'tool'))) {
        res.end('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'host__host__lookup', arguments: '{}' } }] } }] }) + '\n\ndata: [DONE]\n\n')
        return
      }
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '测试 ' } }] }) + '\n\n')
      setTimeout(() => { res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Host 已返回结果。' } }] }) + '\n\ndata: [DONE]\n\n'); res.end() }, 1500)
    })
  })
  const modelPort = await listen(model)

  let service, connector, hostServer, browser, standaloneBrowser, secureBrowser, tlsHostServer, service2, directStream
  let secureHome
  try {
    const servicePort = await freePort()
    const serviceOrigin = 'http://127.0.0.1:' + servicePort
    hostServer = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (url.pathname === '/ticket') {
        const sessionId = url.searchParams.get('sessionId') || ''
        try {
          let result
          if (workflowOnly) {
            result = await postJson(serviceOrigin + '/api/v1/direct/session', directKey, { clientId: directClientId, sessionId, projectId: 'workflow-fixture' })
          } else if (sessionId) {
            result = await postJson(serviceOrigin + '/api/v1/sessions/' + encodeURIComponent(sessionId) + '/tickets', userToken, {})
          } else {
            result = await postJson(serviceOrigin + '/api/v1/sessions', userToken, { hostId: 'host', requestId: 'browser_panel_' + Date.now() })
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ sessionId: result.sessionId || sessionId, credential: result.credential || result.launchCredential }))
        } catch (error) {
          res.writeHead(502, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: error.message }))
        }
        return
      }
      if (url.pathname === '/host.js') {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
        res.end(hostScript(serviceOrigin, VERSION))
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(hostPage(serviceOrigin, VERSION))
    })
    const hostPort = await freePort()
    await new Promise(resolve => hostServer.listen(hostPort, '127.0.0.1', resolve))

    const config = {
      publicOrigin: serviceOrigin,
      host: '127.0.0.1',
      port: servicePort,
      panelOrigins: ['http://127.0.0.1:' + hostPort],
      allowPanelSettings: true,
      ...(ragflowMode ? { ragflowOrigin: 'http://127.0.0.1:' + modelPort } : {}),
      ...(directKey ? { directKey } : {}),
      users: [{ id: 'user', tokenHash: hash(userToken), hosts: ['host'] }],
      hosts: [{ id: 'host', tokenHash: hash(hostToken), users: ['user'], tools: { lookup: 'write' } }]
    }
    service = await createService({ home, config })
    // The embedded Service must work even when the desktop knowledge DB is unwritable.
    service.plugins.get('knowledge').sessionContext = async () => { throw new Error('KNOWLEDGE_DB: attempt to write a readonly database') }
    service.plugins.options.settings.update({ baseURL: 'http://127.0.0.1:' + modelPort + '/v1', apiKey: 'test', model: 'test-model', maxIterations: 5 })

    connector = new HostConnector({ url: serviceOrigin, token: hostToken, home: hostHome, allowLoopbackHttp: true, getContext: async () => ({ page: '测试页面' }), tools: [{ name: 'lookup', permission: 'write', parameters: { type: 'object', properties: {} }, execute: async () => '测试工具结果' }] })
    await connector.start()
    if (workflowOnly) {
      await new Promise((resolve, reject) => {
        directStream = http.get(serviceOrigin + '/api/v1/direct/stream?clientId=' + directClientId, {
          headers: { authorization: 'Bearer ' + directKey }
        }, response => {
          response.resume()
          if (response.statusCode === 200) resolve()
          else reject(Error('Direct workflow fixture could not connect: ' + response.statusCode))
        })
        directStream.on('error', reject)
      })
      await postJson(serviceOrigin + '/api/v1/direct/context', directKey, { clientId: directClientId, sceneId: 'workflow-fixture' })
    }

    const binary = electronBinary()
    browser = new BrowserDriver()
    await browser.launch('http://127.0.0.1:' + hostPort + '/', { electronPath: binary, width: 1200, height: 900, hidden: process.platform === 'win32', noSandbox: process.env.SMOKE_NO_SANDBOX === '1' })
    try { await wait(() => browser.evaluate('typeof window.__mount === "function"'), 'host module loaded') }
    catch (error) { console.error('console:', browser.consoleErrors, 'network:', browser.networkErrors, 'url:', await browser.url()); throw error }
    await browser.evaluate('window.__mount()', { awaitPromise: true })
    await wait(() => browser.evaluate('window.__panel && window.__panel.connected && !window.__panel.running'), 'panel connected')
    assert.equal(await browser.evaluate('Boolean(window.__panel && window.__panel.isConnected)'), true)
    assert.equal(await browser.evaluate('window.__panel.shadowRoot.querySelector(".panel-empty").textContent.includes("还没有消息")'), true)
    assert.equal(await browser.evaluate('window.__panelState.attached >= 1'), true, 'Host Connector attach hook must run')
    assert.equal(await browser.evaluate('window.__panel.version'), VERSION, 'actual mounted element must use the discovered module version')
    if (process.argv.includes('--versions')) assert.equal(await browser.evaluate('window.__panel.localName'), 'agent-panel-v' + VERSION.split('.').join('-'), 'old custom element must not pin the new module')
    if (workflowOnly) { await workflowSmoke(browser, service, modelWorkflow); return }
    if (process.argv.includes('--scroll')) {
      await browser.evaluate(`(() => {
        const panel = window.__panel
        panel._stopTransport()
        panel.style.height = '640px'
        panel._renderLimit = 30
        const messages = Array.from({ length: 65 }, (_, index) => ({
          role: index % 2 ? 'assistant' : 'user',
          content: index % 2 ? ('### 长回复 ' + index + '\\n\\n' + '内容换行与异步排版。\\n\\n'.repeat(400)) : '用户消息 ' + index
        }))
        panel._paint({ messages, approvals: [], pending: null, cursor: 0 })
        panel._scrollToBottom()
        return true
      })()`)
      await wait(() => browser.evaluate('window.__panel._workerPending.size === 0'), 'long Markdown layout')
      assert(await browser.evaluate('window.__panel._nearBottom()'), 'async layout must keep the latest message visible')
      const position = await browser.evaluate(`(() => {
        const panel = window.__panel, area = panel._messages
        area.scrollTop = Math.round((area.scrollHeight - area.clientHeight) * .55)
        area.dispatchEvent(new Event('scroll'))
        const position = panel._captureScrollPosition()
        panel._renderLimit = 60
        panel._paint(panel._state)
        window.__scrollAnchor = position
        return position
      })()`)
      assert(position.key && !position.stick)
      await wait(() => browser.evaluate('window.__panel._workerPending.size === 0'), 'history prepended and rendered')
      const delta = await browser.evaluate(`(() => {
        const panel = window.__panel, old = window.__scrollAnchor
        const anchor = Array.from(panel._messages.querySelectorAll('[data-scroll-key]')).find(node => node.dataset.scrollKey === old.key)
        return anchor.getBoundingClientRect().top - panel._messages.getBoundingClientRect().top - old.delta
      })()`)
      assert(Math.abs(delta) < 2, 'prepending history must preserve the same visible message: ' + delta)
      await browser.evaluate(`(() => {
        const panel = window.__panel
        panel._messages.scrollTop = 0
        panel._messages.dispatchEvent(new Event('scroll'))
        const state = { ...panel._state, messages: [...panel._state.messages, { role: 'user', content: '继续' }] }
        panel._paint(state)
        panel._scrollToBottom()
        return true
      })()`)
      await wait(() => browser.evaluate('window.__panel._workerPending.size === 0'), 'short send after long history')
      assert(await browser.evaluate('window.__panel._nearBottom()'), 'short new messages must remain at the bottom')
      console.log('PASS Browser: long Markdown stays at bottom, history prepend preserves its visible anchor, short new messages do not jump upward')
      return
    }
    if (ragflowMode) {
      const draft = '请使用 RAGFlow 查一下如何办理访客卡。\n' + config.ragflowOrigin + '\n' + ragflowKey
      await browser.evaluate(`(() => {
        const root = window.__panel.shadowRoot
        const area = root.querySelector('textarea')
        area.value = ${JSON.stringify(draft)}
        area.dispatchEvent(new Event('input'))
        root.querySelector('.panel-send').click()
        return true
      })()`)
      await wait(() => browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-messages').textContent.includes(${JSON.stringify(ragflowQuote)}) && !window.__panel.running`), 'conversation retrieval completed', 120)
      assert(modelBodies[0].tools.some(item => item.function?.name === 'ragflow_retrieve'))
      assert(modelBodies.some(item => item.messages.some(message => message.role === 'tool' && String(message.content).includes(ragflowQuote))))
      assert(!JSON.stringify(modelBodies).includes(ragflowKey))
      assert.equal(await browser.evaluate(`(async () => JSON.stringify(await window.__panel._storage.read()).includes(${JSON.stringify(ragflowKey)}))()`, { awaitPromise: true }), false)
      console.log('PASS Browser: conversation adds retrieval tool, invokes it and keeps the credential out of model and history')
      return
    }
    if (process.argv.includes('--attachments')) {
      const { createWord } = require('../src/main/mcp/documents/ooxml')
      const { writeZip } = require('../src/main/mcp/documents/zip')
      const modelOnly = 'Word内容不显示在聊天'
      const word = writeZip(createWord({ paragraphs: [{ text: modelOnly }] })).toString('base64')
      await wait(() => browser.evaluate('window.__panel._wakeOpen'), 'chat notification stream')
      await browser.evaluate(`(() => {
        const root = window.__panel.shadowRoot
        const transfer = new DataTransfer()
        const bytes = Uint8Array.from(atob(${JSON.stringify(word)}), value => value.charCodeAt(0))
        transfer.items.add(new File([bytes], '说明.docx'))
        root.querySelector('.panel-messages').dispatchEvent(new DragEvent('drop', { bubbles: true, composed: true, cancelable: true, dataTransfer: transfer }))
        return true
      })()`)
      await wait(() => browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-text-attachment')?.textContent.includes('说明.docx')`), 'Word drop outside the composer')
      await browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-send').click(); true`)
      await wait(() => browser.evaluate(`window.__panel.running && Boolean(window.__panel.shadowRoot.querySelector('.panel-bubble.user .panel-file-card'))`), 'file card before completion')
      await wait(() => browser.evaluate(`Boolean(window.__panel.shadowRoot.querySelector('.panel-bubble.assistant.streaming'))`), 'live assistant reply')
      await browser.evaluate(`window.__panel._wakeStream.abort(); true`)
      await wait(() => browser.evaluate(`!window.__panel.running && Boolean(window.__panel.shadowRoot.querySelector('.panel-bubble.user button[title="下载原件"]'))`), 'polling reconnect settles the attachment turn')
      assert(modelBodies.some(body => JSON.stringify(body.messages).includes(modelOnly)))
      assert.equal(await browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-messages').textContent.includes(${JSON.stringify(modelOnly)})`), false)
      await browser.evaluate(`(() => {
        const original = window.fetch
        window.fetch = function(url, options) {
          if (String(url).endsWith('/messages') && options?.method === 'POST') window.__nextBody = JSON.parse(options.body)
          return original.apply(this, arguments)
        }
        const root = window.__panel.shadowRoot
        const input = root.querySelector('textarea')
        input.value = '继续'
        input.dispatchEvent(new Event('input'))
        root.querySelector('.panel-send').click()
        return true
      })()`)
      await wait(() => browser.evaluate('Boolean(window.__nextBody)'), 'second message received')
      assert.equal(await browser.evaluate('Boolean(window.__nextBody.historyRef) && !window.__nextBody.history'), true)
      await wait(() => browser.evaluate(`!window.__panel.running && window.__panel.shadowRoot.querySelectorAll('.panel-bubble.user').length === 2`), 'checkpoint turn settled')
      console.log('PASS Browser: whole-panel Word drop, private parsing, stream fallback and history checkpoint')
      return
    }

    // 顶部两行已移除；左上角“历史会话/新建会话”图标按钮交给宿主处理。
    assert.equal(await browser.evaluate(`window.__panel.shadowRoot.querySelectorAll('.panel-header, .panel-notice').length === 0`), true, 'header and notice rows must be removed')
    assert.equal(await browser.evaluate(`Boolean(window.__panel.shadowRoot.querySelector('.panel-history svg') && window.__panel.shadowRoot.querySelector('.panel-new svg'))`), true, 'history and new-session icon buttons must exist')
    await browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-history').click(); true`)
    await browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-new').click(); true`)
    assert.equal(await browser.evaluate(`window.__panelState.history === 1 && window.__panelState.newSession === 1`), true, 'host action callbacks must run')
    assert.equal(await browser.evaluate(`window.__panelState.events.indexOf('history') !== -1 && window.__panelState.events.indexOf('new-session') !== -1`), true, 'action events must be emitted')

    // 模型设置：下拉显示服务端当前模型，设置弹窗可打开并取消。
    await wait(() => browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-model-label').textContent === '默认模型'`), 'model label')
    await browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-model-trigger').click(); true`)
    await wait(() => browser.evaluate(`!window.__panel.shadowRoot.querySelector('.panel-model-menu').hidden`), 'model menu')
    await browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-model-manage').click(); true`)
    await wait(() => browser.evaluate(`!window.__panel.shadowRoot.querySelector('.panel-overlay').hidden`), 'model dialog')
    assert.equal(await browser.evaluate(`window.__panel.shadowRoot.querySelectorAll('.panel-model-card').length >= 1`), true)
    assert.equal(await browser.evaluate(`!window.__panel.shadowRoot.querySelector('.panel-overlay').querySelector('input[type=password]').value.includes('secret')`), true)
    await browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-dialog-cancel').click(); true`)
    await wait(() => browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-overlay').hidden`), 'model dialog closed')
    assert.equal(await browser.evaluate('document.activeElement === window.__panel'), true, '关闭设置后焦点应回到组件')

    // Real 401 responses must refresh the ticket and send the new bearer on both request paths.
    assert.equal(await browser.evaluate(`(async () => {
      const panel = window.__panel
      panel._token = 'invalid-token'
      const snapshot = await panel._request('')
      panel._token = 'invalid-token'
      const settings = await panel._requestRoot('/api/v1/settings/models')
      return snapshot.sessionId === panel.sessionId && Array.isArray(settings.models)
    })()`, { awaitPromise: true }), true, '401 retry must include refreshed authorization')

    // Trigger one fallback poll without waiting for the idle live-stream interval.
    await wait(() => browser.evaluate('!window.__panel._pollActive'), 'panel idle before poll failure')
    assert.equal(await browser.evaluate(`(async () => {
      const panel = window.__panel
      const realFetch = window.fetch
      let failed = false
      window.fetch = function(url, options) {
        if (!failed && String(url).includes('/events?')) { failed = true; return Promise.reject(new TypeError('Failed to fetch')) }
        return realFetch.apply(this, arguments)
      }
      try {
        await panel._poll()
        const error = panel.shadowRoot.querySelector('.panel-error')
        return failed && !error.hidden && error.textContent.includes('无法连接 Agent Service')
      } finally { window.fetch = realFetch }
    })()`, { awaitPromise: true }), true, 'poll failure explained')
    await wait(() => browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-error').hidden && !window.__panel.shadowRoot.querySelector('textarea').disabled`), 'poll retry recovered')

    // 发送消息、观察流式回复与审批。
    await browser.evaluate(`(() => {
      const root = window.__panel.shadowRoot
      const area = root.querySelector('textarea')
      area.value = '请调用测试工具'
      area.dispatchEvent(new Event('input'))
      root.querySelector('.panel-send').click()
      return true
    })()`)
    const approval = await wait(() => browser.evaluate(`(() => {
      const root = window.__panel && window.__panel.shadowRoot
      const button = root && Array.from(root.querySelectorAll('.panel-approval .panel-primary'))[0]
      return button ? true : false
    })()`), 'approval card')
    assert(approval)
    await wait(() => browser.evaluate(`(() => {
      const root = window.__panel.shadowRoot
      const button = root.querySelector('.panel-send')
      return root.querySelectorAll('.panel-toolbar > button.panel-send').length === 1 &&
        button.getAttribute('aria-label') === '停止执行' && !button.disabled &&
        !root.querySelector('.panel-stop-icon').hasAttribute('hidden') && root.querySelector('.panel-send-icon').hasAttribute('hidden') &&
        root.querySelector('.panel-state').textContent === '等待确认' &&
        getComputedStyle(root.querySelector('.panel-state')).width !== '1px'
    })()`), 'approval state must be visible and the composer action must switch to stop')
    const overflowSession = await browser.evaluate('window.__panel.sessionId')
    // The --gap scenario deliberately loses deltas; the default scenario still requires streaming.
    if (process.argv.includes('--gap')) {
    await browser.evaluate('(() => { window.__panel._stopTransport(); window.__panel._abort = new AbortController(); return true })()')
      const requestsBeforeGap = modelBodies.length
      for (let i = 0; i < overflowEvents; i++) service.repo.event(overflowSession, { type: 'status', text: 'overflow ' + i })
      await browser.evaluate('window.__panel._poll()', { awaitPromise: true })
      assert.equal(await browser.evaluate(`(async () => {
        const p = window.__panel, state = await p._storage.read()
        return !p.blocked && p.running && Boolean(state.pending) && Boolean(p._timer) &&
          !p.shadowRoot.querySelector('.panel-send').disabled &&
          Boolean(p.shadowRoot.querySelector('.panel-approval .panel-primary'))
      })()`, { awaitPromise: true }), true, 'preserve pending, polling, approval and Stop during catch-up')
      assert.equal(modelBodies.length, requestsBeforeGap, 'gap must not resend the request')
    }
    await browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-approval .panel-primary').click(); true`)
    let streamed = false
    for (let index = 0; !process.argv.includes('--gap') && index < 80; index++) {
      if (await browser.evaluate(`Boolean(window.__panel.shadowRoot.querySelector('.panel-bubble.assistant.streaming'))`)) { streamed = true; break }
      await sleep(100)
    }
    await wait(() => browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-messages').textContent.includes('测试 Host 已返回结果。')`), 'assistant reply')
    if (!process.argv.includes('--gap')) assert(streamed, 'streaming assistant bubble must appear before completion')
    assert.equal(await browser.evaluate(`window.__panel.shadowRoot.querySelectorAll('.panel-tool, .panel-activity, .panel-tool-history').length === 0`), true, 'tool calls and tool results must not render in the panel')
    assert.equal(await browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-messages').textContent.includes('测试工具结果')`), false, 'tool output must stay out of the chat stream')
    assert.equal(await browser.evaluate(`window.__panel.shadowRoot.querySelectorAll('.panel-bubble.user').length === 1`), true)

    await wait(() => browser.evaluate(`(async () => { const p = window.__panel; return !p.running && !p.blocked && !(await p._storage.read()).pending && !p._input.disabled })()`, { awaitPromise: true }), 'active overflow full result committed')
    await browser.evaluate('(() => { window.__panel._stopTransport(); window.__panel._abort = new AbortController(); return true })()')
    const callsAfterResult = modelBodies.length
    const cursorBeforeGap = await browser.evaluate('(async () => (await window.__panel._storage.read()).cursor)()', { awaitPromise: true })
    for (let i = 0; i < overflowEvents; i++) service.repo.event(overflowSession, { type: 'status', text: 'idle overflow ' + i })
    await browser.evaluate('window.__panel._poll()', { awaitPromise: true })
    assert.equal(await browser.evaluate(`(async () => {
      const p = window.__panel, s = await p._storage.read()
      return !p.blocked && !p._input.disabled && !s.pending && s.cursor > __CURSOR__ &&
        s.events.some(e => e.recovery) && p.shadowRoot.querySelectorAll('.panel-bubble.user').length === 1
    })()`.replace('__CURSOR__', String(cursorBeforeGap)), { awaitPromise: true }), true, 'idle gap restores history without duplication')
    assert.equal(modelBodies.length, callsAfterResult, 'idle recovery must not execute a new request')
    const adapterResult = await browser.evaluate(`(async () => {
      const { createHostStorage } = await import('__ORIGIN__/panel/__VERSION__/host-storage.js')
      await import('__ORIGIN__/renderer/service-session-db.js')
      for (const [name, storage] of [['host', createHostStorage({ databaseName:'panel-recovery-contract' })], ['standalone', window.agentSessionDB]]) {
        const identity = { userId:'fixture', hostId:'fixture', sessionId:'recover-' + name, epoch:'fixture-epoch' }
        const a = await storage.open(identity), b = await storage.open(identity)
        await a.reserve('pending', 'pending-id', 0)
        const entry = { sequence:10, cursor:30, event:{ type:'finished', requestId:'wrong', messages:[{role:'assistant',content:'complete'}], memory:null } }
        let refused = false; try { await a.recover(0, identity.epoch, entry) } catch (_) { refused = true }
        if (!refused || !(await a.read()).pending) throw Error(name + ' cleared unmatched pending')
        entry.event.requestId = 'pending-id'
        const result = await a.recover(0, identity.epoch, entry)
        if (result.cursor !== 30 || result.pending || result.messages[0].content !== 'complete') throw Error(name + ' checkpoint mismatch')
        refused = false; try { await b.recover(0, identity.epoch, entry) } catch (_) { refused = true }
        if (!refused) throw Error(name + ' accepted stale multi-tab recovery')
        await a.reserve('next', 'next-id', 30)
        await a.apply(30, identity.epoch, [{ sequence:31, event:{ ...entry.event, requestId:'next-id' } }])
        if ((await a.read()).cursor !== 31) throw Error(name + ' cannot resume contiguous events')
      }
      return true
    })()`.replaceAll('__ORIGIN__', serviceOrigin).replaceAll('__VERSION__', VERSION), { awaitPromise: true })
    assert(adapterResult)
    // Image capture is separate from the transport/storage regression on locked Windows desktops.
    if (process.argv.includes('--screenshot')) {
      fs.mkdirSync(path.join(ROOT, 'release/validation'), { recursive: true })
      fs.writeFileSync(path.join(ROOT, 'release/validation/panel-gap-recovered.png'), Buffer.from(await browser.screenshot(), 'base64'))
    }
    console.log('PASS Chromium 108 + IndexedDB: active/idle ' + overflowEvents + '-event overflow, pending/approval/Stop, no replay, both adapters and multi-tab fencing')
    if (process.argv.includes('--gap')) return

    // 空闲轮询不得重绘消息区：用户上翻阅读时不能被拉回底部。
    const probe = await browser.evaluate(`(() => {
      const host = window.__panel
      host.style.height = '640px'
      const area = host.shadowRoot.querySelector('.panel-messages')
      for (let index = 0; index < 30; index++) {
        const line = document.createElement('p')
        line.className = 'scroll-probe'
        line.style.height = '48px'
        line.textContent = '阅读位置探针 ' + index
        area.appendChild(line)
      }
      area.scrollTop = Math.round((area.scrollHeight - area.clientHeight) / 3)
      area.dispatchEvent(new Event('scroll'))
      return { scrollable: area.scrollHeight > area.clientHeight, following: host._followBottom, top: area.scrollTop, width: area.clientWidth, gutter: area.offsetWidth - area.clientWidth, selection: getComputedStyle(area).userSelect }
    })()`)
    assert(probe.scrollable && probe.top > 0 && !probe.following, 'probe must represent a scrolled reading position')
    await wait(() => browser.evaluate('!window.__panel._pollActive'), 'panel idle before reading-position poll')
    await browser.evaluate('window.__panel._poll()', { awaitPromise: true })
    const afterPoll = await browser.evaluate(`(() => {
      const area = window.__panel.shadowRoot.querySelector('.panel-messages')
      return { probes: area.querySelectorAll('.scroll-probe').length, top: area.scrollTop, width: area.clientWidth, gutter: area.offsetWidth - area.clientWidth }
    })()`)
    assert.equal(afterPoll.probes, 30, 'idle polling must not repaint the message list')
    assert.equal(afterPoll.top, probe.top, 'idle polling must not move the reading position')
    assert.equal(afterPoll.width, probe.width, 'native scrollbar gutter must remain stable while polling')
    assert(afterPoll.gutter > 0, 'native scrollbar must expose a hit-testable gutter')
    assert.equal(probe.selection, 'text', 'chat text must remain selectable inside nonselectable hosts')

    // 自定义主题：颜色令牌生效，切回内置主题时清除，切换前不得残留。
    const customTheme = await browser.evaluate(`(() => {
      const panel = window.__panel
      panel.setTheme({ mode: 'dark', variables: { '--ap-bg': '#061a2b', 'not-a-token': 'red' } })
      const area = panel.shadowRoot.querySelector('.panel')
      return {
        background: getComputedStyle(area).backgroundColor,
        ghost: area.style.getPropertyValue('not-a-token'),
        mode: area.dataset.theme
      }
    })()`)
    assert.equal(customTheme.background, 'rgb(6, 26, 43)', 'custom theme variables must apply')
    assert.equal(customTheme.ghost, '', 'only --ap-* tokens may be applied')
    assert.equal(customTheme.mode, 'dark')
    const clearedTheme = await browser.evaluate(`(() => {
      window.__panel.setTheme('light')
      const area = window.__panel.shadowRoot.querySelector('.panel')
      return { custom: area.style.getPropertyValue('--ap-bg'), background: getComputedStyle(area).backgroundColor, mode: area.dataset.theme }
    })()`)
    assert.equal(clearedTheme.custom, '', 'switching themes must clear previous custom variables')
    assert.equal(clearedTheme.background, 'rgb(250, 250, 250)', 'built-in light theme must take over')
    assert.equal(clearedTheme.mode, 'light')
    await browser.evaluate('window.__unmount(); true')
    await sleep(200)
    assert.equal(await browser.evaluate('!window.__panel.isConnected'), true)
    assert.equal(await browser.evaluate('window.__panelState.detached >= 1'), true, 'Host Connector detach hook must run')
    await browser.evaluate('window.__mount()', { awaitPromise: true })
    await wait(() => browser.evaluate('window.__panel && window.__panel.connected && !window.__panel.running'), 'panel remounted')
    await wait(() => browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-messages').textContent.includes('测试 Host 已返回结果。')`), 'history after remount')
    assert.equal(await browser.evaluate(`window.__panel.shadowRoot.querySelectorAll('.panel-bubble.user').length === 1`), true, 'remount must not duplicate messages')

    // 页面刷新：仍从宿主 Origin 的 IndexedDB 恢复。
    await browser.evaluate('location.reload(); true')
    await wait(() => browser.evaluate('typeof window.__mount === "function"'), 'page reloaded')
    await browser.evaluate('window.__mount()', { awaitPromise: true })
    await wait(() => browser.evaluate('window.__panel && window.__panel.connected'), 'panel after reload')
    await wait(() => browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-messages').textContent.includes('测试 Host 已返回结果。')`), 'history after reload')
    assert.equal(await browser.evaluate(`window.__panel.shadowRoot.querySelectorAll('.panel-bubble.user').length === 1`), true, 'reload must not duplicate messages')

    // Service 重启：旧面板令牌失效，宿主重新注入票据，历史保留并继续对话。
    const oldEpoch = await browser.evaluate('window.__panel.shadowRoot ? window.__panelState.sessionId : ""')
    await service.close()
    config.port = servicePort
    service = await createService({ home, config })
    service.plugins.options.settings.update({ baseURL: 'http://127.0.0.1:' + modelPort + '/v1', apiKey: 'test', model: 'test-model', maxIterations: 5 })
    await wait(() => service.plugins.requireService('hostConnector').online('host'), 'Host reconnect', 400)
    await wait(() => browser.evaluate('window.__panel && window.__panel.connected && !window.__panel.blocked'), 'panel after service restart', 400)
    await wait(() => browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-messages').textContent.includes('测试 Host 已返回结果。')`), 'history after service restart')
    await wait(() => browser.evaluate(`!window.__panel.running && !window.__panel.shadowRoot.querySelector('textarea').disabled`), 'panel ready after service restart', 400)
    await browser.evaluate(`(() => {
      const root = window.__panel.shadowRoot
      const area = root.querySelector('textarea')
      area.value = '重启后继续'
      area.dispatchEvent(new Event('input'))
      return !root.querySelector('.panel-send').disabled
    })()`)
    await browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-send').click(); true`)
    await wait(() => browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-messages').textContent.includes('重启后继续')`), 'message after restart')
    await wait(() => browser.evaluate(`!window.__panel.running && window.__panel.shadowRoot.querySelector('.panel-messages').textContent.split('测试 Host 已返回结果。').length >= 3`), 'reply after restart', 400)
    assert(oldEpoch, 'session id must be available')

    // 重启换代后把本地预留还原成草稿，不得自动发送。
    const modelRequestsBeforeRestart = modelBodies.length
    await browser.evaluate(`(async () => {
      const panel = window.__panel
      const state = await panel._storage.read()
      await panel._storage.reserve('未确认测试消息', 'pending-test-1', state.cursor)
      window.__unmount()
    })()`, { awaitPromise: true })
    await service.close()
    config.port = servicePort
    service = await createService({ home, config })
    service.plugins.options.settings.update({ baseURL: 'http://127.0.0.1:' + modelPort + '/v1', apiKey: 'test', model: 'test-model', maxIterations: 5 })
    await wait(() => service.plugins.requireService('hostConnector').online('host'), 'Host reconnect after pending restart', 400)
    await browser.evaluate('window.__mount()', { awaitPromise: true })
    await wait(() => browser.evaluate(`!window.__panel.blocked && window.__panel.shadowRoot.querySelector('textarea').value === '未确认测试消息'`), 'restart draft recovery')
    assert.equal(await browser.evaluate(`(async () => Boolean((await window.__panel._storage.read()).pending))()` , { awaitPromise: true }), false)
    assert.equal(modelBodies.length, modelRequestsBeforeRestart)

    // Inject an actual Host context failure through the real panel transport and IndexedDB adapter.
    connector.options.getContext = async () => { throw new Error('TEST_CONTEXT_FAILURE') }
    await browser.evaluate(`(() => {
      const root = window.__panel.shadowRoot
      const area = root.querySelector('textarea')
      area.value = '失败事件回归测试'
      area.dispatchEvent(new Event('input'))
      root.querySelector('.panel-send').click()
    })()`)
    await wait(() => browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-messages').textContent.includes('执行失败：') && !window.__panel.running`), 'failed turn applied', 400)
    assert.equal(await browser.evaluate(`(async () => {
      const state = await window.__panel._storage.read()
      return !state.pending && !window.__panel.blocked && window.__panel.shadowRoot.querySelector('.panel-error').hidden
    })()`, { awaitPromise: true }), true, 'failed event must settle pending without a storage-format error')
    connector.options.getContext = async () => ({ page: '测试页面' })

    // Stop is the same composer action, not a second visible control.
    await browser.evaluate(`(() => {
      const root = window.__panel.shadowRoot
      root.querySelector('textarea').value = '停止测试'
      root.querySelector('textarea').dispatchEvent(new Event('input'))
      root.querySelector('.panel-send').click()
    })()`)
    await wait(() => browser.evaluate(`window.__panel.running && Boolean(window.__panel.shadowRoot.querySelector('.panel-approval .panel-primary'))`), 'stop test running')
    await browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-send').click(); true`)
    await wait(() => browser.evaluate(`!window.__panel.running && window.__panel.shadowRoot.querySelector('.panel-send').getAttribute('aria-label') === '发送'`), 'stop returns to send', 400)

    // The server-advertised byte limit is checked before reserving a message.
    assert.equal(await browser.evaluate(`(async () => {
      const panel = window.__panel
      const sizeLimit = panel._messageBodyLimit
      panel._messageBodyLimit = 131072
      const before = await panel._storage.read()
      panel._input.value = '中'.repeat(50000)
      panel._input.dispatchEvent(new Event('input'))
      await panel._submit()
      const after = await panel._storage.read()
      const ok = !before.pending && !after.pending && before.cursor === after.cursor && panel._errorText.textContent.includes('131072')
      panel._messageBodyLimit = sizeLimit
      panel._input.value = ''
      panel._clearNotice()
      panel._setError('')
      return ok
    })()`, { awaitPromise: true }), true, 'oversize UTF-8 body must fail before reserve without deleting history')

    // A lost write response must never cause an automatic replay, even after polling recovers.
    await browser.evaluate(`(() => {
      window.__writeAttempts = 0
      window.__realFetch = window.fetch
      window.fetch = function(url, options) {
        if (String(url).endsWith('/messages') && options && options.method === 'POST') {
          window.__writeAttempts++
          return Promise.reject(new TypeError('Failed to fetch'))
        }
        return window.__realFetch.apply(this, arguments)
      }
      const root = window.__panel.shadowRoot
      root.querySelector('textarea').value = '不确定写入'
      root.querySelector('textarea').dispatchEvent(new Event('input'))
      root.querySelector('.panel-send').click()
    })()`)
    await wait(() => browser.evaluate(`window.__panel.blocked && window.__panel.shadowRoot.querySelector('.panel-error').textContent.includes('不会自动重发')`), 'uncertain write warning')
    await sleep(2500)
    assert.equal(await browser.evaluate(`window.__writeAttempts`), 1, 'uncertain writes must not be replayed by polling')
    assert.equal(await browser.evaluate(`window.__panel.blocked && !window.__panel.shadowRoot.querySelector('.panel-resync').hidden`), true)
    await browser.evaluate(`window.fetch = window.__realFetch; window.__panel.shadowRoot.querySelector('.panel-resync').click(); true`)
    await wait(() => browser.evaluate(`!window.__panel.blocked && !window.__panel.shadowRoot.querySelector('textarea').disabled`), 'manual uncertain write recovery')

    // 图片附件：选图、缩略图、发送、用户气泡与发送后清理。
    await browser.evaluate(`(() => {
      const root = window.__panel.shadowRoot
      const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), ch => ch.charCodeAt(0))
      const transfer = new DataTransfer()
      transfer.items.add(new File([bytes], 'tiny.png', { type: 'image/png' }))
      const input = root.querySelector('.panel-file')
      input.files = transfer.files
      input.dispatchEvent(new Event('change'))
      root.querySelector('textarea').value = '带图片的消息'
      root.querySelector('textarea').dispatchEvent(new Event('input'))
      return true
    })()`)
    await wait(() => browser.evaluate(`window.__panel.shadowRoot.querySelectorAll('.panel-attachment').length === 1`), 'image thumbnail')
    await browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-send').click(); true`)
    await wait(() => browser.evaluate(`window.__panel.shadowRoot.querySelectorAll('.panel-bubble.user .panel-bubble-images img').length >= 1`), 'user image bubble')
    await wait(() => browser.evaluate(`!window.__panel.running && window.__panel.shadowRoot.querySelectorAll('.panel-attachment').length === 0`), 'image cleared after send')
    console.log('PASS 图片附件：选图、缩略图、发送与用户气泡渲染（测试 Host）')

    await browser.evaluate(`(() => {
      const root = window.__panel.shadowRoot
      const transfer = new DataTransfer()
      transfer.items.add(new File(['第一份内容'], 'notes.txt', { type: 'text/plain' }))
      transfer.items.add(new File(['second,data'], 'table.csv', { type: 'text/csv' }))
      transfer.items.add(new File(['remove me'], 'draft.md', { type: 'text/markdown' }))
      const input = root.querySelector('.panel-file')
      input.files = transfer.files
      input.dispatchEvent(new Event('change'))
      return true
    })()`)
    await wait(() => browser.evaluate(`window.__panel.shadowRoot.querySelectorAll('.panel-text-attachment').length === 3`), 'multiple text files')
    await browser.evaluate(`(() => {
      const root = window.__panel.shadowRoot
      root.querySelector('[aria-label="移除 draft.md"]').click()
      window.__fileRequest = null
      window.fetch = function(url, options) {
        if (String(url).endsWith('/messages') && options && options.method === 'POST')
          window.__fileRequest = JSON.parse(options.body)
        return window.__realFetch.apply(this, arguments)
      }
      root.querySelector('.panel-send').click()
      return true
    })()`)
    await wait(() => browser.evaluate('Boolean(window.__fileRequest)'), 'file message submitted')
    const fileText = await browser.evaluate('window.__fileRequest.text')
    assert.ok(fileText.includes('notes.txt') && !fileText.includes('第一份内容'))
    assert.ok(fileText.includes('table.csv') && !fileText.includes('second,data'))
    assert.ok(!fileText.includes('draft.md'))
    await wait(() => browser.evaluate(`!window.__panel.running && !window.__panel.shadowRoot.querySelectorAll('.panel-text-attachment').length`), 'files cleared after send')
    assert.equal(await browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-bubble.user .panel-file-card-name')?.textContent`), 'notes.txt')
    await browser.evaluate('window.fetch = window.__realFetch; true')
    console.log('PASS 多文件附件：同批选择、单项移除与实际消息发送')

    // 销毁。
    await browser.evaluate('window.__destroy(); true')
    assert.equal(await browser.evaluate('!window.__panel.isConnected'), true)
    console.log('PASS 跨源加载、挂载、流式、审批、卸载/重载、刷新、Service 重启与销毁（测试 Host）')

    // 宿主不接管历史/新建时，组件内置历史列表必须可点击：搜索、重命名、删除、新建。
    await browser.evaluate('window.__options.onHistory = null; window.__options.onNewSession = null; true')
    await browser.evaluate('window.__mount()', { awaitPromise: true })
    await wait(() => browser.evaluate('window.__panel && window.__panel.connected && !window.__panel.running'), 'builtin remount')
    const beforeBuiltin = await browser.evaluate('window.__panel.sessionId')
    await browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-history').click(); true`)
    await wait(() => browser.evaluate(`!window.__panel.shadowRoot.querySelector('.panel-history-popover').hidden && window.__panel.shadowRoot.querySelectorAll('.panel-history-row').length > 0`), 'builtin history rows')
    await browser.evaluate(`(() => {
      const input = window.__panel.shadowRoot.querySelector('.panel-history-input')
      input.value = '不存在的关键词'
      input.dispatchEvent(new Event('input'))
      return true
    })()`)
    assert.equal(await browser.evaluate(`window.__panel.shadowRoot.querySelectorAll('.panel-history-row').length`), 0, 'history search must filter rows')
    assert.equal(await browser.evaluate(`!window.__panel.shadowRoot.querySelector('.panel-history-status').hidden`), true, 'empty search must explain why nothing matches')
    await browser.evaluate(`(() => {
      const input = window.__panel.shadowRoot.querySelector('.panel-history-input')
      input.value = ''
      input.dispatchEvent(new Event('input'))
      return true
    })()`)
    await wait(() => browser.evaluate(`window.__panel.shadowRoot.querySelectorAll('.panel-history-row').length > 0`), 'history rows restored')
    await browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-history-row .panel-history-action').click(); true`)
    await wait(() => browser.evaluate(`Boolean(window.__panel.shadowRoot.querySelector('.panel-history-rename-input'))`), 'rename input')
    await browser.evaluate(`(() => {
      const input = window.__panel.shadowRoot.querySelector('.panel-history-rename-input')
      input.value = '改名会话'
      input.dispatchEvent(new Event('input'))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      return true
    })()`)
    await wait(() => browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-history-name') && window.__panel.shadowRoot.querySelector('.panel-history-name').textContent === '改名会话'`), 'renamed row')
    assert.equal(await browser.evaluate(`window.__panel.shadowRoot.querySelectorAll('.panel-history-row.is-current').length`), 1, 'current session must be marked')
    // 删除当前会话：存储条目移除并自动新建一个空会话。
    await browser.evaluate(`(() => {
      const row = window.__panel.shadowRoot.querySelector('.panel-history-row.is-current')
      row.querySelectorAll('.panel-history-action')[1].click()
      return true
    })()`)
    await wait(() => browser.evaluate(`Boolean(window.__panel.shadowRoot.querySelector('.panel-history-confirm-text'))`), 'delete confirm')
    await browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-history-actions.is-confirm .is-danger').click(); true`)
    await wait(() => browser.evaluate(`window.__panel.sessionId && window.__panel.sessionId !== ${JSON.stringify(beforeBuiltin)} && window.__panel.connected && !window.__panel.running`), 'new session after delete')
    assert.equal(await browser.evaluate(`window.__panel.shadowRoot.querySelectorAll('.panel-bubble').length`), 0, 'new session must start empty')
    await browser.evaluate(`window.__panel.shadowRoot.querySelector('.panel-history').click(); true`)
    await wait(() => browser.evaluate(`window.__panel.shadowRoot.querySelectorAll('.panel-history-row').length > 0`), 'history rows after delete')
    assert.equal(await browser.evaluate(`Array.from(window.__panel.shadowRoot.querySelectorAll('.panel-history-name')).some(name => name.textContent === '改名会话')`), false, 'deleted session must leave the list')
    assert.equal(await browser.evaluate(`window.__panelState.events.indexOf('session-change') !== -1 && window.__panelState.events.indexOf('session-delete') !== -1`), true, 'session events must be emitted')
    await browser.evaluate('window.__destroy(); true')
    console.log('PASS 内置历史会话（搜索、重命名、删除、新建）')

    // 独立远程会话页也必须由同一组件渲染（cookie 授权模式）。
    const standalone = await postJson(serviceOrigin + '/api/v1/sessions', userToken, { hostId: 'host', requestId: 'standalone_panel_' + Date.now() })
    standaloneBrowser = new BrowserDriver()
    await standaloneBrowser.launch(standalone.sessionUrl + '#launch=' + standalone.launchCredential, { electronPath: binary, width: 1000, height: 800, noSandbox: process.env.SMOKE_NO_SANDBOX === '1' })
    try { await wait(() => standaloneBrowser.evaluate('window.agentPanel && window.agentPanel.connected'), 'standalone page panel', 400) }
    catch (error) {
      console.error('standalone:', await standaloneBrowser.evaluate('({error: document.getElementById("pageError") && document.getElementById("pageError").textContent, hidden: document.getElementById("pageError") && document.getElementById("pageError").hidden, panel: Boolean(window.agentPanel), text: window.agentPanel?.shadowRoot.querySelector(".panel-state")?.textContent})'), standaloneBrowser.consoleErrors, standaloneBrowser.networkErrors)
      throw error
    }
    assert.equal(await standaloneBrowser.evaluate('location.hash === ""'), true, '页面必须清除 URL 中的票据')
    assert.equal(await standaloneBrowser.evaluate('document.getElementById("pageError").hidden'), true)
    assert.equal(await standaloneBrowser.evaluate('window.agentPanel.isConnected && window.agentPanel.version === ' + JSON.stringify(VERSION)), true)
    await wait(() => standaloneBrowser.evaluate(`window.agentPanel.shadowRoot.querySelector('.panel-model-label').textContent === '默认模型'`), 'standalone model label')
    console.log('PASS 独立远程会话页复用 AgentPanel（cookie 授权模式）')

    // HTTPS：自签名证书仅用于本机验证真实 TLS 路径，不是生产证书。
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-panel-tls-'))
    const keyFile = path.join(certDir, 'key.pem'), certFile = path.join(certDir, 'cert.pem')
    const openssl = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { encoding: 'utf8' })
    if (openssl.status !== 0) throw Error('无法生成测试证书：' + openssl.stderr)
    secureHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-panel-tls-home-'))
    const securePort = await freePort(), secureHostPort = await freePort()
    const secureConfig = {
      publicOrigin: 'https://127.0.0.1:' + securePort,
      host: '127.0.0.1',
      port: securePort,
      panelOrigins: ['https://127.0.0.1:' + secureHostPort],
      tls: { key: keyFile, cert: certFile },
      users: [{ id: 'user', tokenHash: hash(userToken), hosts: ['tls-host'] }],
      hosts: [{ id: 'tls-host', tokenHash: hash(hostToken), users: ['user'], tools: {} }]
    }
    service2 = await createService({ home: secureHome, config: secureConfig })
    tlsHostServer = https.createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, (req, res) => {
      if (req.url === '/app.js') {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
        res.end(`import AgentPanel from 'https://127.0.0.1:${securePort}/panel/${VERSION}/agent-panel.js'; window.__loaded = AgentPanel.version`)
        return
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self' https://127.0.0.1:${securePort}"></head><body><script type="module" src="/app.js"></script></body></html>`)
    })
    await new Promise(resolve => tlsHostServer.listen(secureHostPort, '127.0.0.1', resolve))
    secureBrowser = new BrowserDriver()
    await secureBrowser.launch('https://127.0.0.1:' + secureHostPort + '/', { electronPath: binary, ignoreCertificateErrors: true, noSandbox: process.env.SMOKE_NO_SANDBOX === '1' })
    await wait(() => secureBrowser.evaluate('window.__loaded === ' + JSON.stringify(VERSION)), 'HTTPS panel module')
    const secureManifest = await new Promise((resolve, reject) => {
      https.get({ hostname: '127.0.0.1', port: securePort, path: '/panel/' + VERSION + '/manifest.json', rejectUnauthorized: false }, response => { let text = ''; response.on('data', chunk => { text += chunk }); response.on('end', () => resolve({ status: response.statusCode, text })) }).on('error', reject)
    })
    assert.equal(secureManifest.status, 200)
    assert.equal(JSON.parse(secureManifest.text).version, VERSION)
    console.log('PASS HTTPS 固定版本入口（自签名本机证书）')
  } finally {
    if (directStream) directStream.destroy()
    for (const item of [browser, standaloneBrowser, secureBrowser]) { try { if (item) await item.close() } catch (_) {} }
    try { if (connector) await connector.close() } catch (_) {}
    try { if (service) await service.close() } catch (_) {}
    try { if (service2) await service2.close() } catch (_) {}
    for (const server of [hostServer, tlsHostServer]) { try { if (server) await close(server) } catch (_) {} }
    await close(model)
    for (const dir of [home, hostHome, secureHome]) { try { if (dir) fs.rmSync(dir, { recursive: true, force: true }) } catch (_) {} }
  }
}

function postJson(url, token, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body)
    const request = http.request(url, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, response => {
      let text = ''
      response.on('data', chunk => { text += chunk })
      response.on('end', () => {
        if (response.statusCode >= 400) reject(Error('HTTP ' + response.statusCode + ' ' + text))
        else resolve(JSON.parse(text))
      })
    })
    request.on('error', reject)
    request.end(payload)
  })
}

async function panelLogicSmoke() {
  const calls = []
  const registry = new Map()
  const makeElement = tag => ({
    tagName: String(tag).toUpperCase(), className: '', textContent: '', hidden: false, src: '', alt: '', title: '', children: [], attrs: {}, style: {}, dataset: {}, scrollTop: 0,
    get childNodes() { return this.children },
    append(...nodes) { this.children.push(...nodes) },
    appendChild(node) { this.children.push(node) },
    prepend(...nodes) { this.children.unshift(...nodes) },
    insertBefore(node, reference) {
      const index = reference ? this.children.indexOf(reference) : -1
      if (index < 0) this.children.push(node)
      else this.children.splice(index, 0, node)
      return node
    },
    replaceChildren(...nodes) { this.children = nodes },
    querySelectorAll() { return [] },
    remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this); this.parentNode = null },
    addEventListener() {},
    setAttribute(name, value) { this.attrs[name] = value },
    removeAttribute(name) { delete this.attrs[name] },
    classList: { add() {}, remove() {}, toggle() {} }
  })
  class FakeFileReader {
    readAsDataURL(file) {
      this.result = file && file.dataUrl
      if (typeof this.onload === 'function') this.onload()
    }
  }
  const context = {
    VERSION, HTMLElement: class {}, customElements: { get: name => registry.get(name), define: (name, constructor) => registry.set(name, constructor) }, TextEncoder, URL, AbortController, setTimeout, clearTimeout, setInterval, clearInterval,
    document: { createElement: makeElement, createElementNS: (_namespace, tag) => makeElement(tag) }, FileReader: FakeFileReader,
    fetch: async (url, options) => {
      calls.push(options.headers.authorization)
      return calls.length === 1 ? { status: 401, ok: false } : { status: 200, ok: true, json: async () => ({ ok: true }) }
    }
  }
  vm.createContext(context)
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/panel/agent-panel.js'), 'utf8') + '\nglobalThis.Panel = AgentPanelElement\nglobalThis.__helpers = { imageBytes, validImage, imageDataUrls, MAX_IMAGES, setHidden, renderSurface, UI_CAPABILITIES }', context)
  for (const method of ['_request', '_requestRoot']) {
    calls.length = 0
    const panel = Object.create(context.Panel.prototype)
    Object.assign(panel, { _options: { endpoint: 'http://example.test' }, _sessionId: 's', _token: 'old', _cookie: false, _ensureToken: async () => { panel._token = 'new' } })
    assert((await panel[method]('/test')).ok)
    assert.deepStrictEqual(calls, ['Bearer old', 'Bearer new'])
  }
  const panel = Object.create(context.Panel.prototype)
  let label = ''
  const button = { setAttribute: (name, value) => { label = value } }
  Object.assign(panel, { _send: button, _sendIcon: {}, _stopIcon: {}, _input: { value: 'draft' }, _images: [], _files: [], _queuedMessages: [], _ready: true, _busy: false, _running: true, _connected: true, _blocked: false })
  panel._updateControls()
  assert.equal(label, '发送', 'an in-flight draft can be queued')
  panel._input.value = ''
  panel._updateControls()
  assert.equal(label, '停止执行')
  assert.equal(button.disabled, false)
  assert.equal(panel._sendIcon.hidden, true)
  panel._running = false
  panel._updateControls()
  assert.equal(label, '发送')
  assert.equal(panel._stopIcon.hidden, true)
  // SVG 图标必须同时切换 hidden 属性，否则执行中仍会显示发送图标。
  const makeIcon = () => ({ attrs: {}, setAttribute(name) { this.attrs[name] = true }, removeAttribute(name) { delete this.attrs[name] } })
  const togglePanel = Object.create(context.Panel.prototype)
  Object.assign(togglePanel, {
    _send: { title: '', setAttribute() {} }, _sendIcon: makeIcon(), _stopIcon: makeIcon(),
    _input: { value: 'x' }, _ready: true, _busy: false, _running: false, _connected: true, _blocked: false, _images: [], _files: []
  })
  togglePanel._updateControls()
  assert.equal(togglePanel._sendIcon.attrs.hidden, undefined)
  assert.equal(togglePanel._stopIcon.attrs.hidden, true)
  togglePanel._running = true
  togglePanel._input.value = ''
  togglePanel._updateControls()
  assert.equal(togglePanel._sendIcon.attrs.hidden, true)
  assert.equal(togglePanel._stopIcon.attrs.hidden, undefined)
  const state = { epoch: 'e', cursor: 0, messages: [], events: [], approvals: [] }
  let reserved = 0, writes = 0, errorText = ''
  Object.assign(panel, {
    _input: { value: '中'.repeat(50000) }, _images: [], _files: [], _messageBodyLimit: 131072, _busy: false, _ready: true, _running: false,
    _storage: { read: async () => state, reserve: async () => { reserved++; return { text: 'x', requestId: 'id', history: [] } } },
    _syncEvents: async () => {}, _snapshot: async () => ({}), _acceptSnapshot: () => {}, _requestId: () => 'id',
    _setError: text => { errorText = text }, _emit: () => {}, _schedulePoll: () => {}, _paint: () => {}, _renderStatus: () => {}
  })
  await panel._submit()
  assert.equal(reserved, 0, 'oversize UTF-8 body must be rejected before reserve')
  assert(errorText.includes('131072'))
  panel._input.value = 'x'
  panel._request = async () => { writes++; throw new TypeError('Failed to fetch') }
  await panel._submit()
  assert.equal(writes, 1)
  assert.equal(panel._blocked, true)
  assert.equal(panel._uncertainWrite, true)
  assert(errorText.includes('不会自动重发'))

  // 图片附件：类型/字节上限、缩略图、随消息预留与发送。
  const helpers = context.__helpers
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  assert.equal(helpers.validImage(png), true)
  assert.equal(helpers.validImage('data:text/plain;base64,eA=='), false)
  assert.equal(helpers.validImage('data:image/png;base64,' + 'A'.repeat(12 * 1024 * 1024)), false, 'oversized image must be rejected')
  assert.equal(JSON.stringify(helpers.imageDataUrls([{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: png } }, { type: 'image', dataUrl: png }])), JSON.stringify([png, png]))
  const attachPanel = Object.create(context.Panel.prototype)
  Object.assign(attachPanel, {
    _images: [], _files: [], _queuedMessages: [], _ready: true, _busy: false, _running: false, _connected: true,
    _input: { value: '' }, _send: { disabled: false, title: '', setAttribute() {} }, _sendIcon: {}, _stopIcon: {}, _attach: { disabled: false },
    _composer: makeElement('form'), _attachments: makeElement('div'), _setError: () => {}
  })
  await attachPanel._addImageFiles([{ type: 'image/png', size: 68, dataUrl: png }])
  assert.equal(attachPanel._images.length, 1)
  assert.equal(attachPanel._attachments.children.length, 1, 'selected image must render a thumbnail')
  assert.equal(attachPanel._attachments.hidden, false)
  attachPanel._removeImage(0)
  assert.equal(attachPanel._images.length, 0)
  assert.equal(attachPanel._attachments.hidden, true)
  let reserveArgs = null, sentBody = null
  const imageState = { epoch: 'e', cursor: 0, messages: [], events: [], approvals: [] }
  const submitPanel = Object.create(context.Panel.prototype)
  Object.assign(submitPanel, {
    _images: [png], _files: [], _queuedMessages: [], _input: { value: '' }, _messageBodyLimit: 131072, _busy: false, _ready: true, _running: false, _blocked: false,
    _storage: { read: async () => imageState, reserve: async (...args) => { reserveArgs = args; return { text: '', requestId: 'imgid', history: [], images: [png] } } },
    _syncEvents: async () => {}, _snapshot: async () => ({}), _acceptSnapshot: () => {}, _requestId: () => 'imgid',
    _request: async (path, options) => { sentBody = options.body; return { status: 'running' } },
    _setError: () => {}, _emit: () => {}, _schedulePoll: () => {}, _paint: () => {}, _renderStatus: () => {}, _clearNotice: () => {},
    _clearImages() { this._images = [] }, _updateControls: () => {}, _message: error => String((error && error.message) || error)
  })
  await submitPanel._submit()
  assert(reserveArgs && reserveArgs[3] && reserveArgs[3][0] === png, 'reserve must persist the attached images')
  assert(sentBody && sentBody.images && sentBody.images[0] === png, 'message body must carry the images')
  assert.equal(submitPanel._images.length, 0)
  console.log('PASS panel image attachment logic: bounds, thumbnails, reserve and message body (Node VM)')
  // 生成式 UI：声明式 surface 渲染为面板原生节点，不执行 HTML/脚本。
  const surface = {
    version: 2, id: 'surface1', revision: 1, title: '概览', root: 'root', state: { query: '' },
    actions: [{ id: 'go', type: 'ask_agent', message: '继续', stateKeys: ['query'] }],
    components: [
      { id: 'root', type: 'column', children: ['text', 'chart', 'button'] },
      { id: 'text', type: 'text', text: '你好' },
      { id: 'chart', type: 'chart', chartType: 'bar', title: '趋势', labels: ['A', 'B'], series: [{ id: 's', name: 'S', values: [1, 2] }] },
      { id: 'button', type: 'button', label: '继续', actionId: 'go' }
    ]
  }
  const rendered = context.__helpers.renderSurface(surface, { query: '' }, { change() {}, action() {} })
  const texts = []
  const walk = node => { if (node && node.textContent) texts.push(node.textContent); for (const child of node.children || []) walk(child) }
  walk(rendered)
  assert(texts.includes('概览') && texts.includes('你好') && texts.includes('继续'))
  assert.equal(context.__helpers.UI_CAPABILITIES.versions.join(','), '1,2')
  assert(context.__helpers.UI_CAPABILITIES.components.includes('chart') && context.__helpers.UI_CAPABILITIES.components.includes('map'))
  console.log('PASS panel generative UI surface rendering: title, text, chart and action button (Node VM)')
  // 工作流：推荐结果渲染为聊天里的启动卡片，启动需要二次确认。
  const workflowPanel = Object.create(context.Panel.prototype)
  let suggestionBubble = null
  Object.assign(workflowPanel, {
    _bubble: () => { suggestionBubble = makeElement('div'); return suggestionBubble },
    _setError: () => {}, _message: error => String((error && error.message) || error)
  })
  workflowPanel._workflowSuggestion(JSON.stringify({ suggestion: { workflowId: 'w1', name: '流程一', revision: 2 } }))
  assert(suggestionBubble && suggestionBubble.children.length === 1)
  assert.equal(suggestionBubble.dataset.transientWorkflowSuggestion, 'true')
  console.log('PASS panel 401 bearer refresh, composer states, size preflight and uncertain write (Node VM)')
  // 流程卡片固定在产生位置，不因后续消息重绘被拉到会话底部。
  const anchored = makeElement('section')
  const anchoredRun = { id: 'run-anchor', anchor: 1, wrapper: makeElement('div') }
  const anchoredPanel = Object.create(context.Panel.prototype)
  Object.assign(anchoredPanel, {
    _messages: anchored, _state: null, _renderLimit: 30, _uiHosts: new Map(), _workerPending: new Map(), _workflowRuns: [anchoredRun],
    _nearBottom: () => false, _scrollToBottom() {}, _updateScrollThumb() {}, _renderApprovals() {}, _renderStatus() {},
    _setContent(el, text) { el.textContent = String(text) }
  })
  anchoredPanel._paint({ messages: [{ role: 'assistant', content: '第一条' }, { role: 'assistant', content: '第二条' }], approvals: [], pending: null })
  assert.strictEqual(anchored.children.length, 3)
  assert.strictEqual(anchored.children[1], anchoredRun.wrapper)
  console.log('PASS panel workflow card stays at its creation position across repaint (Node VM)')
}

if (process.argv.includes('--logic')) panelLogicSmoke().catch(error => { console.error(error); process.exitCode = 1 })
else main().catch(error => { console.error(error); process.exitCode = 1 })
