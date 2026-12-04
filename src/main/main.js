'use strict'

const fs = require('fs')
const path = require('path')
const url = require('url')
const { app, BrowserWindow, Menu, dialog, ipcMain, shell, systemPreferences, nativeTheme, clipboard } = require('electron')
const { hideApplicationMenu, configureWindowMenu } = require('../../shell/menu')
const { windowChromeOptions, controlsSide, windowState, applyWindowAction, attachWindowChrome, normalizeTheme, windowBackground, applyWindowTheme } = require('../../shell/window-chrome')
const { Settings, isWorkspaceDirectory } = require('./agent/settings')
const { AgentPool } = require('./agent/agent-pool')
const { fetchModelList, probeOllamaChatSupport } = require('./agent/model-list')
const { AssetStore } = require('./agent/asset-store')
const { PluginHost } = require('./plugins/plugin-host')
const { UiStore } = require('../../server/ui-store')
const { AgentService } = require('./agent-service')
const chatAttachments = require('./service/chat-attachments')
const chatAttachmentRoot = () => path.join(app.getPath('userData'), 'chat-attachments')

const { assertSender, trustedSender, attachWebSecurity } = require('../../shell/ipc-security')
const ipcFiles = [path.join(__dirname, '..', 'renderer', 'index.html')]
const { attachNavigationGuard } = require('../../shell/navigation-guard')
const documentPreviewReads = new Map()

const not = (value) => value ? false : true
let mainWindow = null
let settings = null
let pool = null
let assetStore = null
let uiStore = null
let pluginHost = null
let agentService = null
/* 第三阶段：telemetry 只读门面与节流推送（见 telemetry/query-api.js） */
let telemetryQuery = null
let telemetryPush = null

function sendEvent(event) {
  if (not(mainWindow) || mainWindow.isDestroyed()) return
  if (Array.isArray(event?.messages)) event = { ...event, messages: chatAttachments.displayMessages(event.messages) }
  if (event?.type === 'user') event = { ...event, text: chatAttachments.displayText(event.text) }
  mainWindow.webContents.send('agent:event', event)
}

/* 双击独立顶栏：macOS 尊重系统偏好，Windows/Linux 切换最大化。 */
function titlebarDoubleClickAction(preferences) {
  if (process.platform !== 'darwin') return 'maximize'
  let value = 'Maximize'
  try {
    const prefs = preferences || systemPreferences
    value = prefs.getUserDefault('AppleActionOnDoubleClick', 'string') || 'Maximize'
  } catch (error) {
    value = 'Maximize' // 取不到偏好（受限环境）就按 macOS 默认值来
  }
  if (value === 'Minimize') return 'minimize'
  if (value === 'Maximize') return 'maximize'
  return 'none'
}

/** 把动作落到窗口上。单独拆出来是为了能在真机冒烟里直接调用。 */
function applyTitlebarDoubleClick(win, action) {
  if (!win || win.isDestroyed()) return 'none'
  if (action === 'minimize') {
    win.minimize()
    return 'minimize'
  }
  if (action !== 'maximize') return 'none'
  if (win.isMaximized()) win.unmaximize()
  else win.maximize()
  return 'maximize'
}

/* 页面脚本可能循环 window.open 同一地址：主窗口外链加冷却与去重，
   否则系统浏览器会被瞬间刷出几十个标签。 */
const externalRecent = new Map()
const EXTERNAL_GAP_MS = 800
const EXTERNAL_DEDUPE_MS = 5000
let lastExternalAt = 0
function openExternalThrottled(target) {
  const link = String(target || '')
  if (!/^https?:\/\//i.test(link)) return
  const now = Date.now()
  if (now - lastExternalAt < EXTERNAL_GAP_MS) return
  if (now - (externalRecent.get(link) || 0) < EXTERNAL_DEDUPE_MS) return
  lastExternalAt = now
  externalRecent.set(link, now)
  if (externalRecent.size > 200) {
    for (const [key, ts] of externalRecent) if (now - ts > 60000) externalRecent.delete(key)
  }
  shell.openExternal(link).catch(() => {})
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 980,
    minHeight: 640,
    title: 'Agent',
    icon: path.join(__dirname, '..', 'renderer', 'logo.png'),
    backgroundColor: windowBackground(settings.data.theme),
    ...windowChromeOptions(),
    webPreferences: {
      additionalArguments: ['--dsh-controls-side=' + controlsSide(), '--dsh-theme=' + normalizeTheme(settings.data.theme)],
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    }
  })

  configureWindowMenu(mainWindow, { onQuit: () => app.quit(), onHide: () => app.hide() })
  attachNavigationGuard(mainWindow)
  attachWebSecurity(mainWindow)
  attachWindowChrome(mainWindow)
  mainWindow.loadURL(url.pathToFileURL(path.join(__dirname, '..', 'renderer', 'index.html')).toString())

  /* 外链（http/https）交给系统默认浏览器，其余一律拒绝开新窗口 */
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:\/\//i.test(String(target || ''))) {
      openExternalThrottled(target)
    }
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (event, target) => {
    const current = mainWindow.webContents.getURL()
    if (target !== current) {
      event.preventDefault()
      if (/^https?:\/\//i.test(String(target || ''))) {
        openExternalThrottled(target)
      }
    }
  })
  mainWindow.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false)
  })

  mainWindow.on('closed', () => {
    for (const controller of documentPreviewReads.values()) controller.abort()
    documentPreviewReads.clear()
    mainWindow = null
  })
}

