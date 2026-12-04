'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { BrowserDriver } = require('../src/main/agent/browser-driver')

const root = path.resolve(__dirname, '..')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function wait(check, label) {
  for (let attempt = 0; attempt < 160; attempt++) {
    const result = await check().catch(() => false)
    if (result) return result
    await sleep(50)
  }
  throw Error('Timeout: ' + label)
}

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return 'http://127.0.0.1:' + server.address().port
}

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-follow-up-'))
  const home = path.join(temp, 'home')
  const fixtureRoot = path.join(temp, '工作区样本')
  const workspaceA = path.join(fixtureRoot, '项目甲')
  const workspaceB = path.join(fixtureRoot, '项目乙')
  const recentWorkspace = path.join(fixtureRoot, '普通会话')
  const extraWorkspace = path.join(fixtureRoot, '额外目录')
  const renamedWorkspace = path.join(fixtureRoot, '项目甲新目录')
  const markerFile = '同名标记.txt'
  const driver = new BrowserDriver()
  const requests = []
  const failureRequests = []
  const workspaceRequests = []
  let modelCalls = 0, pausedWorkspaceRead, rewriteWithTool = false
  const rewrites = []
  const model = http.createServer(async (request, response) => {
    let body = ''
    for await (const part of request) body += part
    const payload = JSON.parse(body)
    if (request.url === '/api/show') {
      const capabilities = payload.model === 'reporting' ? ['embedding'] : payload.model === 'embedding-in-name' ? ['embedding', 'completion'] : undefined
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ capabilities }))
      return
    }
    modelCalls++
    const conversation = payload.messages
    if (conversation.some(message => message.role === 'system' && message.content.includes('仅要求重写最新一条助手回答'))) {
      rewrites.push({ tools: payload.tools, messages: conversation })
      const delta = rewriteWithTool ? { tool_calls: [{ index: 0, id: 'rewrite-probe', type: 'function', function: { name: 'approval_probe', arguments: '{}' } }] } : { content: '只重新组织了文字' }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: rewriteWithTool ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n')
      return
    }
    const messages = conversation.filter(message => message.role === 'user')
    const user = messages.at(-1)
    const text = user.content
    if (/^回归（(?:500|空回复|503)）/.test(text)) {
      const kind = text.match(/（(.+?)）/)[1]
      const attempt = failureRequests.filter(item => item.kind === kind).length + 1
      failureRequests.push({ kind, messages, path: request.url, response, finish() {
        if (request.url === '/api/chat') {
          response.writeHead(200, { 'content-type': 'application/x-ndjson' })
          response.end(JSON.stringify({ message: { role: 'assistant', content: '恢复后回复' }, done: true, done_reason: 'stop' }) + '\n')
        } else {
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '恢复后回复' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n')
        }
      } })
      if (kind === '500' && attempt <= 2 || kind === '503' && attempt === 1) {
        response.writeHead(Number(kind), { 'content-type': 'text/plain' })
        response.end('fixture ' + kind + ' attempt ' + attempt)
      } else if (kind === '空回复' && attempt === 1) {
        response.writeHead(200, { 'content-type': 'application/x-ndjson' })
        response.end(JSON.stringify({ message: { role: 'assistant', content: '', thinking: '无正文' }, done: true, done_reason: 'length' }) + '\n')
      } else if (kind !== '500') failureRequests.at(-1).finish()
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const chunk = (content, finishReason = null) => response.write('data: ' + JSON.stringify({
      choices: [{ delta: { content }, finish_reason: finishReason }]
    }) + '\n\n')
    if (text === '审批测试请求') {
      const toolCall = { index: 0, id: 'approval-probe', type: 'function', function: { name: 'approval_probe', arguments: '{}' } }
      response.end('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [toolCall] }, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n')
      return
    }
    const workspaceRead = /^工作区读取：([^\r\n]+)/.exec(text)?.[1]
    if (workspaceRead) {
      const result = conversation.slice(conversation.indexOf(user) + 1).find(item => item.role === 'tool')
      workspaceRequests.push({ key: workspaceRead, result: result?.content, text })
      if (result) {
        chunk('已完成目录读取：' + workspaceRead, 'stop')
        response.end('data: [DONE]\n\n')
        return
      }
      const finish = () => {
        const toolCall = { index: 0, id: 'workspace-read', type: 'function', function: {
          name: 'read_file', arguments: JSON.stringify({ path: markerFile })
        } }
        response.end('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [toolCall] }, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n')
      }
      if (workspaceRead === '甲') {
        response.flushHeaders()
        pausedWorkspaceRead = { response, finish }
      } else finish()
      return
    }
    chunk('回复前半段：' + text)
    requests.push({ text, response, finish() { chunk('，回复后半段', 'stop'); response.end('data: [DONE]\n\n') } })
  })
  let service, logs = ''
  const evaluate = expression => driver.evaluate(expression, { awaitPromise: true })
  try {
    const modelUrl = await listen(model)
    const probe = http.createServer()
    const base = await listen(probe)
    await new Promise(resolve => probe.close(resolve))
    fs.mkdirSync(home)
    for (const [workspace, marker] of [[workspaceA, 'FIXTURE_ROOT_A'], [workspaceB, 'FIXTURE_ROOT_B'], [recentWorkspace, 'FIXTURE_ROOT_RECENT']]) {
      fs.mkdirSync(workspace, { recursive: true })
      fs.writeFileSync(path.join(workspace, markerFile), marker)
    }
    fs.mkdirSync(extraWorkspace)
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({
      workspacePath: home, recentWorkspacePath: recentWorkspace,
      projects: [{ id: 'workspace-a', name: '项目甲', folders: [workspaceA, extraWorkspace] }, { id: 'workspace-b', name: '项目乙', folders: [workspaceB] }],
      models: [{ id: 'mock', name: 'mock', baseURL: modelUrl + '/v1', model: 'mock', apiKey: 'test', protocol: 'openai-completions' }],
      currentModelId: 'mock', contextAutoCompress: false, permissionMode: 'readonly', approvalAllow: []
    }))
    fs.mkdirSync(path.join(home, 'plugins'))
    fs.writeFileSync(path.join(home, 'plugins', 'approval-probe.js'), `module.exports = {
      name: 'test/approval-probe', apply(ctx) {
        ctx.registerTool({ name: 'approval_probe', description: 'Inert approval probe', permission: 'command',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          execute() { console.error('FIXTURE_TOOL_EXECUTED'); throw Error('Inert probe must not run') }
        })
      }
    }`)
    service = spawn(process.execPath, ['server/index.js'], {
      cwd: root, env: { ...process.env, AGENT_HOME: home, HOST: '127.0.0.1', PORT: new URL(base).port, PORT_MAX_ATTEMPTS: '0' },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    service.stdout.on('data', data => logs += data)
    service.stderr.on('data', data => logs += data)
    await wait(() => new Promise((resolve, reject) => {
      http.get(base + '/api/health', response => {
        response.resume()
        resolve(response.statusCode === 200)
      }).on('error', reject)
    }), 'service')
    const browser = process.env.SMOKE_BROWSER_PATH || process.env.AGENT_ELECTRON || require('electron')
    await driver.launch(base + '/', { electronPath: browser, noSandbox: process.env.SMOKE_NO_SANDBOX === '1' })
    await driver.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false })
    const ready = () => evaluate('typeof state !== "undefined" && !!state.runPoll && !!state.settings?.model && !!window.agentUI')
    await wait(ready, 'renderer')
    console.log('Isolated browser:', base, await evaluate('navigator.userAgent.split(" ").filter(part=>part.startsWith("Chrome/") || part.startsWith("Electron/")).join(" ")'))
    const permission = '.composer-toolbar .permission-icon-trigger'
    const followUp = '.follow-up-settings-row .select-trigger'
    assert(await evaluate('!document.querySelector(".composer #followUpStrategy") && !document.querySelector(".composer-toolbar").textContent.match(/项目会话|普通会话/)'))

    await driver.click('#composerMore')
    assert(await evaluate('!byId("composerMoreMenu").classList.contains("hidden") && !document.querySelector(".artifact-overlay")'))
    if (process.env.AGENT_COMPOSER_SCREENSHOT) fs.writeFileSync(process.env.AGENT_COMPOSER_SCREENSHOT, Buffer.from(await driver.screenshot(), 'base64'))
    await driver.click('#composerMore')
    assert.equal(await evaluate('byId("composerMore").getAttribute("aria-expanded")'), 'false')
    await driver.click('#composerMore')
    await driver.click('#input')
    assert(await evaluate('byId("composerMoreMenu").classList.contains("hidden") && document.activeElement===byId("input")'))
    await driver.input('#input', '/')
    assert.deepEqual(await evaluate('Array.from(byId("composerMoreMenu").querySelectorAll("button")).filter(button=>button.getClientRects().length).map(button=>button.dataset.composerAction)'), ['analyze', 'fix', 'review'])
    await driver.keypress('Escape')
    assert(await evaluate('byId("composerMoreMenu").classList.contains("hidden") && document.activeElement===byId("input") && composerMessage().text==="/"'))
    await driver.click('#composerMore')
    await driver.click('#composerMoreMenu [data-composer-action="session"]')
    assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(\'[aria-label="新建会话"] button\')).map(button=>button.textContent)'), ['普通会话（默认）', '关联项目', '关联知识库', '取消'])
    await driver.keypress('Escape')
    assert(await evaluate('document.activeElement===byId("composerMore")'))
    await driver.click('#composerMore')
    await driver.click('#composerMoreMenu [data-composer-action="workspace"]')
    assert(await evaluate('!byId("projectModal").classList.contains("hidden") && byId("composerMoreMenu").classList.contains("hidden")'))
    await driver.keypress('Escape')

    for (const width of [180, 280, 420]) {
      await evaluate(`document.querySelector('.composer-card').style.maxWidth = '${width}px'; true`)
      await driver.click('#composerMore')
      const layout = await evaluate(`(() => {
        const bounds = document.querySelector('.composer-card').getBoundingClientRect().toJSON()
        const buttons = ['composerMore', 'composerModelTrigger', 'send'].map(id => byId(id).getBoundingClientRect().toJSON())
        buttons.push(document.querySelector('${permission}').getBoundingClientRect().toJSON())
        const menu = byId('composerMoreMenu').getBoundingClientRect().toJSON()
        return { bounds, buttons, menu }
      })()`)
      const { bounds, buttons, menu } = layout
      assert(buttons.every(box => box.width > 0 && box.left >= bounds.left && box.right <= bounds.right && Math.abs(box.y + box.height / 2 - buttons[0].y - buttons[0].height / 2) < 2)
        && menu.left >= bounds.left && menu.right <= bounds.right && menu.bottom <= buttons[0].top && menu.top >= 0,
      'composer controls and menu fit on a single row at ' + width + 'px: ' + JSON.stringify(layout))
      await driver.keypress('Escape')
    }
    await evaluate('document.querySelector(".composer-card").style.removeProperty("max-width"); true')
    await driver.click(permission)
    await driver.click('#composerPermissionMenu [data-permission-option="workspace"]')
    await wait(() => evaluate('state.settings.permissionMode==="workspace"'), 'temporary workspace mode for keyboard test')
    await driver.click('#composerMore')
    await driver.click(permission)
    assert(await evaluate('byId("composerMoreMenu").classList.contains("hidden") && document.activeElement.dataset.permissionOption==="workspace"'))
    assert.equal(await evaluate(`document.querySelector('${permission}').textContent.trim()`), '')
    assert.deepEqual(await evaluate('Array.from(byId("composerPermissionMenu").querySelectorAll("button")).map(button=>button.dataset.permissionOption)'), ['readonly', 'workspace', 'full'])
    await driver.keypress('ArrowUp')
    assert.equal(await evaluate('document.activeElement.dataset.permissionOption'), 'readonly')
    await driver.keypress('Space')
    await wait(() => evaluate('state.settings.permissionMode==="readonly"'), 'permission saved')
    assert(await evaluate(`document.activeElement===document.querySelector('${permission}') && document.activeElement.getAttribute('aria-label')==='权限模式：仅可查看' && document.activeElement.getAttribute('aria-expanded')==='false'`))
    await driver.click(permission)
    await driver.keypress('Escape')
    assert(await evaluate(`document.activeElement===document.querySelector('${permission}') && byId('composerPermissionMenu').classList.contains('hidden')`))
    await driver.click(permission)
    await driver.click('#composerPermissionMenu [data-permission-option="workspace"]')
    await wait(() => evaluate('state.settings.permissionMode==="workspace"'), 'workspace permission restored')
    await driver.click(permission)
    await driver.click('#composerPermissionMenu [data-permission-option="readonly"]')
    await wait(() => evaluate('state.settings.permissionMode==="readonly"'), 'restore approval fixture permissions')
    console.log('Composer groups, keyboard focus, actions, 180/280/420px layout and permission switching passed')

    await driver.click('#openSettings')
    assert(await evaluate('byId("followUpStrategy").closest("[data-settings-panel]").dataset.settingsPanel==="general"'))
    assert.equal(await evaluate(`document.querySelector('${followUp} .select-label').textContent`), '排队')
    await driver.click(followUp)
    await driver.click('#followUpStrategy-options > button:nth-child(2)')
    assert(await evaluate('followUpStrategy()==="steer" && localStorage.getItem("dsh-follow-up-strategy")==="steer"'))
    await evaluate('window.followUpReloadProbe = true; setTimeout(() => location.reload(), 0); true')
    await wait(async () => !(await evaluate('!!window.followUpReloadProbe')) && await ready(), 'renderer reloaded')
    await driver.click('#openSettings')
    assert.equal(await evaluate('followUpStrategy()'), 'steer')
    assert.equal(await evaluate(`document.querySelector('${followUp} .select-label').textContent`), '引导')
    await driver.click(followUp)
    await driver.click('#followUpStrategy-options > button:nth-child(1)')
    await driver.click('#closeSettings')
    assert(await evaluate('followUpStrategy()==="queue" && localStorage.getItem("dsh-follow-up-strategy")==="queue"'))
    assert.equal(requests.length, 0, 'opening composer actions must not send messages')
    console.log('Settings → General follow-up strategy and rendered value after reload passed')
    await evaluate('window.followUpA=createSession("","会话甲","recent").id;window.followUpB=createSession("","会话乙","recent").id;selectSession(followUpA)')
    await evaluate('restoreComposer({text:"甲的首条消息",images:[]});void sendMessage();true')
    await wait(async () => requests.length === 1, 'first model request')
    await wait(() => evaluate('messagesContent().textContent.includes("回复前半段")'), 'first stream')
    const runningStart = await evaluate(`state.runStartedAt.get(followUpA)`)
    assert.ok(Number.isFinite(runningStart), 'the first run has a local clock before switching sessions')
    await evaluate('restoreComposer({text:"甲未发送草稿",images:[]});selectSession(followUpB)')
    await sleep(550)
    await evaluate('restoreComposer({text:"乙未发送草稿",images:[]});selectSession(followUpA)')
    assert.equal(await evaluate(`state.runStartedAt.get(followUpA)`), runningStart)
    assert.match(await evaluate(`byId('runStatusTime').textContent`), /^总等待/)
    assert.equal(await evaluate('composerMessage().text'), '甲未发送草稿')
    await wait(() => evaluate('messagesContent().textContent.includes("回复前半段")'), 'restored stream')
    await evaluate('restoreComposer({text:"甲队列消息",images:[]});sendMessage()')
    assert.equal(await evaluate('document.querySelectorAll(".composer-toolbar .send-button").length'), 1)
    assert.equal(await evaluate('byId("send").title'), '停止回复')
    assert.equal(await evaluate(`(() => {
      const label = byId('composerRunHint').querySelector('.composer-queue-status')
      return !byId('app').classList.contains('panel-open') && label.textContent.includes('1 条') &&
        label.scrollHeight <= parseFloat(getComputedStyle(label).lineHeight) + 1
    })()`), true, 'queue status stays on one line at 1280×840')
    await evaluate('queueMessage("应删除",[],null,followUpA); Array.from(document.querySelectorAll(".composer-queued-message button")).at(-1).click()')
    assert.equal(await evaluate('pendingCountForCurrent()'), 1)
    await evaluate('restoreComposer({text:"甲的引导",images:[]});byId("input").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",ctrlKey:true,bubbles:true}));true')
    await wait(() => evaluate('composerMessage().text === ""'), 'Ctrl+Enter submits opposite mode')
    await evaluate('selectSession(followUpB)')
    assert.equal(await evaluate('composerMessage().text'), '乙未发送草稿')
    await wait(async () => requests.length === 2, 'steering starts without waiting for the old response')
    assert(requests[0].response.destroyed, 'steering closes the old response')
    assert.match(requests[1].text, /未完成事项[\s\S]*甲的引导/)
    requests[1].finish()
    await wait(async () => requests.length === 3, 'queue drains while another session is selected')
    assert.equal(requests[2].text, '甲队列消息')
    requests[2].finish()
    await wait(() => evaluate('!isSessionRunning(followUpA) && findSessionById(followUpA).messages.some(m=>String(m.content).includes("回复前半段：甲队列消息"))'), 'authoritative final history')
    assert.equal(await evaluate('composerMessage().text'), '乙未发送草稿')
    assert.equal(await evaluate('messagesContent().textContent.includes("甲队列消息")'), false)
    await evaluate('selectSession(followUpA)')
    await wait(() => evaluate('messagesContent().textContent.includes("回复后半段")'), 'history restored after completion')
    assert.equal(requests.length, 3)
    assert.equal(await evaluate('byId("send").disabled'), true)
    await evaluate('restoreComposer({text:"第二轮",images:[]});void sendMessage();true')
    await wait(async () => requests.length === 4, 'second turn')
    await evaluate('queueMessage("直接从队列引导",[],null,followUpA); document.querySelector(".composer-queued-message button").click()')
    await wait(async () => requests.length === 5, 'queue item interrupts immediately')
    assert(requests[3].response.destroyed)
    assert.match(requests[4].text, /直接从队列引导/)
    requests[4].finish()
    await wait(() => evaluate('!isSessionRunning(followUpA)'), 'steered turn settled')
    await evaluate('restoreComposer({text:"待停止的消息",images:[]});byId("send").click();true')
    await wait(async () => requests.length === 6, 'turn to stop')
    await evaluate('byId("send").click();restoreComposer({text:"停止后立即发送",images:[]});byId("send").click();true')
    await wait(async () => requests.length === 7, 'resend after stop')
    assert(requests[5].response.destroyed)
    assert.equal(requests[6].text, '停止后立即发送')
    await sleep(1650)
    assert.equal(requests.length, 7)
    assert.equal(requests[6].response.destroyed, false, 'previous stop must not reset the resend')
    await driver.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true })
    await driver.click('#openLibrary')
    await wait(() => evaluate('!byId("knowledgePage").classList.contains("hidden")'), 'knowledge page visible')
    requests[6].finish()
    await wait(() => evaluate('!isSessionRunning(followUpA) && findSessionById(followUpA).messages.some(m=>m.role==="assistant" && String(m.content).includes("回复前半段：停止后立即发送"))'), 'resend completed')
    assert.equal(await evaluate('sessionUnread(currentSession())'), true, 'a reply behind the knowledge page is unread')
    await driver.click('#knowledgeClose')
    await wait(() => evaluate('conversationVisible(followUpA) && !sessionUnread(currentSession())'), 'returning to visible chat clears unread')
    await evaluate('selectSession(followUpB)')
    await evaluate('selectSession(followUpA)')
    const stopped = `Array.from(messagesContent().querySelectorAll('[data-stopped-turn]')).at(-1)`
    await wait(() => evaluate(`Boolean(${stopped}?.querySelector('button.turn-retry'))`), 'stopped history with recovery')
    const stoppedSession = await evaluate(`currentSession().id`)
    const stoppedTurn = await evaluate(`${stopped}.getAttribute('data-stopped-turn')`)
    await evaluate(`restoreComposer({text:'保留现有草稿',images:[]}); ${stopped}.open = true; ${stopped}.querySelector('button.turn-retry').click(); true`)
    await wait(() => evaluate('!byId("confirmModal").classList.contains("hidden")'), 'recovery protects existing draft')
    assert.equal(await evaluate('composerMessage().text'), '保留现有草稿')
    await driver.click('#confirmOk')
    await evaluate(`restoreComposer(null); ${stopped}.querySelector('button.turn-retry').click(); true`)
    await wait(() => evaluate(`composerMessage().text === '待停止的消息'`), 'manual recovery restores the original input')
    assert.equal(requests.length, 7, 'recovering a draft does not send it')
    const rewriteButton = `Array.from(messagesContent().querySelectorAll('[aria-label="重新组织最新回答（不执行工具）"]')).at(-1)`
    const usersBeforeRewrite = await evaluate(`currentSession().messages.filter(item => item.role === 'user').length`)
    await evaluate(`restoreComposer({text:'重写时保留草稿',images:[]}); ${rewriteButton}.click();true`)
    await wait(() => evaluate(`messagesContent().textContent.includes('重新组织的回答（未执行工具）')`), 'rewritten response')
    assert.equal(await evaluate(`composerMessage().text`), '重写时保留草稿')
    assert.equal(await evaluate(`currentSession().messages.filter(item => item.role === 'user').length`), usersBeforeRewrite)
    assert.equal(rewrites.length, 1)
    assert.equal((rewrites[0].tools || []).length, 0)
    assert.equal(rewrites[0].messages.filter(item => item.role === 'user').length, usersBeforeRewrite)
    rewriteWithTool = true
    await evaluate(`${rewriteButton}.click();true`)
    await wait(() => evaluate(`currentSession().lastExecution?.status === 'failed' && messagesContent().textContent.includes('未执行任何工具')`), 'rewrite rejects requested tool')
    assert.equal((rewrites.at(-1).tools || []).length, 0)
    assert.equal(await evaluate(`currentSession().messages.filter(item => item.role === 'user').length`), usersBeforeRewrite)
    assert.equal(await evaluate(`currentSession().messages.at(-1).content`), '只重新组织了文字')
    console.log('Conversation switch, elapsed time, queue layout, stopped history, immediate resend and tool-free rewrite with unchanged draft passed')

    await evaluate(`window.approvalEvents = []; window.approvalDecisions = 0;
      window.dsh.approve = () => { approvalDecisions++; return Promise.resolve(false) };
      window.dsh.onEvent(event => { if (event.type === 'approval' || event.type === 'finished') approvalEvents.push(event) }); true`)
    async function sendApproval(session, previousId = '') {
      await evaluate(`selectSession(${session});restoreComposer({text:'审批测试请求',images:[]});byId('send').click();true`)
      return wait(() => evaluate(`approvalEvents.find(e => e.type === 'approval' && e.sessionId === ${session} &&
        !e.cancelled && !e.expired && e.id !== ${JSON.stringify(previousId)})?.id`), 'approval requested for ' + session)
    }
    const visible = id => `state.approvalCurrentId === ${JSON.stringify(id)} && !byId('approvalModal').classList.contains('hidden')`
    const approvalA = await sendApproval('followUpA')
    await wait(() => evaluate(visible(approvalA)), 'A approval visible')
    const approvalB = await sendApproval('followUpB')
    const queued = id => `state.approvalQueue.some(item => item.requestId === ${JSON.stringify(id)})`
    const cancelled = id => `approvalEvents.filter(e => e.type === 'approval' && e.id === ${JSON.stringify(id)} && e.cancelled).length === 1`
    await wait(() => evaluate(`window.dsh.getState().then(s => s.runningSessions.includes(followUpA) &&
      s.runningSessions.includes(followUpB) && ${visible(approvalA)} && ${queued(approvalB)})`), 'A and B are both pending')
    await evaluate('selectSession(followUpA)')
    await wait(() => evaluate("byId('send').classList.contains('stop')"), 'A stop button')
    await evaluate("byId('send').click();true")
    await wait(() => evaluate(`(${cancelled(approvalA)}) && ${visible(approvalB)} && !${queued(approvalA)}`), 'A retracts and B becomes visible')
    await wait(() => evaluate(`window.dsh.getState().then(s => s.executions[followUpA]?.status === 'cancelled' &&
      !s.runningSessions.includes(followUpA) && s.runningSessions.includes(followUpB))`), 'only A stops')
    assert.equal(await evaluate("approvalEvents.filter(e => e.type === 'finished' && e.sessionId === followUpA).length"), 1)

    const nextApprovalA = await sendApproval('followUpA', approvalA)
    await wait(() => evaluate(`${visible(approvalB)} && ${queued(nextApprovalA)}`), 'a new A approval joins the queue')
    await evaluate('selectSession(followUpB);window.dsh.stop(followUpA)')
    await wait(() => evaluate(`(${cancelled(nextApprovalA)}) && !${queued(nextApprovalA)} && ${visible(approvalB)} &&
      !approvalEvents.some(e => e.id === ${JSON.stringify(approvalB)} && e.cancelled)`), 'queued A retracts without touching B')
    await wait(() => evaluate('window.dsh.getState().then(s => !s.runningSessions.includes(followUpA))'), 'queued A stops')
    await evaluate(`selectSession(followUpA);restoreComposer({text:'撤销审批后重发',images:[]});byId('send').click();true`)
    await wait(async () => requests.length === 8, 'ordinary resend after approval cancellation')
    assert.equal(requests[7].text, '撤销审批后重发')
    requests[7].finish()
    await wait(() => evaluate(`findSessionById(followUpA).messages.some(m => m.role === 'assistant' &&
      String(m.content).includes('回复前半段：撤销审批后重发'))`), 'resend completed after approval cancellation')
    await evaluate('window.dsh.stop(followUpB)')
    await wait(() => evaluate(`${cancelled(approvalB)} && byId('approvalModal').classList.contains('hidden')`), 'B closes when explicitly stopped')
    assert.equal(await evaluate('approvalDecisions'), 0, 'retraction must not submit an approval decision')
    assert(!logs.includes('FIXTURE_TOOL_EXECUTED'), 'inert tool was not executed')
    console.log('Approval cancellation passed: visible and queued, sibling preserved, no decision or tool execution, resend completed')

    const failedCase = async (kind, file) => evaluate(`(async () => {
      const session = createSession('', ${JSON.stringify('重试回归 ' + kind)}, 'recent');
      await selectSession(session.id);
      restoreComposer({ text: ${JSON.stringify('回归（' + kind + '）')}, images: [] });
      ${file ? `addComposerFile(await window.dsh.uploadChatAttachment('预算 样本.md', new TextEncoder().encode('fixture-attachment-token')));` : ''}
      byId('send').click(); return session.id;
    })()`)
    const retryButton = "messagesContent().querySelector('.turn-retry')"
    const failure = (id, reason) => `!isSessionRunning(${JSON.stringify(id)}) &&
      messagesContent().querySelectorAll('.bubble.error').length === 1 &&
      messagesContent().querySelector('.bubble[data-failed-turn]')?.textContent.includes(${JSON.stringify(reason)}) && !!${retryButton}`
    const originalCount = id => evaluate(`findSessionById(${JSON.stringify(id)}).messages.filter(item => item.role === 'user').length`)
    const complete = id => wait(() => evaluate(`findSessionById(${JSON.stringify(id)})?.lastExecution?.status === 'completed' &&
      messagesContent().textContent.includes('恢复后回复') && !messagesContent().querySelector('.bubble[data-failed-turn]')`), 'retry success')
    const session500 = await failedCase('500', true)
    const id500 = JSON.stringify(session500)
    await wait(() => evaluate(failure(session500, 'fixture 500 attempt 1')), 'durable HTTP 500')
    assert.equal(failureRequests.length, 1)
    await evaluate(`selectSession(followUpA); selectSession(${id500})`)
    await wait(() => evaluate(failure(session500, 'fixture 500 attempt 1')), 'switch back to failure')
    await wait(() => evaluate('!uiStorePush.dirty && !uiStorePush.inFlight'), 'conversation saved')
    await evaluate('location.reload(); true').catch(() => {})
    await wait(() => evaluate(`state.currentSessionId === ${id500} && ${failure(session500, 'fixture 500 attempt 1')}`), 'failure survives reload')
    await evaluate(`selectSession(${JSON.stringify(stoppedSession)})`)
    const stoppedSelector = JSON.stringify(`[data-stopped-turn="${stoppedTurn}"]`)
    await wait(() => evaluate(`Boolean(messagesContent().querySelector(${stoppedSelector})?.querySelector('button.turn-retry'))`), 'stopped recovery survives reload')
    assert.equal(await evaluate(`(() => {
      const session = currentSession(), entry = session.processTimeline.find(item => item.turnId === ${JSON.stringify(stoppedTurn)})
      return session.messages[entry.userIndex]?.content
    })()`), '待停止的消息')
    await evaluate(`(() => {
      const session = currentSession(), entry = session.processTimeline.find(item => item.turnId === ${JSON.stringify(stoppedTurn)})
      const changed = session.messages.map((item, index) => index === entry.userIndex ? { role: 'user', content: '另一轮的用户输入' } : item)
      updateSessionMessages(session.id, changed, session.memory)
      renderMessages(session)
    })()`)
    assert.equal(await evaluate(`Boolean(messagesContent().querySelector(${stoppedSelector})?.querySelector('button.turn-retry'))`), false, 'a replaced history anchor cannot recover a different user message')
    await evaluate(`selectSession(${id500})`)
    const firstTurnId = await evaluate(`currentSession().lastExecution.id`)
    assert.equal(await evaluate(`window.fetch('/api/chat', { method:'POST', headers:{'content-type':'application/json'}, body:
      JSON.stringify({sessionId:${id500},retryTurnId:${JSON.stringify(firstTurnId)},history:[]}) }).then(r => r.status)`), 400)
    await evaluate(`restoreComposer({text:'未发送草稿', images:[]}); const failedRetry = ${retryButton}; failedRetry.click(); failedRetry.click(); true`)
    await wait(() => evaluate(failure(session500, 'fixture 500 attempt 2')), 'repeat failure replaces the old error')
    assert.notEqual(await evaluate('currentSession().lastExecution.id'), firstTurnId)
    await evaluate(`${retryButton}.click(); true`)
    await wait(async () => failureRequests.length === 3, 'explicit retry request')
    const busy = await evaluate(`window.dsh.retryChat(${id500}, ${JSON.stringify(firstTurnId)}, null,
      sessionWorkspacePath(currentSession())).then(() => '', error => error.message)`)
    assert.equal(busy, 'SESSION_BUSY')
    assert.equal(failureRequests.length, 3)
    assert(failureRequests[0].messages[0].content.includes('fixture-attachment-token'))
    for (const retry of failureRequests.slice(1)) assert.deepEqual(retry.messages, failureRequests[0].messages)
    failureRequests.at(-1).finish()
    await complete(session500)
    assert.equal(await originalCount(session500), 1)
    assert.equal(await evaluate('composerMessage().text'), '未发送草稿')
    const stale = await evaluate(`window.dsh.retryChat(${id500}, ${JSON.stringify(firstTurnId)}, null,
      sessionWorkspacePath(currentSession())).then(() => '', error => error.message)`)
    assert.equal(stale, 'TURN_RETRY_UNAVAILABLE')
    assert.equal(await evaluate("messagesContent().querySelectorAll('.bubble.error').length"), 0)
    assert.equal(failureRequests.length, 3)

    const workspaces = await evaluate(`({
      a: createSession('workspace-a', '甲目录会话').id,
      b: createSession('workspace-b', '乙目录会话').id,
      recent: createSession('', '普通目录会话', 'recent').id
    })`)
    const selectWorkspaceSession = async id => {
      await evaluate(`selectSession(${JSON.stringify(id)})`)
      await evaluate('projectContextSwitch')
    }
    const sendWorkspaceRead = key => evaluate(`restoreComposer({text:${JSON.stringify('工作区读取：' + key)},images:[]});byId('send').click();true`)
    const workspaceIdle = id => wait(() => evaluate(`!pendingDispatches.has(${JSON.stringify(id)}) && !isSessionRunning(${JSON.stringify(id)})`), 'workspace session idle')
    const readResult = key => wait(async () => workspaceRequests.find(item => item.key === key && item.result)?.result, 'real tool result for ' + key)
    await selectWorkspaceSession(workspaces.a)
    await sendWorkspaceRead('甲')
    await wait(async () => pausedWorkspaceRead, 'A pauses before reading')
    await selectWorkspaceSession(workspaces.b)
    await sendWorkspaceRead('乙')
    assert.match(await readResult('乙'), /FIXTURE_ROOT_B/)
    await workspaceIdle(workspaces.b)
    pausedWorkspaceRead.finish()
    assert.match(await readResult('甲'), /FIXTURE_ROOT_A/)
    await workspaceIdle(workspaces.a)
    assert.equal(await evaluate(`messagesContent().textContent.includes('已完成目录读取：甲')`), false)
    await selectWorkspaceSession(workspaces.recent)
    await sendWorkspaceRead('普通')
    assert.match(await readResult('普通'), /FIXTURE_ROOT_RECENT/)
    await workspaceIdle(workspaces.recent)
    await selectWorkspaceSession(workspaces.a)
    await wait(() => evaluate(`messagesContent().textContent.includes('已完成目录读取：甲')`), 'A history restored')
    fs.renameSync(workspaceA, renamedWorkspace)
    fs.writeFileSync(path.join(renamedWorkspace, markerFile), 'FIXTURE_ROOT_RENAMED')
    await selectWorkspaceSession(workspaces.b)
    await selectWorkspaceSession(workspaces.a)
    assert.equal(fs.existsSync(workspaceA), false, 'switching must not recreate the missing project root')
    const unavailable = '/api/fs/list?path=' + encodeURIComponent(path.join(workspaceA, '缺失的子目录'))
    assert.equal(await evaluate(`window.fetch(${JSON.stringify(unavailable)}).then(r => r.status)`), 400)
    assert.equal(await evaluate(`window.fetch(${JSON.stringify(unavailable + '&allowParent=1')}).then(r => r.json()).then(data => data.path)`), fixtureRoot)

    const draftText = '工作区读取：重选后'
    const mark = 'workspace-attachment-fixture'
    const failedWorkspace = '.bubble[data-workspace-rejection]'
    const draft = await evaluate(`(async () => {
      restoreComposer({ text: ${JSON.stringify(draftText)}, images: [] })
      const file = await window.dsh.uploadChatAttachment('目录 测试.md', new TextEncoder().encode(${JSON.stringify(mark)}))
      addComposerFile(file)
      return { text: composerMessage().text, turn: currentSession().lastExecution.id, users: messagesContent().querySelectorAll('.bubble.user').length }
    })()`)
    const callsBeforeRejection = modelCalls
    await evaluate(`byId('send').click();true`)
    const errorInfo = await wait(() => evaluate(`messagesContent().querySelector(${JSON.stringify(failedWorkspace)})?.textContent`), 'directory rejection notice')
    assert(errorInfo.includes('本条消息未发送') && errorInfo.includes(workspaceA) && errorInfo.includes('重选目录'))
    assert.equal(modelCalls, callsBeforeRejection)
    assert.equal(await evaluate('composerMessage().text'), draft.text)
    assert.equal(await evaluate('currentSession().lastExecution.id'), draft.turn)
    assert.equal(await evaluate(`messagesContent().querySelectorAll('.bubble.user').length`), draft.users)
    await wait(() => evaluate('!uiStorePush.dirty && !uiStorePush.inFlight'), 'rejected message rollback saved')
    assert.equal(await evaluate(`window.fetch('/api/ui-store').then(r => r.json()).then(data => JSON.stringify(data.store.sessions['workspace-a']).includes(${JSON.stringify(draftText)}))`), false)

    await evaluate(`window.dsh.pickNativeFolder = async () => { throw Error('NO_NATIVE_PICKER') }; true`)
    const openRecoveryPicker = async theme => {
      await evaluate(`applyTheme(${JSON.stringify(theme)}); (() => {
        const button = document.querySelector(${JSON.stringify(failedWorkspace + ' button')}); button.focus(); button.click()
      })(); true`)
      await wait(() => evaluate(`byId('dirBrowserPath').textContent === ${JSON.stringify(fixtureRoot)} && !byId('dirBrowserSelect').disabled`), 'ancestor picker loads in ' + theme)
      assert.equal(await evaluate('document.activeElement.id'), 'dirBrowserCancel')
      assert(await evaluate(`byId('dirBrowserNotice').textContent.includes(${JSON.stringify(workspaceA)})`))
      return evaluate(`getComputedStyle(byId('dirBrowserModal').querySelector('.modal-card')).backgroundColor`)
    }
    const dark = await openRecoveryPicker('dark')
    await evaluate(`byId('dirBrowserSelect').focus()`)
    await driver.keypress('Tab')
    await wait(() => evaluate(`document.activeElement === byId('dirBrowserModal').querySelector('button:not(:disabled)')`), 'picker contains Tab navigation')
    await driver.keypress('Escape')
    assert(await evaluate(`byId('dirBrowserModal').classList.contains('hidden') && !byId('projectModal').classList.contains('hidden') && document.activeElement.id === 'projectName'`))
    await driver.keypress('Escape')
    assert(await evaluate(`byId('projectModal').classList.contains('hidden') && document.activeElement.textContent === '重选目录'`))
    const projectFolders = () => evaluate(`window.dsh.getState().then(info => info.settings.projects.find(project => project.id === 'workspace-a').folders)`)
    assert.deepEqual(await projectFolders(), [workspaceA, extraWorkspace])

    assert.notEqual(await openRecoveryPicker('light'), dark, 'picker follows light/dark theme')
    await evaluate(`Array.from(byId('dirBrowserList').querySelectorAll('button')).find(button => button.textContent === ${JSON.stringify(path.basename(renamedWorkspace))}).click();true`)
    await wait(() => evaluate(`byId('dirBrowserPath').textContent === ${JSON.stringify(renamedWorkspace)} && !byId('dirBrowserSelect').disabled`), 'valid replacement navigated')
    await evaluate(`byId('dirBrowserSelect').click();true`)
    assert.deepEqual(await projectFolders(), [workspaceA, extraWorkspace], 'picker alone does not save')
    await evaluate(`byId('projectCreate').click();true`)
    await wait(() => evaluate(`byId('projectModal').classList.contains('hidden') && !messagesContent().querySelector(${JSON.stringify(failedWorkspace)})`), 'replacement saved')
    assert.deepEqual(await projectFolders(), [renamedWorkspace, extraWorkspace])
    assert.equal(fs.existsSync(workspaceA), false)
    assert.equal(await evaluate('composerMessage().text'), draft.text)
    assert.equal(modelCalls, callsBeforeRejection, 'replacement does not automatically resend')
    await evaluate(`byId('send').click();true`)
    assert.match(await readResult('重选后'), /FIXTURE_ROOT_RENAMED/)
    await workspaceIdle(workspaces.a)
    const recoveredRequests = workspaceRequests.filter(item => item.key === '重选后')
    assert.equal(recoveredRequests.length, 2, 'one user dispatch followed by its tool response')
    assert(recoveredRequests[0].text.includes(mark), 'the original attachment was included in the model request')
    assert.equal(await evaluate(`currentSession().messages.filter(item => item.role === 'user' && JSON.stringify(item.content).includes(${JSON.stringify(draftText)})).length`), 1)

    fs.rmdirSync(extraWorkspace)
    fs.writeFileSync(extraWorkspace, '这不是目录')
    const beforeFileRejection = modelCalls
    assert.deepEqual(await evaluate(`window.fetch('/api/chat', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({
      sessionId:${JSON.stringify(workspaces.a)},text:'非目录工作区',workspacePath:${JSON.stringify(extraWorkspace)} })
    }).then(async r => [r.status, (await r.json()).error])`), [400, 'WORKSPACE_INVALID'])
    assert.equal(modelCalls, beforeFileRejection)
    console.log('Workspace recovery passed: project/recent and concurrent read isolation, missing/file roots, retained draft and attachment, keyboard/theme and explicit remap')

    const attachmentSession = await evaluate(`createSession('', '普通附件会话', 'recent').id`)
    const attachmentName = '活动计划_中文 空格_R2.md'
    const attachmentQuestion = '仅核对附件样本，不修改原件。'
    await selectWorkspaceSession(attachmentSession)
    const dropAttachment = async contents => {
      await evaluate(`(() => {
        const transfer = new DataTransfer()
        transfer.items.add(new File([${JSON.stringify(contents)}], ${JSON.stringify(attachmentName)}, { type: 'text/markdown' }))
        byId('messagesInner').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }))
      })()`)
      return JSON.parse(await wait(() => evaluate(`byId('composerAttachments').querySelector('[data-chat-attachment]')?.dataset.chatAttachment`), 'attachment uploaded'))
    }
    await evaluate(`restoreComposer({ text: ${JSON.stringify(attachmentQuestion)}, images: [] })`)
    const missingAttachment = await dropAttachment('ATTACHMENT_ORIGINAL_R2')
    assert.equal(missingAttachment.name, attachmentName)
    const attachmentDraft = await evaluate('composerMessage().text')
    await selectWorkspaceSession(workspaces.recent)
    assert.equal(await evaluate(`composerMessage().text.includes(${JSON.stringify(missingAttachment.id)})`), false)
    await selectWorkspaceSession(attachmentSession)
    assert.equal(await evaluate('composerMessage().text'), attachmentDraft)
    const attachmentRoot = path.join(home, 'chat-attachments')
    const [scope] = fs.readdirSync(attachmentRoot)
    const storedAttachment = path.join(attachmentRoot, scope, missingAttachment.id)
    fs.renameSync(storedAttachment, storedAttachment + '.missing-for-test')
    const beforeAttachment = modelCalls
    const previousExecution = await evaluate('currentSession().lastExecution || null')
    const attachmentNotice = '.bubble[data-attachment-rejection]'
    await evaluate(`(() => {
      const request = window.fetch
      window.fetch = async function (url, options) {
        const result = await request.apply(this, arguments)
        if (url === '/api/chat' && options?.method === 'POST' && result.status === 404) {
          window.attachmentRejectionResponse = [result.status, (await result.clone().json()).error]
          window.fetch = request
        }
        return result
      }
      byId('send').click()
    })()`)
    const attachmentError = await wait(() => evaluate(`messagesContent().querySelector(${JSON.stringify(attachmentNotice)})?.textContent`), 'missing attachment recovery notice')
    assert.match(attachmentError, /附件不可用.*未发送.*重新添加/)
    assert.deepEqual(await evaluate('window.attachmentRejectionResponse'), [404, 'ATTACHMENT_NOT_FOUND'])
    assert.equal(modelCalls, beforeAttachment, 'the host did not start a model request')
    assert.deepEqual(await evaluate('currentSession().lastExecution || null'), previousExecution)
    assert.equal(await evaluate(`messagesContent().querySelectorAll('.bubble.user').length`), 0)
    assert.equal(await evaluate('composerMessage().text'), attachmentDraft)
    await wait(() => evaluate('sessionStoreSaveTimer === null && !uiStorePush.dirty && !uiStorePush.inFlight'), 'rejected attachment rollback saved')
    const rejectedId = JSON.stringify(attachmentSession)
    const remoteMessages = await evaluate(`window.fetch('/api/ui-store').then(r => r.json()).then(data => data.store.sessions.__recent__.find(s => s.id === ${rejectedId})?.messages)`)
    assert.deepEqual(remoteMessages, [], 'the saved session contains no unaccepted message')
    assert.equal(await evaluate(`window.dsh.readConversation(${rejectedId}).then(data => data?.messages?.length || 0)`), 0)

    await selectWorkspaceSession(workspaces.recent)
    assert.equal(await evaluate(`Boolean(messagesContent().querySelector(${JSON.stringify(attachmentNotice)}))`), false)
    await selectWorkspaceSession(attachmentSession)
    assert.equal(await evaluate(`Boolean(messagesContent().querySelector(${JSON.stringify(attachmentNotice)}))`), true)
    await evaluate(`byId('composerAttachments').querySelector('[data-chat-attachment] button').click();true`)
    const replacement = await dropAttachment('ATTACHMENT_REPLACED_R2')
    assert.notEqual(replacement.id, missingAttachment.id)
    assert.equal(modelCalls, beforeAttachment, 'uploading a replacement does not send')
    const requestIndex = requests.length
    await evaluate(`byId('send').click();true`)
    const recoveredAttachment = await wait(async () => requests[requestIndex], 'replacement model request')
    assert(recoveredAttachment.text.includes('ATTACHMENT_REPLACED_R2') && !recoveredAttachment.text.includes(missingAttachment.id))
    recoveredAttachment.finish()
    await workspaceIdle(attachmentSession)
    assert.equal(modelCalls, beforeAttachment + 1)
    assert.equal(await evaluate(`messagesContent().querySelectorAll('.bubble.user').length`), 1)
    assert.equal(await evaluate(`Boolean(messagesContent().querySelector(${JSON.stringify(attachmentNotice)}))`), false)
    await evaluate(`messagesContent().querySelector('.sent-attachment summary').click();true`)
    await wait(() => evaluate(`messagesContent().querySelector('.sent-attachment-preview')?.textContent.includes('ATTACHMENT_REPLACED_R2')`), 'sent attachment preview')
    const replacementDir = path.join(attachmentRoot, scope, replacement.id)
    fs.renameSync(replacementDir, replacementDir + '.missing-for-test')
    await selectWorkspaceSession(workspaces.recent)
    await selectWorkspaceSession(attachmentSession)
    await evaluate(`messagesContent().querySelector('.sent-attachment summary').click();true`)
    await wait(() => evaluate(`messagesContent().querySelector('.sent-attachment-preview')?.textContent.includes('原件已不可用')`), 'missing original is explained')
    console.log('Attachment recovery and preview passed: rejected draft retained, accepted replacement previewed, missing original explained after switching')

    const ollamaBase = JSON.stringify(modelUrl + '/ollama')
    const useOllama = name => evaluate(`(async () => {
      state.settings = await window.dsh.saveSettings({models:[{id:'mock',name:'mock',baseURL:${ollamaBase},model:${JSON.stringify(name)},apiKey:'test'}]})
      return activeModel().model
    })()`)
    assert.equal(await useOllama('reporting'), 'reporting')
    assert.equal(await evaluate(`(async () => (await window.dsh.listModels({baseURL:${ollamaBase},model:'embedding-in-name',apiKey:'test'})).chatSupported)()`), true)
    const beforeEmbedding = modelCalls
    await evaluate(`setInputContent('向量模型不应收到这条草稿');byId('send').click();true`)
    await wait(() => evaluate(`messagesContent().textContent.includes('当前是向量模型')`), 'embedding rejection')
    assert.equal(await evaluate(`composerMessage().text`), '向量模型不应收到这条草稿')
    assert.equal(modelCalls, beforeEmbedding)
    assert.equal(await evaluate(`messagesContent().querySelectorAll('.bubble.user').length`), 1)
    await evaluate(`setInputContent('');true`)
    assert.equal(await useOllama('mock'), 'mock')
    await evaluate('syncRunningState()')
    const empty = await failedCase('空回复')
    await wait(() => evaluate(failure(empty, '模型达到生成上限')), 'durable empty Ollama reply')
    await evaluate(`${retryButton}.click(); true`)
    await complete(empty)
    assert.equal(await originalCount(empty), 1)
    assert.equal(failureRequests.filter(item => item.kind === '空回复' && item.path === '/api/chat').length, 2)
    const reconnect = await failedCase('503')
    await complete(reconnect)
    assert.equal(await originalCount(reconnect), 1)
    assert.equal(failureRequests.filter(item => item.kind === '503' && item.path === '/api/chat').length, 2)
    console.log('Retry passed: HTTP 500, reload, repeated failure, original attachment and draft, busy/stale guards, native Ollama empty reply and 503 reconnect')

    await evaluate(`selectSession(createSession('', '普通会话入口验收', 'recent').id)`)
    assert.match(await evaluate(`document.querySelector('.chat-empty').textContent`), /普通会话不需要选择项目/)
    const beforeExample = modelCalls
    await driver.click('.chat-empty-actions button')
    assert.match(await evaluate('composerMessage().text'), /可编辑文档/)
    assert.equal(await evaluate('document.activeElement.id'), 'input')
    assert.equal(modelCalls, beforeExample)
    await evaluate('restoreComposer(null)')
    await driver.input('#input', '@')
    await wait(() => evaluate(`document.querySelector('.reference-list')?.textContent.includes(${JSON.stringify(markerFile)})`), 'file reference opens chat folder')
    assert.match(await evaluate(`document.querySelector('[aria-label="选择引用文件"] .workspace-path-full').textContent`), /当前聊天文件夹/)
    assert.ok(await evaluate(`document.querySelector('[aria-label="选择引用文件"] .workspace-path-full').textContent.includes(${JSON.stringify(recentWorkspace)})`))
    await driver.keypress('Escape')
    await evaluate('restoreComposer(null)')
    await driver.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1060, height: 840, deviceScaleFactor: 1, mobile: false })
    await driver.click('#panelToggle')
    await wait(() => evaluate(`byId('app').classList.contains('panel-open') && byId('filePanel').textContent.includes('当前聊天文件夹')`), 'file panel opens chat folder')
    assert.ok(await evaluate(`byId('filePanel').querySelector('.workspace-path-full').textContent.includes(${JSON.stringify(recentWorkspace)})`))
    const readWidths = `({chat:document.querySelector('.main').getBoundingClientRect().width, panel:byId('filePanel').getBoundingClientRect().width, target:window.filePanel._state.width})`
    const settledWidths = () => evaluate(readWidths).then(value => Math.abs(value.panel - value.target) < 1 && value)
    await wait(settledWidths, 'panel opening transition settles')
    const { x, y } = await driver.centerOf('#panelResize')
    await driver.cdp.send('Input.dispatchMouseEvent', {type:'mousePressed', x, y, button:'left', buttons:1, clickCount:1})
    await driver.cdp.send('Input.dispatchMouseEvent', {type:'mouseMoved', x:25, y, button:'left', buttons:1})
    await driver.cdp.send('Input.dispatchMouseEvent', {type:'mouseReleased', x:25, y, button:'left', clickCount:1})
    const widths = await wait(settledWidths, 'panel resize transition settles')
    assert.ok(widths.chat >= 519 && widths.chat <= 521 && widths.panel >= 239, JSON.stringify(widths))
    await driver.click('#panelToggle')
    await driver.cdp.send('Emulation.setDeviceMetricsOverride', { width: 720, height: 840, deviceScaleFactor: 1, mobile: false })
    await driver.click('#openSettings')
    assert.equal(await evaluate('byId("defaultWorkspacePath").textContent'), recentWorkspace)
    assert.equal(await evaluate('getComputedStyle(byId("defaultWorkspacePath")).overflowWrap'), 'anywhere')
    assert.equal(await evaluate('byId("maxIterations").closest("details").open'), false)
    await evaluate('window.dsh.copyText = async text => {window.copiedWorkspace = text}; true')
    await driver.click('#copyDefaultWorkspace')
    assert.equal(await evaluate('window.copiedWorkspace'), recentWorkspace)
    await driver.click('[data-settings-tab="model"]')
    await driver.click('#addOllamaModel')
    const localModel = await wait(() => evaluate(`state.settings.models.find(m=>m.name==='本地 Ollama')`), 'Ollama template saved')
    assert.equal(localModel.baseURL, 'http://127.0.0.1:11434/v1')
    assert.equal(localModel.protocol, 'openai-completions')
    assert.notEqual(localModel.apiKey, 'test')
    await driver.click('#closeSettings')
    console.log('Browser UI: ordinary chat suggestion, workspace reference and sidebar, 520px chat resize limit, full settings path, copied path and saved Ollama template passed')
  } catch (error) {
    console.error(logs.slice(-1500))
    throw error
  } finally {
    await driver.close()
    pausedWorkspaceRead?.response.destroy()
    for (const request of requests) request.response.destroy()
    await new Promise(resolve => model.close(resolve))
    if (service) {
      service.kill()
      await wait(async () => service.exitCode !== null || service.signalCode !== null, 'service shutdown')
    }
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
