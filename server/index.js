'use strict'

const http = require('http')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const os = require('os')
const { pickNativeFolder } = require('./native-folder')
const { AgentPool } = require('../src/main/agent/agent-pool')
const { SettingsStore } = require('./settings-store')
const { isWorkspaceDirectory } = require('../src/main/agent/settings')
const { PluginHost } = require('../src/main/plugins/plugin-host')
const { AssetStore } = require('../src/main/agent/asset-store')
const { fetchModelList, probeOllamaChatSupport } = require('../src/main/agent/model-list')
const { handleFileApi, readPublishedHtml } = require('./file-api')
const { handleTerminalApi, teardownAll } = require('./terminal-api')
const { UiStore } = require('./ui-store')
const { writeEvent } = require('./event-stream')
const chatAttachments = require('../src/main/service/chat-attachments')

const not = (value) => value ? false : true
const HOST = process.env.HOST || '0.0.0.0'
const PORT = Number(process.env.PORT) || 8080
// 身份标识：桌面版 Shell 靠它区分"本机的 agent 服务"与"别的程序占了端口"
const SERVICE_ID = 'dsh-agent-service'
const MAX_PORT_ATTEMPTS = Number(process.env.PORT_MAX_ATTEMPTS) || 20
let SERVICE_VERSION = '0.0.0'
try {
  SERVICE_VERSION = require('../package.json').version || SERVICE_VERSION
} catch (error) {}
// 实际监听端口：PORT 被占用时会自动向后顺延，这里保存最终生效值
let currentPort = PORT
const localDesktopLink = HOST === '127.0.0.1' && process.env.DSH_DESKTOP_LOCAL_LINK === '1'
const AGENT_HOME = process.env.AGENT_HOME || path.resolve(process.cwd(), 'data')
const CHAT_ATTACHMENTS = path.join(AGENT_HOME, 'chat-attachments')
const RENDERER_DIR = path.resolve(__dirname, '..', 'src', 'renderer')
const UI_BUILD = require('../src/main/agent/ui-build').uiBuild(RENDERER_DIR)
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  /* 排版层把字体随包内置；MIME 给错的话 Chromium 会拒收字体并静默回落系统字体。 */
  '.woff2': 'font/woff2',
  '.woff': 'font/woff'
}

const settingsStore = new SettingsStore(AGENT_HOME)
const assetStore = new AssetStore(path.join(AGENT_HOME, 'assets'))
settingsStore.sessionRoot = path.join(AGENT_HOME, 'sessions')
/* 渲染层会话/偏好的落盘（ui-store.json）。这是「会话记录跟端口解耦」的那半边：
   localStorage 按 origin 隔离，端口一换就是新空间；服务端这份跟端口无关，
   渲染层加载时以它优先（见 src/renderer/app.js 的 loadSessionStore）。 */
const uiStore = new UiStore(AGENT_HOME)
const sseClients = new Set()
const pendingApprovals = new Map()
const pluginHost = new PluginHost({
  workspaceRoot: settingsStore.data.workspacePath,
  settings: settingsStore,
  enableAgentService: true
})
pluginHost.loadBuiltins()
pluginHost.loadFromDirectory(path.join(AGENT_HOME, 'plugins'))
/* 一条会话一台 worker（见 src/main/agent/agent-pool.js）。
   以前这里是单个 agent 实例 + 全局 running，第二个会话发消息就被 BUSY 顶回去。 */
const pool = new AgentPool({
  settings: settingsStore,
  emit: (event) => broadcast(event),
  approve: requestApproval,
  sessionRoot: path.join(AGENT_HOME, 'sessions'),
  pluginHost,
  assetStore
})

/* 插件存储变更（如成长包 remember/install）经事件总线广播到 SSE，
   渲染层按插件 id 分发给 connection.onEvent 回调，卡片数量即时刷新。 */
pluginHost.events.on('plugin:client-event', (event) => {
  if (!event || !event.plugin) return
  broadcast({ type: 'plugin:client-event', plugin: event.plugin, payload: event.payload || null })
})

function json(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store'
  })
  response.end(body)
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = '', bytes = 0
    request.setEncoding('utf8')
    request.on('data', (chunk) => {
      bytes += Buffer.byteLength(chunk, 'utf8')
      body += chunk
      if (bytes > 1024 * 1024) {
        request.destroy()
        reject(new Error('BODY_TOO_LARGE'))
      }
    })
    request.on('end', () => {
      if (body === '') return resolve({})
      try {
        resolve(JSON.parse(body))
      } catch (error) {
        reject(new Error('BAD_JSON'))
      }
    })
    request.on('error', reject)
  })
}

/* 带 limit 的 readBody：ui-store 的 PUT 会带整份会话记录（思考过程 HTML 是大头，
   可到几 MB），卡 1MB 的 readBody 会把它劈成 413。其余小请求照旧走 readBody。 */