function startLocalAgentService() {
  if (!agentService || !pluginHost.requireService('licensing').status().allowed) return
  void agentService.start().catch(error => console.error('Agent Service 启动失败', error.message))
}

async function createAgent() {
  const userData = app.getPath('userData')
  settings = new Settings(userData)
  settings.sessionRoot = path.join(userData, 'sessions')
  assetStore = new AssetStore(path.join(userData, 'assets'))
  /* 渲染层会话/偏好的落盘（ui-store.json）。这是开发态（electron .）那条 IPC 链路的
     存储点；打包壳走的是 service 子进程的 HTTP /api/ui-store（server/ui-store.js），
     两边落盘行为一致，只是目录不同：这边 userData/，那边 userData/agent-home/。 */
  uiStore = new UiStore(userData)
  agentService = new AgentService({ root: path.join(__dirname, '..', '..'), home: path.join(userData, 'agent-service'), settingsHome: path.join(userData, 'agent-home'), localLink: true })
  pluginHost = new PluginHost({
    workspaceRoot: settings.data.workspacePath || '',
    settings
  })
  pluginHost.loadBuiltins()
  pluginHost.loadFromDirectory(path.join(userData, 'plugins'))
  await pluginHost.ready()
  await pluginHost.configure()
  await pluginHost.get('extensions').attach(pluginHost)
  try { await pluginHost.get('mcp').ready() } catch (error) { console.error('[mcp] startup failed:', error.message) }
  /* 一条会话一台 worker（与 server/index.js 同一套池，见 src/main/agent/agent-pool.js） */
  pool = new AgentPool({
    settings,
    emit: sendEvent,
    approve: async (request) => {
      const response = await dialog.showMessageBox(mainWindow, {
        type: request.kind === 'command' ? 'warning' : 'question',
        title: request.title,
        message: request.title,
        detail: request.detail,
        buttons: ['Approve', 'Deny'],
        defaultId: 0,
        cancelId: 1,
        noLink: true
      })
      return response.response === 0
    },
    sessionRoot: path.join(userData, 'sessions'),
    pluginHost,
    assetStore
  })
  agentService.attach(pluginHost, pool)
  startLocalAgentService()
  pluginHost.get('workflowAgent').attach(pool)
  pluginHost.get('tasks').attach({ pool, home: userData, emit: sendEvent })
  /* 插件存储变更（如成长包 remember/install）经事件总线转发到渲染层，
     渲染层按插件 id 分发给 connection.onEvent 回调，卡片数量即时刷新。 */
  pluginHost.events.on('plugin:client-event', (event) => {
    if (not(event) || not(event.plugin)) return
    sendEvent({ type: 'plugin:client-event', plugin: event.plugin, payload: event.payload || null })
  })

  /* ── Telemetry 只读门面（第三阶段 UI）──────────────────────
     UI 只能经这条门面取数：query-api 只暴露只读方法，Collector 的
     record / drop / dispose / recordRetryDecision 不透出，渲染层拿不到，
     也就无法反向影响采集与执行链路。
     推送走独立通道 telemetry:event，不复用 agent:event，避免污染既有事件路由。 */
  const { createTelemetryQuery, createThrottledPush } = require('./telemetry/query-api')
  const readTelemetry = () => { try { return pluginHost && pluginHost.get('telemetry') } catch (error) { return null } }
  telemetryQuery = createTelemetryQuery(readTelemetry)
  telemetryPush = createThrottledPush({
    getTelemetry: readTelemetry,
    push: (payload) => {
      if (not(mainWindow) || mainWindow.isDestroyed()) return
      mainWindow.webContents.send('telemetry:event', payload)
    }
  })
  try {
    const tele = pluginHost.get('telemetry')
    if (tele && typeof tele.collector.on === 'function') tele.collector.on(() => telemetryPush.schedule())
  } catch (error) { /* 采集插件不在就不推，UI 自己显示 — */ }
}

/* 内置浏览器调试以 --dsh-browser <url> 复用本应用的 Electron 内核。
   这时只开一个浏览器窗口，不启动整套 Agent UI —— 否则每开一次就是一个完整应用窗口，
   页面里的链接还会被转交系统浏览器，用户会看到窗口越开越多。 */
