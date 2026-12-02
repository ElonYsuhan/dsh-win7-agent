'use strict'

// Isolated Chromium 108 UI contract check. Requests below are deterministic
// substitutes. Full Workflow + REST + Python integration is checked separately.
const assert = require('assert')
const fs = require('fs')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')
const { BrowserDriver } = require('../src/main/agent/browser-driver')
const root = path.resolve(__dirname, '..')
const version = require('../src/panel/manifest.json').version

const script = `
import { AgentPanelElement } from '/panel.js'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const assert = (value, message) => { if (!value) throw Error(message) }
const schema = { type: 'object', required: ['plan', 'decision'], properties: {
  plan: { type: 'object', required: ['name', 'count'], properties: {
    name: { type: 'string', title: '名称' }, count: { type: 'integer', minimum: 1 },
    tags: { type: 'array', items: { type: 'string' } }
  } }, decision: { type: 'boolean' }
} }
try {
  const host = document.getElementById('desktop')
  const read = window.workflowForms.render(host, schema, { plan: { name: '<safe>', count: 3, tags: ['one'] }, decision: true })
  assert(read().plan.count === 3 && read().decision === true, 'desktop typed values')
  const requested = window.workflowForms.request(schema, {}, '流程输入')
  document.querySelector('.task-dialog form').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  assert(await requested === null, 'desktop cancel input must not start')

  const panel = new AgentPanelElement()
  document.body.append(panel)
  panel._ready = true
  panel._sessionId = 'fixture-session'
  const calls = []
  panel._request = async (url, options) => {
    calls.push({ url, body: options?.body })
    if (url === '/workflows') return { runs: [{ id: 'first', name: '甲', status: 'waiting' }, { id: 'second', name: '乙', status: 'waiting' }], workflows: [{ id: 'flow', name: '输入流程', revision: 2, nodes: [{ type: 'start', inputSchema: schema }] }] }
    if (url === '/workflows/drafts/flow') return { definition: { id: 'flow', name: '输入流程', revision: 2, nodes: [{ type: 'start', inputSchema: schema }] } }
    if (url === '/workflows/run') return { runId: 'new-run' }
    return {}
  }
  let restored = []
  panel._workflowStarted = value => restored.push(value.runId)
  await panel._restoreWorkflowRuns()
  assert(restored.length === 2 && restored.includes('first') && restored.includes('second'), 'restore all session runs')
  const opened = []
  panel._openWorkflowRun = id => opened.push(id)
  const bubble = panel._workflowSuggestion(JSON.stringify({ suggestion: { workflowId: 'flow', name: '输入流程', revision: 1 } }))
  panel.shadowRoot.querySelector('.panel-messages').append(bubble)
  const button = bubble.querySelector('.panel-ui-button')
  await panel._confirmWorkflowStart(button, { id: 'flow', revision: 1 })
  const inputs = button._inputForm
  inputs.querySelector('[data-schema-field="plan.name"]').value = 'hello'
  inputs.querySelector('[data-schema-field="plan.count"]').value = '5'
  inputs.querySelector('[data-schema-field="plan.tags"]').value = '["a","b"]'
  inputs.querySelector('[data-schema-field="decision"]').value = 'true'
  await panel._confirmWorkflowStart(button, { id: 'flow' })
  await sleep(10)
  const launch = calls.find(call => call.url === '/workflows/run')
  assert(launch.body.inputs.plan.count === 5 && launch.body.inputs.decision === true && launch.body.revision === 2, 'remote typed start inputs')

  const run = { id: 'first', form: document.createElement('section'), waitingKey: 'approve:task', status: document.createElement('p') }
  panel._workflowRuns = [run]
  panel._scheduleWorkflowPoll = () => {}
  const detail = { workflow: { nodes: [{ id: 'approve', type: 'human', inputSchema: schema, interaction: { type: 'approve', rejectAction: 'terminate' } }] },
    processingViews: { approve: { blocks: [{ type: 'reference' }, { type: 'form' }] } },
    interactionViews: { approve: { canReject: true } } }
  const step = { id: 'approve', taskId: 'task', inputData: { plan: { name: '<script>never()</script>', count: 2, tags: ['x'] }, decision: false } }
  panel._renderWorkflowForm(run, detail, step)
  assert(!run.form.querySelector('script') && run.form.querySelector('pre').textContent.includes('<script>'), 'structured reference escaped')
  run.form.querySelector('[data-schema-field="plan.count"]').value = '7'
  run.form.querySelector('[data-schema-field="decision"]').value = 'true'
  run.form.querySelector('.panel-workflow-decisions .panel-ui-button').click()
  await sleep(10)
  const submit = calls.find(call => call.url.endsWith('/submit'))
  assert(submit.body.nodeId === 'approve' && submit.body.taskId === 'task' && submit.body.values.plan.count === 7 && submit.body.values.decision === true, 'remote same-task nested submission')
  panel._workflowRuns = []
  panel.destroy()
  window.__result = { passed: true, userAgent: navigator.userAgent }
} catch (error) { window.__result = { error: error.stack || error.message } }
`