function readBodyLimit(request, limit) {
  return new Promise((resolve, reject) => {
    let body = '', bytes = 0
    request.setEncoding('utf8')
    request.on('data', (chunk) => {
      bytes += Buffer.byteLength(chunk, 'utf8')
      body += chunk
      if (bytes > limit) {
        request.destroy()
        reject(new Error('BODY_TOO_LARGE'))
      }
    })
    request.on('end', () => {
      if (body === '') return resolve({})
      try {
        resolve(JSON.parse(body))
      } catch (error) {
        reject(new Error('BAD_JSON'))
      }
    })
    request.on('error', reject)
  })
}

function isLoopbackAddress(address) {
  const value = String(address || '')
  if (value === '127.0.0.1' || value === '::1') return true
  if (value.startsWith('127.')) return true
  if (value.startsWith('::ffff:127.')) return true
  return false
}

let shuttingDown = false
async function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  clearPendingApprovals()
  try { await pluginHost.get('agentService').request('stop') } catch (error) {}
  try { await pluginHost.get('tasks').close() } catch (error) {}
  try { await pool.dispose() } catch (error) {}
  try { await pluginHost.dispose() } catch (error) {}
  try { teardownAll() } catch (error) {}
  try { clearPendingApprovals() } catch (error) {}
  try { await uiStore.flush() } catch (error) {}
  try {
    for (const client of sseClients) {
      try { client.end() } catch (error) {}
    }
    sseClients.clear()
  } catch (error) {}
  const done = () => process.exit(0)
  try {
    if (server) {
      server.close(done)
      setTimeout(done, 1500)
      return
    }
  } catch (error) {}
  done()
}

function broadcast(event) {
  if (Array.isArray(event.messages)) event = { ...event, messages: chatAttachments.displayMessages(event.messages) }
  if (event.type === 'user') event = { ...event, text: chatAttachments.displayText(event.text) }
  const payload = 'data: ' + JSON.stringify(event) + '\n\n'
  for (const client of sseClients) {
    if (!writeEvent(client, payload)) sseClients.delete(client)
  }
}

/* 审批请求也带 sessionId：弹窗答复要回到发起它的那台 worker。
   没有这个戳，两条会话同时要授权时就分不清是谁在等。 */
function requestApproval(approvalRequest, sessionId, signal) {
  if (signal?.aborted) return Promise.resolve(false)
  const id = crypto.randomUUID()
  const owner = sessionId ? String(sessionId) : ''
  const event = { type: 'approval', id, request: approvalRequest, sessionId: owner || undefined }
  return new Promise((resolve) => {
    const finish = (value, reason) => {
      if (!pendingApprovals.delete(id)) return
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      resolve(value)
      if (reason) broadcast({ ...event, [reason]: true })
    }
    const abort = () => finish(false, 'cancelled')
    const timer = setTimeout(() => finish(false, 'expired'), 300000)
    pendingApprovals.set(id, { resolve: finish })
    signal?.addEventListener('abort', abort, { once: true })
    broadcast(event)
  })
}

/* 急停复位：abort 全部 + 把 running 复位，并把每条在跑的会话都结算一条 finished
   （渲染层靠它把「发送中」收回去）。 */
async function forceResetAgent() {
  await pool.reset()
  clearPendingApprovals()
}

function clearPendingApprovals() {
  for (const pending of pendingApprovals.values()) pending.resolve(false)
}

function stateValue() {
  return {
    settings: settingsStore.all(),
    workspacePath: pool.getWorkspace(),
    running: pool.runningCount() > 0,
    runningSessions: pool.runningSessions(),
    maxConcurrentRuns: pool.maxConcurrentRuns,
    plugins: pluginHost.listPlugins(),
    tools: pluginHost.listTools(),
    executions: pool.executionStates(),
    skills: pluginHost.requireService('skillLibrary').list(),
    mcp: pluginHost.get('mcp') ? pluginHost.get('mcp').status() : { servers: [], connected: 0, tools: 0 },
    runtime: pluginHost.runtimeInfo()
  }
}

function safeStaticPath(pathname) {
  let decoded = pathname
  try {
    decoded = decodeURIComponent(pathname)
  } catch (error) {
    return null
  }
  const target = path.resolve(RENDERER_DIR, '.' + decoded)
  if (target !== RENDERER_DIR && not(target.startsWith(RENDERER_DIR + path.sep))) return null
  return target
}