function browserOnlyTarget() {
  const index = process.argv.indexOf('--dsh-browser')
  if (index < 0) return null
  return process.argv.slice(index + 1).find((arg) => /^https?:\/\//i.test(arg)) || 'about:blank'
}

function createBrowserOnlyWindow(targetUrl) {
  const hidden = process.argv.includes('--dsh-browser-hidden')
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    show: !hidden,
    skipTaskbar: hidden,
    paintWhenInitiallyHidden: true,
    title: 'Browser',
    backgroundColor: '#ffffff',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    }
  })
  if (hidden && app.dock) app.dock.hide()
  configureWindowMenu(win, { onQuit: () => app.quit(), onHide: () => app.hide() })
  win.loadURL(targetUrl)
  /* 调试页里的新窗口/跳转留在当前窗口，不再 shell.openExternal 一直弹系统浏览器。 */
  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:\/\//i.test(String(target || ''))) win.loadURL(target)
    return { action: 'deny' }
  })
}

app.whenReady().then(async () => {
  hideApplicationMenu(Menu)
  const browserOnlyUrl = browserOnlyTarget()
  if (browserOnlyUrl) {
    createBrowserOnlyWindow(browserOnlyUrl)
    return
  }
  await createAgent()
  applyWindowTheme([], settings.data.theme, nativeTheme)
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
}).catch((error) => {
  console.error('[agent] runtime boot failed:', error)
  dialog.showErrorBox('Agent startup failed', String(error.message || error))
  app.quit()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

/* 退出前收掉终端的子 shell，别留孤儿进程 */
let runtimeQuitReady = false
app.on('before-quit', (event) => {
  if (runtimeQuitReady) return
  event.preventDefault()
  if (runtimeShutdown) return
  runtimeShutdown = (async () => {
    try { if (pluginHost && pluginHost.get('tasks')) await pluginHost.get('tasks').close() } catch (error) { console.error(error) }
    try { if (pool) await pool.dispose() } catch (error) { console.error(error) }
    try { if (pluginHost) await pluginHost.dispose() } catch (error) { console.error(error) }
    try { if (terminalApiModule) terminalApiModule.teardownAll() } catch (error) { console.error(error) }
    try { if (agentService) await agentService.stop() } catch (error) { console.error(error) }
    runtimeQuitReady = true
    app.quit()
  })()
})
let runtimeShutdown = null

/* 双击顶栏 —— 原生标题栏没了，这个手势得自己接（见 titlebarDoubleClickAction） */
ipcMain.on('shell:titlebar-dblclick', (event) => {
  if (!trustedSender(event, [mainWindow], ipcFiles)) return
  applyTitlebarDoubleClick(BrowserWindow.fromWebContents(event.sender), titlebarDoubleClickAction())
})

// Transport gate uses the Cordis licensing service. Window exit and cancellation
// remain available; no UI-controlled switch can disable packaged enforcement.
function licensedHandle(channel,handler){
  const publicChannels=['window:theme','window:state','window:action','app:get-state','app:quit','licensing:request','chat:stop','chat:reset','ui-store:get','ui-store:put','shell:open-path','shell:open-external','clipboard:write']
  ipcMain.handle(channel,(event,...args)=>{assertSender(event,[mainWindow],ipcFiles);const cancellation=channel==='workflows:request'&&['stop','pause','cancelDesign'].includes(args[0])||channel==='tasks:request'&&args[0]==='stop'||channel==='term:kill';if(!publicChannels.includes(channel)&&!cancellation)pluginHost.requireService('licensing').assert('all');return handler(event,...args)})
}
licensedHandle('window:theme', () => normalizeTheme(settings && settings.data.theme))
ipcMain.on('window:theme', (event, value) => {
  if (!trustedSender(event, [mainWindow], ipcFiles)) return
  if (!mainWindow || mainWindow.isDestroyed() || BrowserWindow.fromWebContents(event.sender) !== mainWindow) return
  if (value !== 'light' && value !== 'dark') return
  applyWindowTheme([mainWindow], value, nativeTheme)
})

licensedHandle('window:state', (event) => windowState(BrowserWindow.fromWebContents(event.sender)))
licensedHandle('window:action', (event, action) => applyWindowAction(BrowserWindow.fromWebContents(event.sender), action))

licensedHandle('app:get-state', () => stateValue())

/* 渲染层的 navigator.clipboard.writeText 在 Chromium 里要求 document 有焦点，
   Electron 窗口不在前台时会抛 NotAllowedError: Document is not focused，
   界面上表现为「点了复制但什么都没进剪贴板」（2026-11-03 用户反馈）。
   走主进程的原生剪贴板不看焦点，稳定生效。 */
licensedHandle('clipboard:write', (event, text) => {
  clipboard.writeText(String(text === undefined || text === null ? '' : text))
  return true
})

/* 授权页的「取消」= 关闭软件。安装后未授权时唯一能用的出口，因此必须进 publicChannels；
   app.quit() 会走 before-quit 的清理流程，别改成直接 process.exit。 */
licensedHandle('app:quit', () => { setImmediate(() => app.quit()); return true })

licensedHandle('settings:save', async (_event, patch) => {
  const next = settings.update(patch || {})
  await pluginHost.configure()
  if (patch && (Object.prototype.hasOwnProperty.call(patch, 'mcpServers') || Object.prototype.hasOwnProperty.call(patch, 'disabledBuiltinMcp'))) {
    try { await pluginHost.get('mcp').reload() } catch (error) { console.error('[mcp] reload failed:', error.message) }
  }
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'theme')) applyWindowTheme([mainWindow], next.theme, nativeTheme)
  if (next.workspacePath) pool.setWorkspace(next.workspacePath)
  return next
})

