'use strict'
// 隔离服务 + 固定 Electron/Chromium 的真实页面回归，不使用用户 AGENT_HOME。
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const net = require('net')
const { spawn } = require('child_process')
const { BrowserDriver } = require('../src/main/agent/browser-driver')
const root = path.resolve(__dirname, '..')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
function request(base, route, data) {
  return new Promise((resolve, reject) => {
    const body = data === undefined ? null : JSON.stringify(data)
    const req = http.request(base + route, { method: body ? 'POST' : 'GET', headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {} }, res => {
      let text = ''; res.on('data', chunk => { text += chunk }); res.on('end', () => { if (res.statusCode !== 200) reject(Error(res.statusCode + ': ' + text)); else resolve(JSON.parse(text)) })
    })
    req.on('error', reject); req.setTimeout(5000, () => req.destroy(Error('request timeout'))); req.end(body)
  })
}
async function main() {
  const serverSocket = net.createServer()
  await new Promise(resolve => serverSocket.listen(0, '127.0.0.1', resolve))
  const port = serverSocket.address().port
  await new Promise(resolve => serverSocket.close(resolve))
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-workspace-scroll-'))
  const home = path.join(temp, 'home'), chosen = path.join(temp, '自定义工作目录'), fallback = path.join(temp, '浏览器选择目录')
  fs.mkdirSync(chosen); fs.mkdirSync(fallback)
  const server = spawn(process.execPath, [path.join(root, 'server/index.js')], { cwd: root, env: Object.assign({}, process.env, { AGENT_HOME: home, HOST: '127.0.0.1', PORT: String(port), PORT_MAX_ATTEMPTS: '0' }), stdio: ['ignore', 'pipe', 'pipe'] })
  let logs = ''
  server.stdout.on('data', chunk => { logs += chunk }); server.stderr.on('data', chunk => { logs += chunk })
  const base = 'http://127.0.0.1:' + port, driver = new BrowserDriver({})
  const evidence = path.join(root, 'release/validation')
  const evaluate = code => driver.evaluate(code, { awaitPromise: true })
  try {
    let ready = false
    for (let i = 0; i < 80; i++) { try { await request(base, '/api/health'); ready = true; break } catch (_) { await delay(150) } }
    assert(ready, logs)
    const electron = path.join(root, 'node_modules/electron/dist', fs.readFileSync(path.join(root, 'node_modules/electron/path.txt'), 'utf8').trim())
    console.log('server ready; launching Chromium108 with explicit sandboxed test entry')
    const browserEntry = path.join(temp, 'browser.cjs')
    fs.writeFileSync(browserEntry, `const {app,BrowserWindow}=require('electron');let window;app.setPath('userData',process.argv[3]);app.whenReady().then(()=>{window=new BrowserWindow({width:1280,height:850,webPreferences:{nodeIntegration:false,contextIsolation:true,sandbox:true}});window.loadURL(process.argv[2]);});app.on('window-all-closed',()=>app.quit());`)
    const browserEnv = Object.assign({}, process.env)
    delete browserEnv.ELECTRON_RUN_AS_NODE
    driver.child = spawn(process.env.AGENT_BROWSER_EXECUTABLE || electron, [browserEntry, base + '/', path.join(temp, 'browser'), '--remote-debugging-port=0', '--no-first-run'], { env: browserEnv, stdio: ['ignore', 'ignore', 'pipe'] })
    driver.child.stderr.on('data', chunk => { logs += chunk })
    driver.port = await driver.readDebugPort(driver.child.stderr, 20000)
    driver.cdp = await driver.attach(driver.port, base + '/')
    driver.launched = true
    driver.wireCapture()
    console.log('browser attached')
    await driver.wait('#openSettings', 15000)
    for (let i = 0; i < 80; i++) { if (await evaluate('Boolean(state.settings)')) break; await delay(100) }
    await driver.click('#openSettings')
    // 仅替换系统选择器返回值；保存、服务配置和页面交互都走真实链路。
    await evaluate('window.dsh.isDesktop = true; window.dsh.pickFolder = async () => ' + JSON.stringify(chosen))
    await driver.click('#chooseDefaultWorkspace')
    for (let i = 0; i < 50; i++) { if (await evaluate('state.settings.recentWorkspacePath === ' + JSON.stringify(chosen))) break; await delay(100) }
    assert.strictEqual(await evaluate('document.getElementById("defaultWorkspacePath").title'), chosen)
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(home, 'settings.json'))).recentWorkspacePath, chosen)
    await evaluate('window.dsh.pickFolder = async () => ""; await chooseDefaultWorkspace()')
    assert.strictEqual(await evaluate('state.settings.recentWorkspacePath'), chosen)
    await evaluate('window.dsh.isDesktop = false; window.dsh.pickNativeFolder = async () => { throw Error("NO_NATIVE_PICKER") }; await chooseDefaultWorkspace(); await loadDirBrowser(' + JSON.stringify(fallback) + ')')
    await driver.click('#dirBrowserSelect')
    for (let i = 0; i < 50; i++) { if (await evaluate('state.settings.recentWorkspacePath === ' + JSON.stringify(fallback))) break; await delay(100) }
    assert.strictEqual(await evaluate('state.settings.recentWorkspacePath'), fallback)
    await driver.click('#closeSettings')
    await evaluate(`(() => {
      const session = createSession(''); state.currentSessionId = session.id;
      session.messages = Array.from({length: 36}, (_, i) => ({role: i % 2 ? 'assistant' : 'user', content: '滚动验证 ' + i + '\\n这是用于验证滚动条、宽度拖动和回到底部的历史消息。'.repeat(3)}));
      renderMessages(session); scrollToBottom(true);
    })()`)
    await delay(200)
    assert(await evaluate('document.getElementById("scrollToLatest").classList.contains("hidden")'))
    await evaluate('document.getElementById("messages").scrollTop = 150')
    await delay(150)
    assert.strictEqual(await evaluate('document.getElementById("scrollToLatest").classList.contains("hidden")'), false)
    const geometry = await evaluate(`(() => { const m = document.getElementById('messages'), main = document.querySelector('.main'); return {right: m.getBoundingClientRect().right, mainRight: main.getBoundingClientRect().right, scrollbar: getComputedStyle(m, '::-webkit-scrollbar').display, width: getComputedStyle(m, '::-webkit-scrollbar').width, thumb: getComputedStyle(m, '::-webkit-scrollbar-thumb').backgroundColor} })()`)
    assert(Math.abs(geometry.right - geometry.mainRight) < 2, JSON.stringify(geometry))
    assert.strictEqual(geometry.scrollbar, 'block'); assert.strictEqual(geometry.width, '10px')
    assert.notStrictEqual(geometry.thumb, 'rgba(0, 0, 0, 0)')
    console.log('PASS actual Chromium108: picker save/cancel, server-directory fallback, right-edge visible scrollbar, bottom-only button', geometry)
    for (const theme of ['dark', 'light']) {
      await evaluate('document.documentElement.setAttribute("data-theme", ' + JSON.stringify(theme) + ')')
      await delay(100)
      const shot = await driver.screenshot()
      fs.writeFileSync(path.join(evidence, 'workspace-scroll-' + theme + '.png'), Buffer.from(shot, 'base64'))
    }
    const beforeWidth = await evaluate('document.getElementById("messagesInner").getBoundingClientRect().width')
    const handle = await evaluate('(() => {const r = document.getElementById("contentResizeRight").getBoundingClientRect();return {x:r.left + r.width/2,y:r.top+40}})()')
    for (const event of [{type:'mouseMoved', x:handle.x,y:handle.y}, {type:'mousePressed',x:handle.x,y:handle.y,button:'left',clickCount:1}, {type:'mouseMoved',x:handle.x-60,y:handle.y,button:'left',buttons:1}, {type:'mouseReleased',x:handle.x-60,y:handle.y,button:'left',clickCount:1}]) await driver.cdp.send('Input.dispatchMouseEvent', event)
    const afterWidth = await evaluate('document.getElementById("messagesInner").getBoundingClientRect().width')
    assert(afterWidth < beforeWidth - 50, JSON.stringify({beforeWidth, afterWidth}))
    await evaluate('document.getElementById("scrollToLatest").focus()')
    await driver.keypress('Enter')
    await delay(150)
    assert(await evaluate('document.getElementById("scrollToLatest").classList.contains("hidden")'))
    assert(await evaluate('(() => {const m=document.getElementById("messages");return m.scrollHeight-m.clientHeight-m.scrollTop<=24})()'))
    console.log('PASS actual pointer drag, keyboard jump-to-bottom, dark/light screenshots')
    await driver.cdp.send('Emulation.setDeviceMetricsOverride', {width: 480, height: 800, deviceScaleFactor: 1, mobile: false})
    await delay(150)
    assert(await evaluate('document.documentElement.scrollWidth <= innerWidth'))
    await driver.open(base + '/')
    await driver.wait('#openSettings', 15000)
    for (let i = 0; i < 50; i++) { if (await evaluate('Boolean(state.settings)')) break; await delay(100) }
    assert.strictEqual(await evaluate('state.settings.recentWorkspacePath'), fallback)
    console.log('PASS narrow layout and persisted directory after reload; native OS picker and Win7 hardware not exercised')
  } catch (error) {
    console.error('Browser/server diagnostics:', logs.slice(-5000))
    throw error
  } finally {
    await driver.close().catch(() => {})
    server.kill()
    await new Promise(resolve => { if (server.exitCode !== null || server.signalCode !== null) resolve(); else server.once('exit', resolve) })
    fs.rmSync(temp, { recursive: true, force: true })
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