const codeIntegrity = fs.existsSync(path.join(__dirname, '..', 'source-loader.js')) ? require('../source-loader') : null
const documentPreviewTrialRequested = !codeIntegrity && !process.versions.electron && HOST === '127.0.0.1' && PORT === 18787 && MAX_PORT_ATTEMPTS === 1 && process.env.DSH_DOCUMENT_PREVIEW_TRIAL === '1'
let documentPreviewTrial
if (documentPreviewTrialRequested) {
  try { documentPreviewTrial = require('../.claude/document-preview-trial.cjs') } catch (error) {
    console.warn('[document-preview-trial] unavailable:', error.code || error.name)
  }
}
function serveStatic(request, response, pathname) {
  const target = safeStaticPath(pathname === '/' ? '/index.html' : pathname)
  if (not(target)) {
    json(response, 403, { error: 'FORBIDDEN' })
    return
  }
  fs.readFile(target, (error, buffer) => {
    if (error) {
      json(response, 404, { error: 'NOT_FOUND' })
      return
    }
    try { if (codeIntegrity && /\.(?:js|html|css)$/.test(target)) codeIntegrity.verifyFile(target, buffer) } catch (_) { json(response, 503, { error: '程序文件校验失败，请重新安装可信程序包' }); return }
    const type = MIME[path.extname(target).toLowerCase()] || 'application/octet-stream'
    if (pathname === '/document-preview-frame.html') {
      response.setHeader('X-Frame-Options', 'SAMEORIGIN')
      response.setHeader('Content-Security-Policy', "frame-ancestors 'self'; sandbox allow-scripts; base-uri 'none'; form-action 'none'")
    }
    response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
    response.end(documentPreviewTrial ? documentPreviewTrial.inject(request, pathname, buffer) : buffer)
  })
}

function startLocalAgentService() {
  if (!localDesktopLink || !pluginHost.requireService('licensing').status().allowed) return
  void pluginHost.requireService('agentService').request('start').catch(error => {
    console.error('[Agent Service] 本机连接启动失败:', error.message)
  })
}