async function forceResetAgent(sessionId) {
  await pool.reset(sessionId)
}

function stateValue() {
  return {
    settings: settings.all(),
    workspacePath: pool.getWorkspace(),
    running: pool.runningCount() > 0,
    runningSessions: pool.runningSessions(),
    maxConcurrentRuns: pool.maxConcurrentRuns,
    plugins: pool.listPlugins(),
    tools: pool.listTools(),
    executions: pool.executionStates(),
    skills: pluginHost.requireService('skillLibrary').list(),
    mcp: pluginHost.get('mcp') ? pluginHost.get('mcp').status() : { servers: [], connected: 0, tools: 0 },
    runtime: pluginHost.runtimeInfo()
  }
}

function applyWorkspace(chosen) {
  const resolved = path.resolve(chosen)
  settings.update({ workspacePath: resolved })
  pool.setWorkspace(resolved)
  pool.clear()
  sendEvent({ type: 'workspace', path: resolved })
  return stateValue()
}

licensedHandle('workspace:pick', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '\u9009\u62e9\u672c\u5730\u5de5\u4f5c\u533a',
    properties: ['openDirectory', 'createDirectory']
  })
  if (result.canceled || result.filePaths.length === 0) return stateValue()
  return applyWorkspace(result.filePaths[0])
})

licensedHandle('workspace:pick-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '\u9009\u62e9\u6587\u4ef6\u5939',
    buttonLabel: '\u9009\u62e9',
    properties: ['openDirectory', 'createDirectory']
  })
  if (result.canceled || result.filePaths.length === 0) return ''
  return result.filePaths[0]
})

licensedHandle('workspace:create', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '\u65b0\u5efa\u5de5\u4f5c\u533a',
    buttonLabel: '\u521b\u5efa\u5e76\u9009\u62e9',
    properties: ['openDirectory', 'createDirectory']
  })
  if (result.canceled || result.filePaths.length === 0) return stateValue()
  return applyWorkspace(result.filePaths[0])
})

licensedHandle('workspace:set', (_event, target) => {
  const resolved = path.resolve(String(target || ''))
  if (not(fs.existsSync(resolved)) || not(fs.statSync(resolved).isDirectory())) {
    throw new Error('WORKSPACE_NOT_FOUND: ' + resolved)
  }
  return applyWorkspace(resolved)
})

licensedHandle('workspace:clear', () => {
  settings.update({ workspacePath: '' })
  pool.setWorkspace('')
  pool.clear()
  sendEvent({ type: 'workspace', path: '' })
  return ''
})

licensedHandle('preview-share:request', (_event, request) => pluginHost.requireService('previewShare').request(request))

for (const [channel, method] of [['read', 'read'], ['change', 'change'], ['action', 'dispatch']]) {
  licensedHandle('generative-ui:' + channel, (_event, request, capabilities) => pluginHost.requireService('generativeUi')[method](pool, request, capabilities))
}

licensedHandle('chat:send', async (_event, payload) => {
  const text = typeof payload === 'string' ? payload : String(payload && payload.text ? payload.text : '')
  const sessionId = typeof payload === 'string' ? '' : String((payload && payload.sessionId) || '')
  const history = payload && Array.isArray(payload.history) ? payload.history : undefined
  const images = payload && Array.isArray(payload.images) ? payload.images : undefined
  const memory = payload && payload.memory ? payload.memory : undefined
  let workspacePath = payload && payload.workspacePath
  if (workspacePath !== undefined) {
    if (typeof workspacePath !== 'string' || workspacePath.length > 4096) throw new Error('WORKSPACE_INVALID')
    if (workspacePath) {
      const resolved = path.resolve(workspacePath), data = settings.all()
      const allowed = [data.workspacePath, data.recentWorkspacePath, ...(data.projects || []).flatMap(project => project.folders || [])].filter(Boolean).map(item => path.resolve(item))
      if (!allowed.includes(resolved) || !isWorkspaceDirectory(resolved)) throw new Error('WORKSPACE_INVALID')
      workspacePath = resolved
    }
  }
  const retryId = payload && typeof payload === 'object' ? payload.rewriteTurnId : undefined
  if (retryId !== undefined && (!sessionId || typeof retryId !== 'string' || !retryId || retryId.length > 128 ||
    ['text', 'history', 'images', 'memory'].some(key => payload[key] !== undefined))) throw new Error('TURN_REWRITE_INVALID')
  const action = retryId === undefined ? undefined : { kind: 'rewrite', turnId: retryId, requestId: require('crypto').randomUUID() }
  const userText = action ? undefined : await chatAttachments.modelText(chatAttachmentRoot(), 'desktop', text)
  await pool.run(sessionId, userText, history, images, memory, undefined, undefined, undefined, payload && payload.uiCapabilities, workspacePath, action)
  return true
})

