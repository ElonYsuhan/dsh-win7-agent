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
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-follow-up-'))
  const driver = new BrowserDriver()
  const requests = []
  const model = http.createServer(async (request, response) => {
    let body = ''
    for await (const part of request) body += part
    const messages = JSON.parse(body).messages.filter(message => message.role === 'user')
    const text = messages[messages.length - 1].content
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const chunk = (content, finishReason = null) => response.write('data: ' + JSON.stringify({
      choices: [{ delta: { content }, finish_reason: finishReason }]
    }) + '\n\n')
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
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({
      workspacePath: home, recentWorkspacePath: home, baseURL: modelUrl + '/v1', model: 'mock', apiKey: 'test', permissionMode: 'workspace'
    }))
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
    await driver.launch(base + '/', { electronPath: process.env.AGENT_ELECTRON || require('electron'), noSandbox: process.env.SMOKE_NO_SANDBOX === '1' })
    const ready = () => evaluate('typeof state !== "undefined" && !!state.settings?.model && !!window.agentUI')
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
    console.log('Composer groups, keyboard focus, actions, 180/280/420px layout and permission switching passed')

    await driver.click('#openSettings')
    assert(await evaluate('byId("followUpStrategy").closest("[data-settings-panel]").dataset.settingsPanel==="general"'))
    assert.equal(await evaluate(`document.querySelector('${followUp} .select-label').textContent`), '排队')
    await driver.click(followUp)
    await driver.click('#followUpStrategy-options > button:nth-child(2)')
    assert(await evaluate('followUpStrategy()==="steer" && localStorage.getItem("dsh-follow-up-strategy")==="steer"'))
    await evaluate('window.followUpReloadProbe = true; setTimeout(() => location.reload(), 0); true')
    await wait(() => evaluate('!window.followUpReloadProbe && typeof state!=="undefined" && !!state.settings?.model'), 'renderer reloaded')
    await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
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
    await evaluate('restoreComposer({text:"甲未发送草稿",images:[]});selectSession(followUpB)')
    await evaluate('restoreComposer({text:"乙未发送草稿",images:[]});selectSession(followUpA)')
    assert.equal(await evaluate('composerMessage().text'), '甲未发送草稿')
    await wait(() => evaluate('messagesContent().textContent.includes("回复前半段")'), 'restored stream')
    await evaluate('restoreComposer({text:"甲队列消息",images:[]});sendMessage()')
    assert.equal(await evaluate('document.querySelectorAll(".composer-toolbar .send-button").length'), 1)
    assert.equal(await evaluate('byId("send").title'), '停止回复')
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
    console.log('Conversation switch, live stream, draft isolation, Ctrl+Enter steering and background queue passed')
  } catch (error) {
    console.error(logs.slice(-1500))
    throw error
  } finally {
    await driver.close()
    for (const request of requests) request.response.destroy()
    await new Promise(resolve => model.close(resolve))
    if (service) {
      service.kill()
      await wait(async () => service.exitCode !== null || service.signalCode !== null, 'service shutdown')
    }
    fs.rmSync(home, { recursive: true, force: true })
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