async function handleApi(request, response, url) {
  if (url.pathname.startsWith('/api/licensing/')) {
    if (!isLoopbackAddress(request.socket && request.socket.remoteAddress)) { json(response,403,{error:'FORBIDDEN'}); return true }
    let licenseHost;try{licenseHost=new URL('http://'+request.headers.host).hostname.replace(/^\[|\]$/g,'')}catch(_){json(response,403,{error:'FORBIDDEN_HOST'});return true}
    if(licenseHost!=='localhost'&&!isLoopbackAddress(licenseHost)){json(response,403,{error:'FORBIDDEN_HOST'});return true}
    const origin=request.headers.origin
    if(origin && origin!=='http://'+request.headers.host && origin!=='https://'+request.headers.host){json(response,403,{error:'FORBIDDEN_ORIGIN'});return true}
    const service=pluginHost.requireService('licensing'),action=url.pathname.slice('/api/licensing/'.length)
    if(request.method==='GET' && ['status','request'].includes(action)){json(response,200,service[action]());return true}
    if(request.method==='POST' && ['activate','trial'].includes(action)){
      if(!String(request.headers['content-type']||'').startsWith('application/json')){json(response,415,{error:'JSON_REQUIRED'});return true}
      try{const data=await readBodyLimit(request,96*1024);const result=action==='trial'?service.startTrial():service.activate(data||{});startLocalAgentService();json(response,200,result)}catch(error){json(response,400,{error:error.message})}return true
    }
    json(response,404,{error:'LICENSE_ACTION_INVALID'});return true
  }
  const safe=['/api/ui-store','/api/stop','/api/reset','/api/shutdown','/api/tasks/stop','/api/workflows/stop','/api/workflows/pause','/api/workflows/cancelDesign','/api/term/kill']
  if(!['GET','HEAD'].includes(request.method)&&!safe.includes(url.pathname))pluginHost.requireService('licensing').assert('all')
  if (url.pathname === '/api/preview-share' && request.method === 'POST') {
    const host = request.headers.host
    const localHosts = ['127.0.0.1', 'localhost', '[::1]'].map(name => name + (currentPort === 80 ? '' : ':' + currentPort))
    if (!isLoopbackAddress(request.socket.remoteAddress) || !localHosts.includes(host) || request.headers.origin !== 'http://' + host) {
      json(response, 403, { error: 'FORBIDDEN_ORIGIN' })
      return true
    }
    if (!/^application\/json(?:\s*;|$)/i.test(String(request.headers['content-type'] || ''))) { json(response, 415, { error: 'JSON_REQUIRED' }); return true }
    response.setHeader('Cache-Control', 'no-store')
    try {
      const input = await readBodyLimit(request, 2 * 1024 * 1024)
      json(response, 200, await pluginHost.requireService('previewShare').request(input))
    } catch (error) { json(response, 400, { error: error.message }) }
    return true
  }
  if (url.pathname === '/api/agent-service' && request.method === 'POST') {
    if (!isLoopbackAddress(request.socket && request.socket.remoteAddress)) { json(response, 403, { error: 'FORBIDDEN' }); return true }
    let host
    try { host = new URL('http://' + request.headers.host).hostname.replace(/^\[|\]$/g, '') } catch (_) { host = '' }
    if (host !== 'localhost' && !isLoopbackAddress(host)) { json(response, 403, { error: 'FORBIDDEN_HOST' }); return true }
    if (!String(request.headers['content-type'] || '').startsWith('application/json')) { json(response, 415, { error: 'JSON_REQUIRED' }); return true }
    try {
      const body = await readBodyLimit(request, 1024)
      json(response, 200, await pluginHost.requireService('agentService').request(body && body.action))
    } catch (error) { json(response, 400, { error: error.message }) }
    return true
  }
  if (await require('./extension-api').handleExtensionApi(request,response,url,{extensions:pluginHost.get('extensions'),json,readBodyLimit}))return true
  if (await require('./task-api').handleTaskApi(request, response, url, { tasks: pluginHost.get('tasks'), json, readBody })) return true
  if (await require('./workflow-api').handleWorkflowApi(request,response,url,{workflows:pluginHost.get('workflows'),json,readBody,emit:broadcast}))return true
  if (await require('./knowledge-api').handleKnowledgeApi(request, response, url, { isRunning: id => pool.isRunning(id), projects: () => settingsStore.all().projects || [], knowledge: pluginHost.get('knowledge'), json, readBody, workspace: () => pool.getWorkspace() })) return true
  if (await require('./memory-api').handleMemoryApi(request, response, url, { memory: pluginHost.get('memoryStore'), json, readBody, workspace: () => pool.getWorkspace() })) return true
  if (await require('./mcp-api').handleMcpApi(request, response, url, { mcp: pluginHost.get('mcp'), json, readBody })) return true
  if (url.pathname === '/api/health' && request.method === 'GET') {
    json(response, 200, {
      ok: true,
      app: SERVICE_ID,
      version: SERVICE_VERSION,
      uiBuild: UI_BUILD,
      agentHome: path.resolve(AGENT_HOME),
      pid: process.pid,
      port: currentPort,
      workspacePath: pool.getWorkspace()
    })
    return true
  }
  if (url.pathname === '/api/shutdown' && request.method === 'POST') {
    // 只接受本机回环调用：局域网其他机器不允许关掉服务
    if (not(isLoopbackAddress(request.socket && request.socket.remoteAddress))) {
      json(response, 403, { error: 'FORBIDDEN' })
      return true
    }
    json(response, 200, { ok: true })
    setTimeout(() => shutdown(), 80)
    return true
  }
  if (url.pathname === '/api/state' && request.method === 'GET') {
    json(response, 200, stateValue())
    return true
  }
  /* 渲染层会话/偏好 storage（见 server/ui-store.js 顶部说明）。
     GET = 整份读；PUT = 合并写（渲染层已做 in-flight 合并，这里照单全收）。
     只认本机回环：这份 store 等于用户的全部聊天记录，不该被局域网另一台机器读写。 */
  if (url.pathname === '/api/ui-store' && request.method === 'GET') {
    if (not(isLoopbackAddress(request.socket && request.socket.remoteAddress))) {
      json(response, 403, { error: 'FORBIDDEN' })
      return true
    }
    json(response, 200, { ok: true, store: uiStore.snapshot() })
    return true
  }
  if (url.pathname === '/api/ui-store' && (request.method === 'PUT' || request.method === 'POST')) {
    if (not(isLoopbackAddress(request.socket && request.socket.remoteAddress))) {
      json(response, 403, { error: 'FORBIDDEN' })
      return true
    }
    try {
      const body = await readBodyLimit(request, 40 * 1024 * 1024)
      const saved = await uiStore.save(body)
      json(response, 200, { ok: true, updatedAt: saved.updatedAt })
    } catch (error) {
      const message = String((error && error.message) || error)
      if (message === 'BODY_TOO_LARGE' || message.indexOf('STORE_TOO_LARGE') === 0) {
        json(response, 413, { error: 'STORE_TOO_LARGE' })
      } else if (message === 'BAD_JSON') {
        json(response, 400, { error: 'BAD_JSON' })
      } else {
        json(response, 500, { error: 'STORE_WRITE_FAILED: ' + message })
      }
    }
    return true
  }
  if (url.pathname === '/api/events' && request.method === 'GET') {
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive'
    })
    response.write(': connected\n\n')
    sseClients.add(response)
    broadcast({ type: 'status', text: 'connected' })
    response.on('close', () => sseClients.delete(response))
    response.on('error', () => sseClients.delete(response))
    return true
  }
  if (url.pathname === '/api/settings' && request.method === 'POST') {
    const body = await readBody(request)
    const has = (key) => Object.prototype.hasOwnProperty.call(body || {}, key)
    const next = settingsStore.update(body)
    /* 只有插件启停相关字段才需要重配插件。原来每次保存（包括只改 currentProjectId / theme /
       模型参数）都会 await pluginHost.configure()，而它内部还要 settle 整棵 fiber 树，
       实测一次 POST 从 ~10ms 涨到 ~200ms；侧边栏点项目展开走的就是这条链路，手一按就等两百毫秒。 */
    if (has('disabledPlugins')) await pluginHost.configure()
    if (has('mcpServers') || has('disabledBuiltinMcp')) {
      if (!has('disabledPlugins')) await pluginHost.configure()
      try { await pluginHost.get('mcp').reload() } catch (error) { console.error('[mcp] reload failed:', error.message) }
    }
    /* setWorkspace 内部还会再 settings.update 一次（多写一遍盘），所以只在真改了工作区时调。 */
    if (has('workspacePath') && next.workspacePath) {
      pool.setWorkspace(next.workspacePath)
    }
    json(response, 200, next)
    return true
  }
  if (url.pathname === '/api/fs/pick-native' && request.method === 'POST') {
    const selected = await pickNativeFolder()
    json(response, 200, selected)
    return true
  }
  /* 文件预览（右侧面板）：列树 / 元信息 / 原始字节。只读，且只认「关联的工作区目录」。
     放在 /api/fs/list 前面，但两者路径不冲突，顺序无所谓 —— 单独一个模块是为了别把这里撑爆。 */
  if (await handleFileApi(url, request, response, { json, settingsStore, workspaceLayouts: pluginHost.get('workspaceLayouts') })) return true
  /* 终端（三期）：spawn + 管道 + SSE，见 terminal-api.js。关面板不杀会话，历史保在这边。 */
  if (await handleTerminalApi({ url, request, response, json, readBody })) return true
  if (url.pathname === '/api/fs/list' && request.method === 'GET') {
    const requested = path.resolve(url.searchParams.get('path') || os.homedir())
    const allowParent = url.searchParams.get('allowParent') === '1'
    for (let target = requested; ; target = path.dirname(target)) {
      const parent = path.dirname(target) === target ? null : path.dirname(target)
      try {
        const entries = await fs.promises.readdir(target, { withFileTypes: true })
        const dirs = entries
          .filter((entry) => entry.isDirectory())
          .map((entry) => ({ name: entry.name, path: path.join(target, entry.name) }))
          .sort((left, right) => left.name.localeCompare(right.name))
        json(response, 200, { path: target, parent, dirs, ...(target === requested ? {} : { unavailablePath: requested }) })
        break
      } catch (error) {
        if (allowParent && parent && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) continue
        json(response, 400, { error: 'DIR_LIST_FAILED: ' + error.message })
        break
      }
    }
    return true
  }
  if (url.pathname === '/api/fs/mkdir' && request.method === 'POST') {
    const body = await readBody(request)
    const parent = path.resolve(String(body.path || os.homedir()))
    const name = String(body.name || '').trim()
    if (name === '') {
      json(response, 400, { error: 'FOLDER_NAME_REQUIRED' })
      return true
    }
    const target = path.resolve(parent, name)
    if (path.dirname(target) !== parent) {
      json(response, 400, { error: 'INVALID_FOLDER_NAME' })
      return true
    }
    try {
      await fs.promises.mkdir(target)
    } catch (error) {
      if (error.code !== 'EEXIST' || !isWorkspaceDirectory(target)) {
        json(response, 400, { error: 'MKDIR_FAILED: ' + error.message })
        return true
      }
    }
    json(response, 200, { path: target })
    return true
  }
  if (url.pathname === '/api/workspace' && request.method === 'POST') {
    const body = await readBody(request)
    const workspacePath = String(body.path || '').trim()
    if (workspacePath === '') {
      json(response, 400, { error: 'WORKSPACE_REQUIRED' })
      return true
    }
    await fs.promises.mkdir(path.resolve(workspacePath), { recursive: true })
    settingsStore.update({ workspacePath })
    pool.setWorkspace(workspacePath)
    pool.clear()
    broadcast({ type: 'workspace', path: workspacePath })
    json(response, 200, stateValue())
    return true
  }
  if (url.pathname === '/api/models' && request.method === 'POST') {
    const body = await readBody(request)
    try {
      if (typeof body.model === 'string') json(response, 200, { chatSupported: await probeOllamaChatSupport(body.baseURL, body.apiKey, body.model) })
      else json(response, 200, { models: await fetchModelList(body.baseURL, body.apiKey) })
    } catch (error) {
      json(response, 400, { error: 'MODEL_LIST_FAILED: ' + error.message })
    }
    return true
  }
  if (url.pathname === '/api/assets' && request.method === 'POST') {
    const body = await readBody(request)
    try {
      const sessionDir = body.sessionId ? pool.sessionDir(body.sessionId) : ''
      json(response, 200, assetStore.saveDataUrl(body.dataUrl, {
        name: body.name,
        mime: body.mime,
        sessionDir
      }))
    } catch (error) {
      json(response, 400, { error: 'ASSET_SAVE_FAILED: ' + error.message })
    }
    return true
  }
  if (url.pathname.indexOf('/api/assets/') === 0 && request.method === 'GET') {
    const id = decodeURIComponent(url.pathname.slice('/api/assets/'.length))
    try {
      const asset = assetStore.get(id)
      response.writeHead(200, { 'content-type': asset.mime, 'content-length': asset.buffer.length, 'cache-control': 'no-store' })
      response.end(asset.buffer)
    } catch (error) {
      json(response, 404, { error: 'ASSET_NOT_FOUND' })
    }
    return true
  }
  if (['/api/generative-ui/read', '/api/generative-ui/change', '/api/generative-ui/action'].includes(url.pathname) && request.method === 'POST') {
    if (!isLoopbackAddress(request.socket && request.socket.remoteAddress)) { json(response, 403, { error: 'FORBIDDEN' }); return true }
    if (!String(request.headers['content-type'] || '').startsWith('application/json')) { json(response, 415, { error: 'JSON_REQUIRED' }); return true }
    try {
      const body = await readBodyLimit(request, 16 * 1024)
      const service = pluginHost.requireService('generativeUi')
      const method = { read: 'read', change: 'change', action: 'dispatch' }[url.pathname.split('/').pop()]
      const { capabilities, ...action } = body
      const value = method === 'dispatch' ? service.dispatch(pool, action, capabilities) : service[method](pool, body)
      json(response, method === 'dispatch' && value.started ? 202 : 200, value)
    } catch (error) { json(response, /CONFLICT|BUSY|REUSED/.test(error.message) ? 409 : 400, { error: error.message }) }
    return true
  }
  if (url.pathname === '/api/chat/attachments' && request.method === 'POST') {
    if (!isLoopbackAddress(request.socket.remoteAddress)) { json(response, 403, { error: 'FORBIDDEN' }); return true }
    try {
      const bytes = await chatAttachments.readUpload(request)
      json(response, 201, await chatAttachments.upload(CHAT_ATTACHMENTS, 'desktop', url.searchParams.get('name'), bytes))
    } catch (error) { json(response, error.status || 500, { error: error.status ? error.message : 'ATTACHMENT_UPLOAD_FAILED' }) }
    return true
  }
  const download = /^\/api\/chat\/attachments\/([0-9a-f-]{36})$/.exec(url.pathname)
  if (download && request.method === 'GET') {
    if (!isLoopbackAddress(request.socket.remoteAddress)) { json(response, 403, { error: 'FORBIDDEN' }); return true }
    try {
      if (url.searchParams.get('preview') === '1') {
        json(response, 200, await chatAttachments.readText(CHAT_ATTACHMENTS, 'desktop', download[1]))
        return true
      }
      const attachment = await chatAttachments.file(CHAT_ATTACHMENTS, 'desktop', download[1])
      if (url.searchParams.get('native') === '1') {
        json(response, 200, { path: attachment.path })
        return true
      }
      const stat = await fs.promises.stat(attachment.path)
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': stat.size, 'cache-control': 'no-store', 'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(attachment.name) })
      const input = fs.createReadStream(attachment.path)
      input.on('error', () => response.destroy())
      response.on('close', () => input.destroy())
      input.pipe(response)
    } catch (error) { json(response, error.status || 500, { error: error.status ? error.message : 'ATTACHMENT_DOWNLOAD_FAILED' }) }
    return true
  }
  if (request.method === 'POST' && url.pathname === '/api/chat/published-html') {
    if (!isLoopbackAddress(request.socket?.remoteAddress)) { json(response, 403, { error: 'FORBIDDEN' }); return true }
    if (!String(request.headers['content-type'] || '').startsWith('application/json')) { json(response, 415, { error: 'JSON_REQUIRED' }); return true }
    const controller = new AbortController()
    const cancel = () => controller.abort()
    response.once('close', cancel)
    try {
      const body = await readBodyLimit(request, 2048)
      const bytes = await readPublishedHtml(settingsStore, uiStore, id => pool.conversation(id), body, controller.signal)
      if (!controller.signal.aborted) {
        response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length, 'cache-control': 'no-store' })
        response.end(bytes)
      }
    } catch (_) {
      if (!controller.signal.aborted) json(response, 404, { error: 'PUBLISHED_HTML_UNAVAILABLE' })
    } finally { response.removeListener('close', cancel) }
    return true
  }
  if (request.method === 'POST' && ['/api/chat/conversation', '/api/chat/steer'].includes(url.pathname)) {
    const body = await readBodyLimit(request, 128 * 1024)
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const value = url.pathname.endsWith('/steer')
      ? { accepted: Boolean(sessionId) && pool.steer(sessionId, body.text) }
      : sessionId ? pool.conversation(sessionId) : null
    json(response, 200, value && Array.isArray(value.messages) ? { ...value, messages: chatAttachments.displayMessages(value.messages) } : value)
    return true
  }
  if (url.pathname === '/api/chat' && request.method === 'POST') {
    // Chat carries history and image attachments; keep small-control APIs at 1 MB.
    const body = await readBodyLimit(request, 40 * 1024 * 1024)
    /* sessionId = 这条消息属于哪条会话（渲染层每条会话有自己的 id）。
       没带就退化成 'default' 那台 worker —— 老客户端行为不变。 */
    const sessionId = String(body.sessionId || '')
    const text = String(body.text || '')
    const history = Array.isArray(body.history) ? body.history : undefined
    const images = Array.isArray(body.images) ? body.images : []
    const memory = body.memory && typeof body.memory === 'object' ? body.memory : undefined
    const rewrite = body.rewriteTurnId !== undefined
    const retryTurnId = rewrite ? body.rewriteTurnId : body.retryTurnId
    if (retryTurnId !== undefined && (!sessionId || typeof retryTurnId !== 'string' || !retryTurnId || retryTurnId.length > 128 ||
      (rewrite && body.retryTurnId !== undefined) || ['text', 'history', 'images', 'memory'].some(key => body[key] !== undefined))) {
      json(response, 400, { error: rewrite ? 'TURN_REWRITE_INVALID' : 'TURN_RETRY_INVALID' })
      return true
    }
    /* 只发图片不写字是合法输入（用户报过 400）：没有文字、也没有图片才算空。 */
    if (retryTurnId === undefined && text.trim() === '' && images.length === 0) {
      json(response, 400, { error: 'TEXT_REQUIRED' })
      return true
    }
    /* 并发：同一条会话重入 = 409（它在跑，这条得排队等它）；
       整个池满了 = 503（可调大设置里的并发上限）。
       以前是一刀切 409 BUSY —— 单实例时代只有「忙」这一种状态。 */
    if (pool.isRunning(sessionId)) {
      json(response, 409, { error: 'SESSION_BUSY' })
      return true
    }
    if (pool.isFull()) {
      json(response, 503, { error: 'POOL_BUSY', maxConcurrentRuns: pool.maxConcurrentRuns })
      return true
    }
    let uiCapabilities
    try { uiCapabilities = require('../src/main/contracts/generative-ui').negotiate(body.uiCapabilities) } catch (error) { json(response, 400, { error: error.message }); return true }
    let workspacePath = body.workspacePath
    if (workspacePath !== undefined) {
      if (typeof workspacePath !== 'string' || workspacePath.length > 4096) { json(response, 400, { error: 'WORKSPACE_INVALID' }); return true }
      if (workspacePath) {
        const resolved = path.resolve(workspacePath), data = settingsStore.all()
        const allowed = [data.workspacePath, data.recentWorkspacePath, ...(data.projects || []).flatMap(project => project.folders || [])].filter(Boolean).map(item => path.resolve(item))
        if (!allowed.includes(resolved) || !isWorkspaceDirectory(resolved)) { json(response, 400, { error: 'WORKSPACE_INVALID' }); return true }
        workspacePath = resolved
      }
    }
    let modelText
    if (retryTurnId === undefined) {
      try { modelText = await chatAttachments.modelText(CHAT_ATTACHMENTS, 'desktop', text) }
      catch (error) { json(response, error.status || 500, { error: error.status ? error.message : 'ATTACHMENT_READ_FAILED' }); return true }
    }
    const retry = retryTurnId === undefined ? undefined : { turnId: retryTurnId, requestId: crypto.randomUUID(), ...(rewrite ? { kind: 'rewrite' } : {}) }
    pool.run(sessionId, modelText, history, images.length > 0 ? images : undefined, memory, undefined, undefined, undefined, uiCapabilities, workspacePath, retry)
      .catch((error) => broadcast(pool.tag(sessionId, { type: 'error', message: error.message, ...(retry ? { rejectedRetry: retry.requestId } : {}) })))
    json(response, 202, { ok: true, sessionId: sessionId, ...(retry ? { retryRequestId: retry.requestId } : {}) })
    return true
  }
  if (url.pathname === '/api/stop' && request.method === 'POST') {
    const body = await readBody(request)
    /* 带 sessionId = 只停这条会话；不带 = 全停（老客户端 / 全局急停） */
    pool.abort(body && body.sessionId)
    json(response, 200, { ok: true })
    return true
  }
  if (url.pathname === '/api/reset' && request.method === 'POST') {
    const body = await readBody(request)
    /* 带 sessionId 只复位那一条会话；不带就是全局急停（老客户端行为） */
    await pool.reset(body && body.sessionId)
    clearPendingApprovals()
    json(response, 200, { ok: true })
    return true
  }
  if (url.pathname === '/api/clear' && request.method === 'POST') {
    const body = await readBody(request)
    pool.clear(body && body.sessionId)
    json(response, 200, { ok: true })
    return true
  }
  if (url.pathname === '/api/approve' && request.method === 'POST') {
    const body = await readBody(request)
    const pending = pendingApprovals.get(String(body.id || ''))
    if (not(pending)) {
      json(response, 404, { error: 'APPROVAL_NOT_FOUND' })
      return true
    }
    pending.resolve(body.approved === true)
    json(response, 200, { ok: true })
    return true
  }
  return false
}