licensedHandle('chat:conversation', async (_event, sessionId) => {
  const result = await pool.conversation(sessionId)
  return result && Array.isArray(result.messages) ? { ...result, messages: chatAttachments.displayMessages(result.messages) } : result
})
licensedHandle('chat:attachment-upload', (_event, name, bytes) =>
  chatAttachments.upload(chatAttachmentRoot(), 'desktop', name, bytes instanceof ArrayBuffer && bytes.byteLength <= chatAttachments.LIMIT ? Buffer.from(bytes) : null))
licensedHandle('chat:attachment-open', async (_event, id) =>
  shell.openPath((await chatAttachments.file(chatAttachmentRoot(), 'desktop', id)).path))
licensedHandle('chat:attachment-preview', (_event, id) => chatAttachments.readText(chatAttachmentRoot(), 'desktop', id))
licensedHandle('chat:steer', (_event, payload) => pool.steer(payload?.sessionId, payload?.text))

licensedHandle('chat:stop', (_event, sessionId) => {
  pool.abort(sessionId)
  return true
})

licensedHandle('chat:reset', async (_event, sessionId) => {
  await forceResetAgent(sessionId)
  return true
})

licensedHandle('chat:clear', (_event, sessionId) => {
  pool.clear(sessionId)
  return true
})

/* Telemetry 只读查询（第三阶段 UI）。只接受白名单只读动作，
   写动作在 query-api 里就被拒；门面不在时返回 available:false，
   UI 显示 — 而不是报错或伪造 0。 */
licensedHandle('telemetry:request', async (_event, action, data) => {
  if (not(telemetryQuery)) return { available: false, reason: 'telemetry not initialized' }
  try { return await telemetryQuery.read(String(action || ''), data) }
  catch (error) { return { available: false, reason: String(error && error.message || error) } }
})

licensedHandle('asset:save', (_event, payload) => {
  if (not(assetStore) || not(payload) || not(payload.dataUrl)) throw new Error('ASSET_REQUIRED')
  const sessionDir = payload.sessionId ? pool.sessionDir(payload.sessionId) : ''
  return assetStore.saveDataUrl(payload.dataUrl, {
    name: payload.name,
    mime: payload.mime,
    sessionDir
  })
})

licensedHandle('asset:read', (_event, id) => {
  if (not(assetStore)) throw new Error('ASSET_STORE_MISSING')
  return { id: String(id || ''), dataUrl: assetStore.readDataUrl(id) }
})

licensedHandle('models:list', async (_event, payload) => {
  if (typeof payload?.model === 'string') return { chatSupported: await probeOllamaChatSupport(payload.baseURL, payload.apiKey, payload.model) }
  const models = await fetchModelList(payload && payload.baseURL, payload && payload.apiKey)
  return { models }
})

/* ---------------- 右侧文件面板（开发态 npm start 走这条 IPC；
     打包后的桌面壳走 server/file-api.js 的 HTTP 端点，两边共用同一套安全规则） ----------------
   为什么延迟 require：打包后的 app 里 server/ 被平铺成了 service/，这个文件本身不会
   被加载，但万一有人把它拷过去跑，顶层 require 会当场炸；延迟到用时再报错更安全。 */
let fileApiModule = null
function fileApi() {
  if (not(fileApiModule)) fileApiModule = require('../../server/file-api')
  return fileApiModule
}

licensedHandle('fs:roots', () => {
  const api = fileApi()
  const data = settings.data || {}
  const projects = Array.isArray(data.projects) ? data.projects : []
  const current = projects.filter((item) => item && item.id === data.currentProjectId)[0]
  return {
    projectId: (current && current.id) || '',
    projectName: (current && current.name) || '',
    roots: api.workspaceRoots(settings)
  }
})

licensedHandle('fs:tree', async (_event, payload) => {
  const api = fileApi()
  return api.describeTree(settings, payload && payload.path, payload && payload.depth)
})

licensedHandle('fs:file', async (_event, target) => {
  const api = fileApi()
  return api.describeFile(settings, target)
})