async function launchBrowser(browser, target, temporary) {
  const chromium = process.env.WORKFLOW_UI_BROWSER
  const executable = chromium || process.env.AGENT_NODE16_EXECUTABLE || path.join(root, 'release/.electron-dist/unpacked/win32-x64/electron.exe')
  const runner = path.join(temporary, 'main.cjs')
  fs.writeFileSync(runner, "const {app,BrowserWindow}=require('electron');app.setPath('userData',process.env.WORKFLOW_UI_PROFILE);app.setPath('sessionData',process.env.WORKFLOW_UI_PROFILE);app.disableHardwareAcceleration();let window;app.whenReady().then(()=>{window=new BrowserWindow({show:false,width:1000,height:900,webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false}});window.webContents.on('render-process-gone',(_,details)=>console.error(JSON.stringify(details)));window.loadURL(process.argv[process.argv.length-1]);app.on('window-all-closed',()=>app.quit())}).catch(error=>{console.error(error);app.exit(1)})")
  const env = { ...process.env, WORKFLOW_UI_PROFILE: path.join(temporary, 'profile') }
  fs.mkdirSync(env.WORKFLOW_UI_PROFILE)
  delete env.ELECTRON_RUN_AS_NODE
  const args = chromium ? ['--headless=new', '--disable-gpu', '--no-first-run', '--window-size=1280,1000', '--remote-debugging-port=0', '--user-data-dir=' + env.WORKFLOW_UI_PROFILE, target] : [runner, '--remote-debugging-port=0', '--in-process-gpu', '--user-data-dir=' + env.WORKFLOW_UI_PROFILE, target]
  browser.child = spawn(executable, args, { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
  let browserLog = ''
  browser.child.stderr.on('data', value => { browserLog = (browserLog + value).slice(-4000) })
  browser.port = await browser.readDebugPort(browser.child.stderr, 15000)
  try { browser.cdp = await browser.attach(browser.port, target) } catch (error) {
    const targets = await require('../src/main/agent/cdp-client').httpGetJson('127.0.0.1', browser.port, '/json/list', 4000).catch(cause => cause.message)
    throw new Error(error.message + '\n' + JSON.stringify(targets) + '\n' + browserLog)
  }
  browser.wireCapture()
  browser.launched = true
}

async function main() {
  const server = http.createServer((req, res) => {
    const files = {
      '/panel.js': path.join(root, 'service/panel', version, 'agent-panel.js'),
      '/forms.js': path.join(root, 'src/renderer/workflow-forms.js'),
      '/dialogs.js': path.join(root, 'src/renderer/dialogs.js')
    }
    if (files[req.url]) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      res.end(fs.readFileSync(files[req.url]))
    } else if (req.url === '/run.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      res.end(script)
    } else {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><body><div id="desktop"></div><script src="/forms.js"></script><script src="/dialogs.js"></script><script type="module" src="/run.js"></script></body></html>')
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const browser = new BrowserDriver()
  const cache = path.join(root, '.build-tools')
  fs.mkdirSync(cache, { recursive: true })
  const temporary = fs.mkdtempSync(path.join(cache, 'workflow-structured-ui-'))
  try {
    const target = 'http://127.0.0.1:' + server.address().port
    await launchBrowser(browser, target, temporary)
    let result
    for (let attempt = 0; attempt < 100; attempt++) {
      result = await browser.evaluate('window.__result')
      if (result) break
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert(result, 'Browser UI fixture timed out')
    assert(!result.error, result.error)
    if (!process.env.WORKFLOW_UI_BROWSER) assert(/Chrome\/108\./.test(result.userAgent), result.userAgent)
    console.log('PASS ' + result.userAgent + ': desktop input form/cancel, remote nested JSON, typed input launch, same-task submit and multiple-run restore')
  } finally {
    await browser.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 3 })
  }
}
async function httpJson(origin, route, body, token) {
  return new Promise((resolve, reject) => {
    const request = http.request(origin + route, { method: body === undefined ? 'GET' : 'POST', headers: {
      'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {})
    } }, response => {
      let text = ''
      response.on('data', bytes => { text += bytes })
      response.on('end', () => {
        try { const result = JSON.parse(text); if (response.statusCode >= 400) reject(Error(text)); else resolve(result) }
        catch (error) { reject(error) }
      })
    })
    request.on('error', reject)
    request.end(body === undefined ? undefined : JSON.stringify(body))
  })
}
async function port() {
  const probe = http.createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const value = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  return value
}
async function v2Main() {
  // Exact product UI modules and HTTP handlers; only the LLM and external REST
  // service are deterministic fixtures. No HESYN or Win7 machine is represented.
  const { startFixture, waitFor, inputs } = require('./workflow-external-v2-smoke')
  const { createService } = require('../service')
  const { HostConnector } = require('../src/main/host-connector/client')
  const { hash } = require('../src/main/service/repository')
  const { once } = require('events')
  const temporary = fs.mkdtempSync(path.join(root, '.build-tools/workflow-v2-ui-'))
  const fixture = await startFixture()
  const model = http.createServer((request, response) => {
    request.resume()
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end('data: ' + JSON.stringify({ choices: [{ delta: { content: JSON.stringify({ scenarioVersion: '2.0', project: { projectId: inputs.project_id }, entities: [] }) }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n')
    })
  })
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve))
  const settings = { workspacePath: temporary, baseURL: 'http://127.0.0.1:' + model.address().port + '/v1', apiKey: 'fixture', model: 'fixture' }
  let service, connector, hostServer, desktop, desktopLog = ''
  const browser = new BrowserDriver()
  try {
    const serviceOrigin = 'http://127.0.0.1:' + await port()
    const hostPort = await port(), hostOrigin = 'http://127.0.0.1:' + hostPort
    const user = 'u'.repeat(32), hostToken = 'h'.repeat(32)
    service = await createService({ home: path.join(temporary, 'service'), config: {
      ...fixture.config, publicOrigin: serviceOrigin, host: '127.0.0.1', port: Number(new URL(serviceOrigin).port),
      panelOrigins: [hostOrigin], users: [{ id: 'ui', tokenHash: hash(user), hosts: ['test'] }],
      hosts: [{ id: 'test', tokenHash: hash(hostToken), users: ['ui'], tools: {} }]
    } })
    service.plugins.options.settings.update(settings)
    connector = new HostConnector({ url: serviceOrigin, token: hostToken, home: path.join(temporary, 'host'),
      allowLoopbackHttp: true, getContext: async () => ({}), tools: [] })
    await connector.start()
    const session = await httpJson(serviceOrigin, '/api/v1/sessions', { hostId: 'test', requestId: 'v2-browser-session' }, user)
    const workflows = service.plugins.get('workflows')
    const flow = workflows.saveForSession(require('../examples/workflows/external-v2').createWorkflow(), service.repo.data.sessions[session.sessionId])
    hostServer = http.createServer(async (request, response) => {
      response.setHeader('cache-control', 'no-store')
      if (request.url === '/host.js') {
        response.setHeader('content-type', 'text/javascript; charset=utf-8')
        response.end(`import AgentPanel from ${JSON.stringify(serviceOrigin + '/panel/' + version + '/agent-panel.js')};import {createHostStorage} from ${JSON.stringify(serviceOrigin + '/panel/' + version + '/host-storage.js')};const storage=createHostStorage({databaseName:'workflow-v2-isolated'});
window.mountPanel=async()=>{window.panel=await AgentPanel.mount(document.getElementById('host'),{endpoint:${JSON.stringify(serviceOrigin)},sessionId:${JSON.stringify(session.sessionId)},storage,theme:'dark',auth:{ticket:async()=>{const response=await window.fetch('/ticket');return response.json()}}});return true};try{await window.mountPanel()}catch(error){window.mountError=error.stack};`)
      } else if (request.url === '/ticket') {
        try {
          const ticket = await httpJson(serviceOrigin, '/api/v1/sessions/' + session.sessionId + '/tickets', {}, user)
          response.setHeader('content-type', 'application/json')
          response.end(JSON.stringify({ sessionId: session.sessionId, credential: ticket.credential || ticket.launchCredential }))
        } catch (error) { response.writeHead(500); response.end(JSON.stringify({ error: error.message })) }
      } else {
        response.setHeader('content-type', 'text/html; charset=utf-8')
        response.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><div id="host" style="height:850px"></div><script type="module" src="/host.js"></script></html>')
      }
    })
    await new Promise(resolve => hostServer.listen(hostPort, '127.0.0.1', resolve))
    await launchBrowser(browser, hostOrigin, temporary)
    await waitFor(() => browser.evaluate('!!window.panel?.connected'), 'remote connected')
    const startRemote = async () => {
      await browser.evaluate(`window.panel._workflowSuggestion(${JSON.stringify(JSON.stringify({ suggestion: { workflowId: flow.id, name: flow.name, revision: flow.revision } }))});true`)
      await browser.evaluate(`Array.from(window.panel.shadowRoot.querySelectorAll('.panel-workflow-suggest .panel-ui-button')).pop().click();true`)
      await waitFor(() => browser.evaluate(`!!window.panel.shadowRoot.querySelector('[data-schema-field="requirement"]')`), 'remote start inputs')
      await browser.evaluate(`(()=>{const root=window.panel.shadowRoot;for(const [key,value]of Object.entries(${JSON.stringify(inputs)}))root.querySelector('[data-schema-field="'+key+'"]').value=value;Array.from(root.querySelectorAll('.panel-workflow-suggest .panel-ui-button')).pop().click();return true})()`)
      return waitFor(() => workflows.list().runs.find(run => run.serviceSessionId === session.sessionId && run.status === 'waiting'), 'remote approval')
    }
    await fixture.request('/_test/reset', {})
    const first = await startRemote()
    await waitFor(() => browser.evaluate(`!!window.panel.shadowRoot.querySelector('.panel-workflow-form [data-schema-field="acknowledged"]')`), 'remote Human form')
    assert(await browser.evaluate(`!!window.panel.shadowRoot.querySelector('.panel-workflow-reference pre')?.textContent.includes('scenario_hash')`), 'Frozen plan reference is visible before approval')
    for (const theme of ['dark', 'light']) {
      await browser.evaluate(`window.panel.setTheme(${JSON.stringify(theme)});for(const item of window.panel.shadowRoot.querySelectorAll('.panel-workflow-reference'))item.open=true;window.panel._workflowRuns[0].wrapper.scrollIntoView({block:'start'});true`)
      fs.writeFileSync(path.join(root, '.build-tools/workflow-v2-remote-approval-' + theme + '.png'), Buffer.from(await browser.screenshot(), 'base64'))
    }
    assert(!(await fixture.request('/_test/requests')).requests.some(item => /compile|modules\/build$/.test(item.path)), 'No external writes before Human approval')
    await browser.evaluate(`(()=>{const root=window.panel.shadowRoot;root.querySelector('[data-schema-field="acknowledged"]').value='true';root.querySelector('.panel-workflow-form .panel-workflow-decisions .panel-ui-button').click();return true})()`)
    await waitFor(() => workflows.detail({ id: first.id }).status === 'succeeded', 'remote V2 succeeded')
    await waitFor(() => browser.evaluate(`window.panel.shadowRoot.querySelector('.panel-workflow-run-status').textContent.includes('已完成')`), 'remote outcome rendered')
    assert(await browser.evaluate(`Array.from(window.panel.shadowRoot.querySelectorAll('.panel-workflow-steps pre')).some(pre=>pre.textContent.includes('httpStatus'))`), 'Remote structured REST envelope visible')
    for (const theme of ['dark', 'light']) {
      await browser.evaluate(`window.panel.setTheme(${JSON.stringify(theme)});window.panel._workflowRuns[0].wrapper.scrollIntoView({block:'start'});true`)
      fs.writeFileSync(path.join(root, '.build-tools/workflow-v2-remote-result-' + theme + '.png'), Buffer.from(await browser.screenshot(), 'base64'))
    }
    const second = await startRemote()
    await browser.evaluate(`window.panel.destroy();true`)
    await browser.evaluate('window.mountPanel()', { awaitPromise: true })
    await waitFor(() => browser.evaluate('window.panel.shadowRoot.querySelectorAll(".panel-workflow-run").length===2'), 'restore multiple remote runs')
    await waitFor(() => browser.evaluate(`!!window.panel.shadowRoot.querySelector('.panel-workflow-form .panel-workflow-decisions')`), 'restore live Human task')
    await browser.evaluate(`(()=>{const root=window.panel.shadowRoot,form=Array.from(root.querySelectorAll('.panel-workflow-form')).find(form=>form.querySelector('.panel-workflow-decisions'));form.querySelector('textarea').value='取消本次构建';Array.from(form.querySelectorAll('button')).find(button=>button.textContent==='驳回').click();return true})()`)
    await waitFor(() => workflows.detail({ id: second.id }).status === 'cancelled', 'remote reject terminates')
    await waitFor(() => browser.evaluate(`window.panel._workflowRuns.find(run=>run.id===${JSON.stringify(second.id)})?.status.textContent.includes('已停止')`), 'remote rejection reflected in UI')
    fs.writeFileSync(path.join(root, '.build-tools/workflow-v2-remote.png'), Buffer.from(await browser.screenshot(), 'base64'))
    await browser.evaluate('window.panel.destroy();true')
    console.log('PASS remote Service V2: typed startup, Python, REST, real Human submit, structured result, terminate rejection and multi-run reconnect')

    await fixture.request('/_test/reset', {})
    const desktopOrigin = 'http://127.0.0.1:' + await port(), desktopHome = path.join(temporary, 'desktop')
    fs.mkdirSync(desktopHome)
    fs.writeFileSync(path.join(desktopHome, 'settings.json'), JSON.stringify({ ...settings, workspacePath: desktopHome }))
    const bootstrap = path.join(temporary, 'desktop.cjs')
    fs.writeFileSync(bootstrap, `const pluginModule=require(${JSON.stringify(path.join(root, 'src/main/plugins/plugin-host'))});const Base=pluginModule.PluginHost;pluginModule.PluginHost=class extends Base{constructor(options){super({...options,...${JSON.stringify(fixture.config)}})}};require(${JSON.stringify(path.join(root, 'server/index.js'))});`)
    const env = { ...process.env, AGENT_HOME: desktopHome, HOST: '127.0.0.1', PORT: new URL(desktopOrigin).port, PORT_MAX_ATTEMPTS: '0' }
    desktop = spawn(process.execPath, [bootstrap], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    desktop.stdout.on('data', bytes => { desktopLog = (desktopLog + bytes).slice(-12000) })
    desktop.stderr.on('data', bytes => { desktopLog = (desktopLog + bytes).slice(-12000) })
    await waitFor(async () => { try { return (await httpJson(desktopOrigin, '/api/health')).ok } catch (_) { return false } }, 'desktop server')
    const saved = await httpJson(desktopOrigin, '/api/workflows/save', require('../examples/workflows/external-v2').createWorkflow())
    await browser.open(desktopOrigin)
    await waitFor(() => browser.evaluate('!!window.workflowChat&&!!window.workflowUI&&!!state.settings'), 'desktop modules')
    await browser.evaluate(`window.workflowUI.openDraft(${JSON.stringify(saved.id)})`, { awaitPromise: true })
    await waitFor(() => browser.evaluate('!document.getElementById("workflowSave").disabled'), 'desktop editor ready')
    await browser.evaluate('document.getElementById("workflowSave").click();true')
    await waitFor(async () => (await httpJson(desktopOrigin, '/api/workflows')).workflows[0].revision > saved.revision, 'desktop editor save')
    const reloaded = (await httpJson(desktopOrigin, '/api/workflows')).workflows[0]
    for (const type of ['python', 'ai', 'rest_wait', 'start', 'end']) {
      const entry = saved.nodes.find(node => node.type === type), after = reloaded.nodes.find(node => node.id === entry.id)
      for (const key of ['python', 'ai', 'wait', 'startContext', 'outcome']) if (entry[key] !== undefined) assert.deepStrictEqual(after[key], entry[key], 'Editor preserves ' + key)
    }
    await browser.evaluate(`(async()=>{window.workflowUI.hide();const session=createSession('','V2 桌面验收','recent');await selectSession(session.id);window.workflowChat.decorateToolResult(messagesContent(),'workflow_suggest',${JSON.stringify(JSON.stringify({ suggestion: { workflowId: reloaded.id, name: reloaded.name } }))});document.querySelector('#messages .workflow-start-draft').click();return true})()`, { awaitPromise: true })
    await waitFor(() => browser.evaluate(`!!document.querySelector('.task-dialog [data-schema-field="requirement"]')`), 'desktop Chat startup form')
    await browser.evaluate(`(()=>{for(const[key,value]of Object.entries(${JSON.stringify(inputs)}))document.querySelector('.workflow-input-dialog [data-schema-field="'+key+'"]').value=value;document.querySelector('.workflow-input-dialog button[type=submit]').click();return true})()`)
    await waitFor(() => browser.evaluate(`!!document.querySelector('#messages .workflow-current-task [data-schema-field="acknowledged"]')`), 'desktop Chat Human task')
    assert(await browser.evaluate(`!!document.querySelector('#messages .workflow-processing-reference pre')?.textContent.includes('scenario_hash')`), 'Desktop Chat frozen plan reference')
    fs.writeFileSync(path.join(root, '.build-tools/workflow-v2-desktop-approval.png'), Buffer.from(await browser.screenshot(), 'base64'))
    assert(!(await fixture.request('/_test/requests')).requests.some(item => /compile|modules\/build$/.test(item.path)), 'Desktop has no writes before approval')
    await browser.evaluate(`(()=>{const task=document.querySelector('#messages .workflow-current-task');task.querySelector('[data-schema-field="acknowledged"]').value='true';for(const text of task.querySelectorAll('textarea'))text.value='确认计划';task.parentElement.querySelector('.workflow-task-actions button[type=submit]').click();return true})()`)
    await waitFor(async () => (await httpJson(desktopOrigin, '/api/workflows')).runs[0]?.status === 'succeeded', 'desktop V2 succeeded')
    await waitFor(() => browser.evaluate(`document.querySelector('#messages .workflow-chat-status')?.textContent.includes('已完成')`), 'desktop Chat outcome')
    assert(await browser.evaluate(`Array.from(document.querySelectorAll('#messages .workflow-execution-chat pre')).some(pre=>pre.textContent.includes('httpStatus'))`), 'Desktop Chat structured REST envelope visible')
    fs.writeFileSync(path.join(root, '.build-tools/workflow-v2-desktop.png'), Buffer.from(await browser.screenshot(), 'base64'))
    console.log('PASS desktop Chat V2: editor round-trip, typed startup, Python/REST, Human submission and structured outcome')
  } catch (error) {
    console.error(error.stack)
    console.error(desktopLog.slice(-3000))
    try { console.error('UI errors:', browser.consoleErrors, await browser.evaluate('window.mountError')); fs.writeFileSync(path.join(root, '.build-tools/workflow-v2-failure.png'), Buffer.from(await browser.screenshot(), 'base64')) } catch (_) {}
    throw error
  } finally {
    await browser.close()
    if (desktop && desktop.exitCode === null) { const closed = once(desktop, 'close'); desktop.kill(); await closed }
    if (connector) await connector.close()
    if (service) await service.close()
    if (hostServer) { hostServer.closeAllConnections(); await new Promise(resolve => hostServer.close(resolve)) }
    model.closeAllConnections(); await new Promise(resolve => model.close(resolve))
    await fixture.close()
    fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 3 })
  }
}

module.exports = { launchBrowser }
if (require.main === module) (process.argv.includes('--v2') ? v2Main() : main()).catch(error => { console.error(error); process.exitCode = 1 })