let server = null
let listenAttempts = 0

function createServer() {
  return http.createServer(async (request, response) => {
    try {
      if (documentPreviewTrial && documentPreviewTrial.fixture(request, response)) return
      // A browser on another site must not use this local native-capability API.
      if (isLoopbackAddress(HOST) || HOST === 'localhost') {
        let host
        try { host = new URL('http://' + request.headers.host).hostname.replace(/^\[|\]$/g, '') } catch (_) {}
        if (host !== 'localhost' && !isLoopbackAddress(host || '')) { json(response, 403, { error: 'FORBIDDEN_HOST' }); return }
      }
      const origin = request.headers.origin
      if (request.headers['sec-fetch-site'] === 'cross-site' || origin && origin !== 'http://' + request.headers.host && origin !== 'https://' + request.headers.host) { json(response, 403, { error: 'FORBIDDEN_ORIGIN' }); return }
      response.setHeader('X-Content-Type-Options', 'nosniff')
      response.setHeader('X-Frame-Options', 'DENY')
      response.setHeader('Referrer-Policy', 'no-referrer')
      response.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
      const url = new URL(request.url, 'http://localhost')
      if (documentPreviewTrial && documentPreviewTrial.product(request, response, url.pathname)) return
      if (await handleApi(request, response, url)) return
      if (url.pathname.startsWith('/api/')) {
        json(response, 404, { error: 'API_NOT_FOUND' })
        return
      }
      if (request.method === 'GET' || request.method === 'HEAD') {
        serveStatic(request, response, url.pathname)
        return
      }
      json(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    } catch (error) {
      json(response, error.code==='LICENSE_REQUIRED'?403:500, { error: error.message })
    }
  })
}

function announce() {
  // 桌面版 Shell 解析下面这一行获取真实端口；端口顺延后依然准确
  console.log('[agent-service] listening on http://' + HOST + ':' + currentPort)
  console.log('[agent-service] service-id ' + SERVICE_ID + ' version ' + SERVICE_VERSION)
  console.log('[agent-service] workspace: ' + pool.getWorkspace())
  console.log('[agent-service] model: ' + settingsStore.data.model + ' @ ' + settingsStore.data.baseURL)
  console.log('[agent-service] max concurrent sessions: ' + pool.maxConcurrentRuns)
}

function startListen(port) {
  currentPort = port
  server = createServer()
  server.on('listening', () => {
    const address = server.address()
    if (address && typeof address === 'object') currentPort = address.port
    announce()
  })
  server.on('error', (error) => {
    // 端口被占：自动向后顺延，最多 MAX_PORT_ATTEMPTS 次
    if (!documentPreviewTrialRequested && error && error.code === 'EADDRINUSE' && listenAttempts < MAX_PORT_ATTEMPTS) {
      listenAttempts += 1
      const next = currentPort + 1
      console.error('[agent-service] port ' + currentPort + ' in use, retrying ' + next)
      const dying = server
      setTimeout(() => {
        // 先摘掉旧实例的监听，避免它的 error 事件再次触发重试
        try { dying.removeAllListeners('error') } catch (e) {}
        try { dying.close() } catch (e) {}
        startListen(next)
      }, 150)
      return
    }
    console.error('[agent-service] fatal: ' + (error && error.message ? error.message : String(error)))
    process.exit(2)
  })
  server.listen(port, HOST)
}

pluginHost.ready().then(() => pluginHost.configure()).then(async () => {
  await pluginHost.get('extensions').attach(pluginHost)
  try { await pluginHost.get('mcp').ready() } catch (error) { console.error('[mcp] startup failed:', error.message) }
  pluginHost.get('knowledge').attach(broadcast)
  pluginHost.get('workflowAgent').attach(pool)
  pluginHost.get('agentService').attach(pluginHost, pool)
  startLocalAgentService()
  pluginHost.get('tasks').attach({pool,home:AGENT_HOME,emit:broadcast})
  startListen(PORT)
}).catch(async (error) => {
  console.error('[agent-service] runtime boot failed:', error)
  try { await pluginHost.dispose() } catch (cleanupError) { console.error(cleanupError) }
  process.exitCode = 2
})

process.on('SIGTERM', () => { shutdown().catch((error) => { console.error(error); process.exitCode = 2 }) })
process.on('SIGINT', () => { shutdown().catch((error) => { console.error(error); process.exitCode = 2 }) })