licensedHandle('fs:office', (_event, target, options) => fileApi().previewWorkspaceOffice(settings, target, options))

licensedHandle('fs:word-original', async (_event, target, root, revision, token) => {
  if (typeof token !== 'string' || !/^[a-f0-9]{32}$/.test(token) || documentPreviewReads.size >= 4 || documentPreviewReads.has(token)) throw new Error('DOCUMENT_PREVIEW_BUSY')
  const controller = new AbortController()
  documentPreviewReads.set(token, controller)
  const api = fileApi()
  try {
    const body = await api.readDocumentOriginal(settings, target, root, revision, controller.signal)
    return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
  } catch (error) { throw new Error(api.documentOriginalError(error)) }
  finally { if (documentPreviewReads.get(token) === controller) documentPreviewReads.delete(token) }
})
licensedHandle('chat:published-html', async (_event, request, token) => {
  if (typeof token !== 'string' || !/^[a-f0-9]{32}$/.test(token) || documentPreviewReads.size >= 4 || documentPreviewReads.has(token)) throw new Error('DOCUMENT_PREVIEW_BUSY')
  const controller = new AbortController()
  documentPreviewReads.set(token, controller)
  try {
    const body = await fileApi().readPublishedHtml(settings, uiStore, id => pool.conversation(id), request, controller.signal)
    return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
  } catch (_) { throw new Error('PUBLISHED_HTML_UNAVAILABLE') }
  finally { documentPreviewReads.delete(token) }
})

licensedHandle('fs:cancel-word-original', (_event, token) => {
  documentPreviewReads.get(token)?.abort()
})

licensedHandle('fs:office-layout', async (_event, target) => {
  const layout = await fileApi().workspaceLayout(settings, pluginHost.get('workspaceLayouts'), target)
  return layout ? { name: path.basename(layout.path), revision: layout.revision } : null
})

licensedHandle('fs:link-office-layout', async (_event, target, pdf) => {
  if (typeof pdf !== 'string') throw new Error('OFFICE_LAYOUT_PDF_REQUIRED')
  await fileApi().workspaceLayout(settings, pluginHost.get('workspaceLayouts'), target, pdf)
})

licensedHandle('fs:open-office-layout', async (event, target, revision) => {
  const layouts = pluginHost.get('workspaceLayouts')
  const layout = await fileApi().workspaceLayout(settings, layouts, target)
  assertSender(event, [mainWindow], ipcFiles)
  if (!layout || revision !== layout.revision || fs.realpathSync.native(layout.path) !== layout.path ||
      layouts.snapshot(fs.statSync(layout.path, { bigint: true })) !== layout.snapshot) throw new Error('OFFICE_LAYOUT_STALE')
  const error = await shell.openPath(layout.path)
  if (error) throw new Error(error)
})

licensedHandle('fs:workspace-action', async (event, action, target) => {
  const { path: resolved } = await fileApi().resolveWorkspaceAction(settings, target, action)
  assertSender(event, [mainWindow], ipcFiles)
  const stat = fs.lstatSync(resolved)
  if (action === 'open' ? !stat.isFile() : !stat.isDirectory()) throw new Error('FS_NATIVE_TARGET_CHANGED')
  const canonical = fs.realpathSync.native(resolved)
  if (canonical !== resolved) throw new Error('FS_NATIVE_TARGET_CHANGED')
  const error = await shell.openPath(canonical)
  if (error) throw new Error(error)
})

/* IPC 这条没有 <img src> 能直接用的地址，所以把字节包成 data URL 交回去 */
const FS_PREVIEW_MAX_BYTES = 32 * 1024 * 1024

licensedHandle('fs:preview-url', async (_event, target) => {
  const api = fileApi()
  const file = await api.readWorkspaceFile(settings, target, FS_PREVIEW_MAX_BYTES)
  return 'data:' + api.mimeOf(file.absolute) + ';base64,' + file.buffer.toString('base64')
})

/**
 * 文本预览。主进程是 Electron 自带的 Node，也是 small-icu，
 * 解不了 GBK —— 开发态只保证 UTF-8（真机上跑的是服务端那条路，由渲染层用
 * TextDecoder 解 GBK，见 src/renderer/panel.js 的 decodeBytes）。
 */
licensedHandle('fs:text', async (_event, target) => {
  const api = fileApi()
  const file = await api.readWorkspaceFile(settings, target, 32 * 1024 * 1024)
  return file.buffer.toString('utf8')
})

/**
 * 写回文件（右侧面板的编辑保存）。data 走 base64 —— 渲染层那边编码已经定好了
 * （GBK / UTF-16 / BOM 都在 panel.js 处理），主进程只管把字节落盘，
 * 与 server/file-api.js 的 HTTP 那条路完全同一套规则。
 */
