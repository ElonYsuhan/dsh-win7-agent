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
      workspacePath: home, recentWorkspacePath: home, baseURL: modelUrl + '/v1', model: 'mock', apiKey: 'test'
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
    const electron = path.join(root, 'node_modules/electron/dist', fs.readFileSync(path.join(root, 'node_modules/electron/path.txt'), 'utf8').trim())
    await driver.launch(base + '/', { electronPath: electron, noSandbox: process.env.SMOKE_NO_SANDBOX === '1' })
    await wait(() => evaluate('typeof state !== "undefined" && !!state.settings?.model && !!window.agentUI'), 'renderer')
    await evaluate('window.followUpA=createSession("","会话甲","recent").id;window.followUpB=createSession("","会话乙","recent").id;selectSession(followUpA)')
    await evaluate('restoreComposer({text:"甲的首条消息",images:[]});void sendMessage();true')
    await wait(async () => requests.length === 1, 'first model request')
    await wait(() => evaluate('messagesContent().textContent.includes("回复前半段")'), 'first stream')
    await evaluate('restoreComposer({text:"甲未发送草稿",images:[]});selectSession(followUpB)')
    await evaluate('restoreComposer({text:"乙未发送草稿",images:[]});selectSession(followUpA)')
    assert.equal(await evaluate('composerMessage().text'), '甲未发送草稿')
    await wait(() => evaluate('messagesContent().textContent.includes("回复前半段")'), 'restored stream')
    await evaluate('byId("followUpStrategy").value="queue";restoreComposer({text:"甲队列消息",images:[]});sendMessage()')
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