licensedHandle('fs:write', async (_event, payload) => {
  const api = fileApi()
  const data = String((payload && payload.data) || '')
  const info = await api.writeWorkspaceFile(settings, payload && payload.path, Buffer.from(data, 'base64'),
    { expectedMtime: payload && payload.expectedMtime })
  return { ok: true, path: info.path, size: info.size, mtime: info.mtime }
})

/* ---------------- 渲染层会话/偏好 storage（ui-store.json）----------------
   与 server/index.js 的 HTTP /api/ui-store 完全同一套语义（server/ui-store.js）。
   开发态（electron .）走这两条 IPC；打包壳的 window.dsh 由 web-bridge（HTTP）注入，
   不经过这里 —— 两边落盘行为一致，别只改一头。 */
licensedHandle('ui-store:get', () => ({ ok: true, store: uiStore.snapshot() }))
licensedHandle('ui-store:put', async (_event, store) => {
  const saved = await uiStore.save(store)
  return { ok: true, updatedAt: saved.updatedAt }
})

/* ---------------- 终端（三期）：与 server/index.js 的 HTTP 端点共用 server/terminal-api.js，
   两条入口的会话管理 / 缓冲 / 回显行为完全一致 ---------------- */
let terminalApiModule = null
function terminalApi() {
  if (not(terminalApiModule)) terminalApiModule = require('../../server/terminal-api')
  return terminalApiModule
}

/** 每个 webContents 一条订阅；页面刷新 / 窗口销毁时自动解绑，别攒一堆死监听 */
const terminalSubscriptions = new Map()

licensedHandle('term:state', (_event, sid) => terminalApi().state(sid))

licensedHandle('term:start', (_event, cwd) => terminalApi().start(cwd))

licensedHandle('term:write', (_event, payload) => {
  const api = terminalApi()
  return api.write(payload && payload.sid, payload && payload.text)
})

licensedHandle('term:kill', (_event, sid) => terminalApi().kill(sid))

ipcMain.on('term:subscribe', (event, sid) => {
  if (!trustedSender(event, [mainWindow], ipcFiles)) return
  const key = event.sender.id
  let subs = terminalSubscriptions.get(key)
  if (not(subs)) {
    subs = new Map()
    terminalSubscriptions.set(key, subs)
    event.sender.once('destroyed', () => {
      const all = terminalSubscriptions.get(key)
      if (not(all)) return
      for (const off of all.values()) { try { off() } catch (error) {} }
      terminalSubscriptions.delete(key)
    })
  }
  const previous = subs.get(sid)
  if (previous) previous()
  const unsubscribe = terminalApi().subscribe(sid, (payload) => {
    try {
      if (not(event.sender.isDestroyed())) event.sender.send('term:data', payload)
    } catch (error) {}
  })
  subs.set(sid, unsubscribe)
})

ipcMain.on('term:unsubscribe', (event, sid) => {
  if (!trustedSender(event, [mainWindow], ipcFiles)) return
  const key = event.sender.id
  const subs = terminalSubscriptions.get(key)
  if (not(subs)) return
  if (sid) {
    const off = subs.get(sid)
    if (off) { off(); subs.delete(sid) }
    if (subs.size === 0) terminalSubscriptions.delete(key)
    return
  }
  for (const off of subs.values()) { try { off() } catch (error) {} }
  terminalSubscriptions.delete(key)
})

licensedHandle('shell:open-path', async (_event, target) => {
  const pathToOpen = target && path.isAbsolute(target) ? target : pool.getWorkspace()
  if (not(pathToOpen)) return 'NO_PATH'
  return shell.openPath(pathToOpen)
})

/* 只放行 http/https，禁止 file: / 自定义协议被渲染层当成外链打开 */
licensedHandle('shell:open-external', async (_event, target) => {
  const link = String(target || '')
  if (not(/^https?:\/\//i.test(link))) return 'BLOCKED'
  await shell.openExternal(link)
  return 'OK'
})

licensedHandle('workflows:request',async(_event,action,data)=>{const service=pluginHost.get('workflows');service.attach(sendEvent);if(action==='list')return service.list();if(!['save','remove','run','detail','stop','submit','context','template','pause','resume','retry','artifact','design','designOptions','validateDesign','simulate','cancelDesign','importMaterial','history','rollback'].includes(action))throw Error('WORKFLOW_ACTION_INVALID');return service[action](data||{})})

licensedHandle('memory:request', async (_event, action, data) => {
  const memory = pluginHost.get('memoryStore')
  if (!memory) throw new Error('MEMORY_UNAVAILABLE')
  const raw = data || {}
  const root = pool.getWorkspace() || ''
  const scope = raw.scope === 'user' ? 'user' : root ? 'project' : 'session'
  const scopeId = scope === 'user' ? '' : root || String(raw.sessionId || '')
  if (action === 'list') return memory.list({ ...raw, scope, scopeId })
  if (action === 'search') return memory.search({ ...raw, scope, scopeId })
  if (action === 'update') return memory.update(raw)
  if (action === 'forget') return memory.forget(raw.id)
  if (action === 'candidates') return memory.candidates({ ...raw, scope, scopeId })
  if (action === 'confirm') return memory.confirm(raw)
  if (action === 'reject') return memory.reject(raw)
  if (action === 'preferences') return memory.preferences({ ...raw, scope, scopeId })
  if (action === 'preference') return memory.setPreference({ ...raw, scope, scopeId })
  if (action === 'feedback') return memory.feedback(raw)
  if (action === 'feedback-list') return memory.feedbackList(raw)
  throw new Error('MEMORY_ACTION_INVALID')
})

licensedHandle('knowledge:request', async (_event, action, data) => {
  const knowledge = pluginHost.get('knowledge')
  const raw = data || {}
  if (typeof sendEvent === 'function') knowledge.attach(sendEvent)
  if (action === 'list') return { ...await knowledge.list(), currentScope: pool.getWorkspace(), projects: settings.data.projects || [] }
  if (action === 'create') return knowledge.create({ name: raw.name, scope: '' })
  if (action === 'rename') return knowledge.rename(raw)
  if (action === 'remove-base') return knowledge.removeBase(raw)
  if (action === 'bind') return knowledge.bind(raw.scopes !== undefined ? { id: raw.id, scopes: raw.scopes } : { id: raw.id, scope: raw.enabled ? pool.getWorkspace() : '' })
  if (action === 'bind-session' || action === 'delete-session') { if(pool.isRunning(raw.sessionId))throw Error('SESSION_BUSY');return action === 'bind-session' ? knowledge.bindSession(raw) : knowledge.deleteSession(raw) }
  if (action === 'session-tree') return knowledge.sessionTree(raw)
  if (action === 'session-preview') return knowledge.sessionPreview(raw)
  if (action === 'tree') return knowledge.tree(raw)
  if (action === 'project-preview') return knowledge.projectPreview(raw)
  if (action === 'file') return knowledge.file(raw)
  if (action === 'preview') return knowledge.preview(raw)
  if (action === 'import') return knowledge.importBuffer(raw, Buffer.from(raw.bytes))
  if (action === 'delete') return knowledge.remove(raw)
  if (action === 'cancel') return knowledge.cancel(raw)
  if (action === 'search') return raw.baseId ? knowledge.searchBase(raw) : knowledge.search(raw, pool.getWorkspace())
  if (action === 'source') { const linked=raw.sessionId?await knowledge.sessionContext(raw.sessionId):null;return raw.baseId ? knowledge.sourceBase(raw) : knowledge.sourceSession(raw,linked?linked.workspaceRoot:pool.getWorkspace()) }
  throw new Error('KNOWLEDGE_ACTION_INVALID')
})

licensedHandle('extensions:request',async(_event,action,data)=>{const service=pluginHost.get('extensions');if(action==='list')return service.list();if(!['inspect','discard','install','enable','remove','clientRead','clientCall','clientSource'].includes(action))throw Error('EXTENSION_ACTION_INVALID');return service[action](data||{})})

licensedHandle('mcp:request', async (_event, action, data) => {
  const mcp = pluginHost.get('mcp')
  if (mcp === undefined || mcp === null) throw new Error('MCP_UNAVAILABLE')
  if (action === 'list') return mcp.status()
  if (action === 'reload') { await mcp.reload(); return mcp.status() }
  if (action === 'test') return mcp.test(data)
  throw new Error('MCP_ACTION_INVALID')
})

licensedHandle('tasks:request', async (_event, action, data) => {
  const tasks = pluginHost.get('tasks')
  if (action === 'list') return tasks.list()
  if (action === 'save') return { task: tasks.save(data) }
  if (action === 'saveWorkflow' || action === 'removeWorkflow') return tasks[action](data)
  if (action === 'preview') return { nextAt: tasks.preview(data.rule) }
  if (action === 'delete') { tasks.remove(data.id); return {ok:true} }
  if (action === 'run') return {run:tasks.run(data.id)}
  if (action === 'stop') { tasks.stop(data.id); return {ok:true} }
  if (action === 'conversation') return tasks.conversation(data.runId)
  throw new Error('TASK_ACTION_INVALID')
})

licensedHandle('licensing:request',(_event,action,data)=>{const service=pluginHost.requireService('licensing');if(!['status','request','activate','trial'].includes(action))throw Error('LICENSE_ACTION_INVALID');const result=action==='trial'?service.startTrial():service[action](data||{});if(action==='activate'||action==='trial')startLocalAgentService();return result})

licensedHandle('service:request', async (_event, action) => {
  if (!agentService) throw new Error('AGENT_SERVICE_UNAVAILABLE')
  if (action === 'status') return agentService.status()
  if (action === 'start') return agentService.start()
  if (action === 'stop') return agentService.stop()
  throw new Error('SERVICE_ACTION_INVALID')
})
