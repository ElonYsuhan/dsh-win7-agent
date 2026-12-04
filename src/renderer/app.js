'use strict'

const not = (value) => value ? false : true
const state = {
  settings: null,
  workspacePath: '',
  currentAssistant: null,
  currentThinking: null,
  waitingTimer: null,
  projectFolders: [],
  dirSelectCallback: null,
  currentDirData: null,
  currentSessionId: '',
  expandedProjects: {},
  sectionCollapsed: { projects: false, recent: false },
  /* 哪些会话正在跑：sessionId → true。
     多实例后端（一条会话一台 worker，见 src/main/agent/agent-pool.js）下这是**按会话**
     记账的 —— A 在跑不影响 B 发消息，用户 2026-09-19 明确要的就是这个。
     以前这里只存「当前在跑哪一条」的单个字符串，表达不了两条并行。 */
  runs: {},
  /* 后台会话的思考过程累积区：sessionId → 游离的 .thinking-content 节点。
     并发之后一条会话完全可能在后台跑完（用户正看着别的会话），它的过程事件不再进 DOM，
     但过程本身不能丢 —— 见 processRecord()。 */
  processBuffers: {},
  /* 本轮思考块**之外**、这条会话已经记下的过程（上一轮及更早）。
     saveThinkingProcess 用它兜底拼在前面 —— 新一轮开始会新起一块，
     不兜底就会「写回时只剩本轮」，上一轮的过程在重载后整段消失（用户 2026-09-23 报的丢失）。
     谁新起一块谁负责设它：另起（beginThinking）时设成此前的 processHtml，续接（resumeThinking）
     时设成空串（已有内容就在块里，再兜一次就重复了）。 */
  thinkingBase: '',
  /* 授权弹窗是单槽的（state.approvalResolver），两条会话同时要授权时必须排队，
     否则后到的会抢掉槽位、先弹的那个永远等不到答复（服务端要干等到 5 分钟超时）。 */
  approvalQueue: [],
  approvalBusy: false,
  /* 当前弹窗正在替哪个授权请求等答复（服务端的 approval id）。
     服务端 5 分钟超时会广播一条 expired，必须凭它把还开着的弹窗收掉 ——
     不收的话 approvalBusy 永远释放不了，之后所有会话的授权都会静静排队、永远不弹。 */
  approvalCurrentId: '',
  menuSession: null,
  menuProject: null,
  editingProjectId: '',
  confirmResolver: null,
  approvalResolver: null,
  currentThinkingDetails: null,
  activeProjectId: '',
  pendingMessages: [],
  queueTimer: null,
  runPoll: null,
  /* 运行状态行（消息区底部「正在 读取 xxx…（12s）」）的刷新定时器与起始时刻。
     用户评审里最重的一条：消息发出去之后以前只有一条折叠条，看不出是在跑还是卡住了。 */
  runStatusTimer: null,
  runStartedAt: new Map(),
  /* 宿主报的并发上限（提示文案里用），0 = 没拿到 */
  runLimit: 0,
  expandedProviderId: '',
  liveRun: false
}

let sessionStore = {}
const syncedAssistantImages = new Set()
const generativeUiChat = typeof window.createGenerativeUIChat === 'function'
  ? window.createGenerativeUIChat({
    sessionId: () => state.currentSessionId,
    messages: () => { const session = findSessionById(state.currentSessionId); return session && session.messages },
    theme: () => document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark',
    interactionHost: {
      read: request => window.dsh.generativeUiRead(request),
      change: request => window.dsh.generativeUiChange(request),
      dispatch: (request, capabilities) => window.dsh.generativeUiAction(request, capabilities),
      confirm: message => window.appDialogs.confirm(message),
      requestId: () => window.crypto.randomUUID(),
      onRun: (sessionId, phase) => {
        if (sessionId !== state.currentSessionId) return
        if (phase === 'begin') {
          endThinking(); addRun(sessionId); state.liveRun = true; applyRunState()
          beginThinking('正在处理界面参数…'); scheduleWaitingHint()
        } else {
          syncRunningState().then(() => {
            if (sessionId === state.currentSessionId && !currentRunning()) { state.liveRun = false; endThinking(); applyRunState() }
          }).catch(() => {})
        }
      }
    }
  }) : null

const ROLE_LABELS = {
  user: '用户',
  assistant: '助手',
  tool: '工具',
  'tool-result': '工具结果',
  thinking: '思考',
  error: '错误',
  notice: '提示'
}

function roleLabel(role) {
  return ROLE_LABELS[role] || role
}

function translateStatus(text) {
  const value = String(text || '')
  if (value === 'model does not support tools; continuing without tools') return '当前模型不支持工具调用，已切换为纯聊天模式'
  if (value === 'running') return '\u4e0a\u4e00\u6761\u4efb\u52a1\u4ecd\u5728\u6267\u884c\uff0c\u7b49\u5f85\u5b8c\u6210'
  if (value === 'reset') return '\u4efb\u52a1\u5df2\u91cd\u7f6e\uff0c\u53ef\u4ee5\u7ee7\u7eed\u53d1\u9001'
  if (value === 'queued') return '\u5df2\u52a0\u5165\u53d1\u9001\u961f\u5217\uff0c\u7b49\u5f85\u4e0a\u4e00\u6761\u5b8c\u6210'
  if (value === 'permission readonly') return '\u4ec5\u53ef\u67e5\u770b'
  if (value === 'permission workspace') return '\u5de5\u4f5c\u533a\u5185\u4fee\u6539'
  if (value === 'permission full') return '\u5b8c\u5168\u6743\u9650'
  if (value.startsWith('compressing context')) return '正在压缩上下文...'
  if (value.startsWith('context compressed')) return '上下文已压缩，继续任务'
  if (value.startsWith('asset save failed:')) return value.replace('asset save failed:', '资源保存失败：')
  if (value === 'models loaded') return '已获取可用模型'
  if (value === 'no models') return '没有取到可用模型'
  if (value === 'list models not supported') return '当前环境不支持获取模型列表'
  if (value === 'ready') return '就绪'
  if (value === 'connected') return '已连接'
  if (value === 'event stream disconnected') return '事件流已断开'
  if (value === 'settings saved') return '设置已保存'
  if (value === 'stopped by user') return '已停止'
  if (value === 'reached max iterations') return '达到最大轮次'
  if (value === 'workspace changed') return '工作区已切换'
  if (value === 'model created') return '模型已创建'
  if (value === 'model changed') return '模型已切换'
  if (value === 'theme changed') return '主题已切换'
  if (value === 'approval on') return '已切换为帮我批准'
  if (value === 'approval off') return '已切换为自动批准'
  if (value.startsWith('thinking (')) return value.replace('thinking (', '思考中 (')
  if (value.startsWith('session save failed:')) return value.replace('session save failed:', '会话保存失败：')
  return value
}

function activeModel() {
  const settings = state.settings || {}
  const models = Array.isArray(settings.models) ? settings.models : []
  return models.find((model) => model.id === settings.currentModelId) || models[0] || null
}

/* ---------------- 运行态：按会话记账 ----------------
   后端是多实例池（一条会话一台 worker），所以「谁在跑」必须按会话分开记。
   下面这几个小函数是唯一的读取口，别在别处直接摸 state.runs。 */

function isSessionRunning(sessionId) {
  if (not(sessionId)) return false
  return state.runs[sessionId] === true
}

/* 当前这条会话在不在跑 —— 发送/停止按钮、思考块只看它 */
function currentRunning() {
  return isSessionRunning(state.currentSessionId)
}

function addRun(sessionId) {
  if (renderedConversation && renderedConversation.id === sessionId) renderedConversation = null
  if (not(sessionId)) return
  state.runs[sessionId] = true
  if (!state.runStartedAt.has(sessionId)) state.runStartedAt.set(sessionId, Date.now())
}

function removeRun(sessionId) {
  if (not(sessionId)) return
  delete state.runs[sessionId]
  state.runStartedAt.delete(sessionId)
}

/* 用宿主回报的 runningSessions 整份替换本地账本。
   老宿主只有全局 running（没有 runningSessions）：退化成「当前会话在跑」，
   和单实例时代的表现一致。 */
function applyRuns(sessions, anyRunning) {
  const next = {}
  if (Array.isArray(sessions)) {
    for (const id of sessions) {
      if (id) next[String(id)] = true
    }
  } else if (anyRunning === true && state.currentSessionId) {
    next[state.currentSessionId] = true
  }
  state.runs = next
  for (const id of state.runStartedAt.keys()) {
    if (next[id] !== true && !pendingDispatches.has(id)) state.runStartedAt.delete(id)
  }
}

function applyTheme(theme) {
  const value = theme === 'light' ? 'light' : 'dark'
  document.documentElement.setAttribute('data-theme', value)
  if (generativeUiChat) generativeUiChat.themeChanged()
  const button = byId('themeToggle')
  const label = byId('themeLabel') || button
  if (label) label.textContent = '\u5207\u6362\u4e3b\u9898'
}

function fillModelSelect(select) {
  if (not(select)) return
  const settings = state.settings || {}
  const models = Array.isArray(settings.models) ? settings.models : []
  select.textContent = ''
  for (const model of models) {
    const option = document.createElement('option')
    option.value = model.id
    option.textContent = model.name || model.model || model.id
    select.appendChild(option)
  }
  select.value = settings.currentModelId || (models[0] ? models[0].id : '')
}

function renderModelSelect() {
  renderComposerModel()
}

function renderComposerModel() {
  const menu = byId('composerModelMenu')
  const label = byId('composerModelLabel')
  if (not(menu)) return
  const active = activeModel()
  if (label) label.textContent = active ? (active.model || active.name || active.id || '\u9009\u62e9\u6a21\u578b') : '\u9009\u62e9\u6a21\u578b'
  menu.textContent = ''
  const providers = (state.settings && Array.isArray(state.settings.models)) ? state.settings.models : []
  for (const provider of providers) {
    const group = document.createElement('div')
    group.className = 'dropdown-group'
    const title = document.createElement('div')
    title.className = 'dropdown-group-title'
    title.textContent = provider.name || provider.model || provider.id
    group.appendChild(title)
    const names = (Array.isArray(provider.modelList) && provider.modelList.length > 0)
      ? provider.modelList.slice()
      : (provider.model ? [provider.model] : [])
    for (const name of names) {
      const isActive = active && provider.id === active.id && name === active.model
      const item = document.createElement('button')
      item.type = 'button'
      item.className = 'dropdown-item' + (isActive ? ' active' : '')
      const text = document.createElement('span')
      text.className = 'dropdown-item-label'
      text.textContent = name
      const check = document.createElement('span')
      check.className = 'dropdown-check icon'
      check.innerHTML = window.renderIcon('check')
      check.classList.toggle('hidden', not(isActive))
      item.appendChild(text)
      item.appendChild(check)
      item.addEventListener('click', (event) => {
        event.stopPropagation()
        closeComposerModelMenu()
        selectProviderModel(provider.id, name).catch(noopError)
      })
      group.appendChild(item)
    }
    if (names.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'dropdown-group-empty'
      empty.textContent = '\u672a\u914d\u7f6e\u6a21\u578b'
      group.appendChild(empty)
    }
    menu.appendChild(group)
  }
  if (providers.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'dropdown-group-empty'
    empty.textContent = '\u8fd8\u6ca1\u6709\u6a21\u578b'
    menu.appendChild(empty)
  }
}

function closeComposerModelMenu() {
  const menu = byId('composerModelMenu')
  const dropdown = byId('composerModelDropdown')
  if (menu) menu.classList.add('hidden')
  if (dropdown) dropdown.classList.remove('open')
}

function setupComposerModelDropdown() {
  const trigger = byId('composerModelTrigger')
  const menu = byId('composerModelMenu')
  if (not(trigger) || not(menu)) return
  trigger.addEventListener('click', (event) => {
    event.stopPropagation()
    const willOpen = menu.classList.contains('hidden')
    closePermissionMenus()
    menu.classList.toggle('hidden', not(willOpen))
    const dropdown = byId('composerModelDropdown')
    if (dropdown) dropdown.classList.toggle('open', willOpen)
  })
  document.addEventListener('click', () => closeComposerModelMenu())
}
function workspaceLabel(value) {
  const text = String(value || '')
  const parts = text.split(/[\\/]/).filter(Boolean)
  return parts.length ? parts[parts.length - 1] : text
}

/* ---------------- 渲染层会话/偏好 storage：localStorage + 服务端 ui-store 双写 ----------------
   localStorage 按 origin（协议+主机+端口）隔离 —— 8080 被别的程序占、服务跳 8081 时
   origin 就换了，光靠 localStorage 会话列表「看起来空了」（数据没删，回原端口还在）。
   所以把这份 store 双写到服务端 /api/ui-store（落 AGENT_HOME/ui-store.json，与端口无关，
   见 server/ui-store.js）：
     加载：服务端优先；服务端是空的才用 localStorage，并在随后的保存里把它推上去（迁移）；
     保存：localStorage 立即照旧（同步兜底）+ in-flight 合并 PUT（写盘中来了新数据
           就记 pending，写完补一轮，全程至多一个在途请求）。
   宿主没有这两个方法（老壳/老服务）或请求失败时退化为纯 localStorage，行为同旧版。 */

let uiStoreRemoteCurrentSessionId = '' /* 服务端记录的「当前会话」，加载后由 readSavedCurrentSessionId 优先取 */
let uiPrefsFromServer = null /* 服务端 prefs（sectionCollapsed/sidebarCollapsed/messageWidth/sentHistory） */
const uiStorePush = { inFlight: false, dirty: false, full: false, retryTimer: null, retryDelay: 1000 }
let composerObserver = null
const composerDrafts = new Map()
const workspaceRejections = new Map()
const attachmentRejections = new WeakSet()
const clearedSendDrafts = new Set()
const liveReplies = new Map()
const pendingDispatches = new Set()
let conversationSelection = 0

function rememberVisibleReply(sessionId) {
  const body = state.currentAssistant
  if (sessionId && body?.dataset.raw) {
    liveReplies.set(sessionId, { requestId: body.dataset.requestId || '', text: body.dataset.raw })
  }
}

const CHAT_ATTACHMENT_MARKER = '\n\n[Agent 附件]\n'
let chatUploads = 0

function splitChatAttachments(text) {
  const index = text.lastIndexOf(CHAT_ATTACHMENT_MARKER)
  if (index >= 0) {
    try {
      const files = JSON.parse(text.slice(index + CHAT_ATTACHMENT_MARKER.length))
      if (Array.isArray(files) && files.every(file => file && /^[0-9a-f-]{36}$/.test(file.id) && typeof file.name === 'string')) return { text: text.slice(0, index), files }
    } catch (_) {}
  }
  return { text, files: [] }
}

function composerMessage() {
  const input = byId('input'), attachments = byId('composerAttachments')
  const files = Array.from(attachments?.querySelectorAll('[data-chat-attachment]') || [], item => JSON.parse(item.dataset.chatAttachment))
  const text = String(input?.innerText || '').trim()
  return {
    text: files.length ? (text || '请查看附件。') + CHAT_ATTACHMENT_MARKER + JSON.stringify(files) : text,
    images: attachments ? Array.from(attachments.querySelectorAll('img'), image => image.src).filter(Boolean) : []
  }
}

function restoreComposer(message) {
  const input = byId('input')
  if (!input) return
  const draft = splitChatAttachments(message?.text || '')
  input.innerText = draft.text
  clearComposerAttachments()
  for (const image of message?.images || []) addComposerAttachment(image)
  for (const file of draft.files) addComposerFile(file)
  autoResizeComposer()
}

async function restoreConversation(session) {
  const token = ++conversationSelection
  const messages = session.messages
  try {
    const snapshot = await window.dsh.readConversation?.(session.id)
    if (!snapshot || token !== conversationSelection || state.currentSessionId !== session.id ||
      session.messages !== messages || (pendingDispatches.has(session.id) && !snapshot.running) ||
      !Array.isArray(snapshot.messages) || !snapshot.messages.length) return
    if (snapshot.execution) session.lastExecution = snapshot.execution
    if (snapshot.running) addRun(session.id)
    else removeRun(session.id)
    if (snapshot.running) {
      rememberVisibleReply(session.id)
      session.messages = snapshot.messages
      if (snapshot.memory) session.memory = snapshot.memory
    } else {
      updateSessionMessages(session.id, snapshot.messages, snapshot.memory)
    }
    renderMessages(session)
    applyRunState()
  } catch (error) { /* Keep the local history when the host is unavailable. */ }
}

function uiStoreApi() {
  return window.dsh && typeof window.dsh.uiStoreGet === 'function' && typeof window.dsh.uiStorePut === 'function'
    ? window.dsh
    : null
}

function buildUiStorePayload(options) {
  let sectionCollapsed = {}
  try {
    sectionCollapsed = JSON.parse(localStorage.getItem('dsh-section-collapsed') || '{}')
  } catch (error) {}
  const payload = {
    currentSessionId: state.currentSessionId || '',
    prefs: {
      sectionCollapsed: sectionCollapsed,
      sidebarCollapsed: localStorage.getItem('dsh-sidebar-collapsed') === '1',
      messageWidth: Number(localStorage.getItem('dsh-message-width')) || 0,
      sentHistory: sentHistory.slice(0, SENT_HISTORY_LIMIT)
    }
  }
  /* 只动了 currentSessionId / 偏好时不要再把整份会话库传一遍：大会话库几 MB，
     stringify + 跨进程克隆一次就是六七十毫秒。服务端 save() 是浅合并，
     不带 sessions 这个键就保留原来的那份（带了空对象才会被当成清空）。 */
  if (!(options && options.light)) payload.sessions = sessionStore
  return payload
}

/* 不再延迟：真正贵的是「整份会话库 stringify + 跨进程克隆」，而那件事已经靠
   buildUiStorePayload({light:true}) 绕开了（切会话只发几 KB 的 currentSessionId + 偏好）。
   in-flight 合并本来就会把同一瞬间的多次保存压成一次，不必再加 debounce 拖慢落盘。 */
function scheduleUiStorePush(options) {
  uiStorePush.dirty = true
  /* 默认按「全量」记账：只有明确说了 light 的调用（比如切会话只改 currentSessionId）
     才允许省掉 sessions。中间只要有一次全量请求，这一轮就按全量发。 */
  if (!(options && options.light)) uiStorePush.full = true
  /* 本地时间戳：加载时和服务端的 updatedAt 比「谁新」——
     关窗瞬间在途 PUT 被掐、或双客户端互相覆盖时，本地这份更新的不能被服务端旧数据盖掉。 */
  try {
    localStorage.setItem('dsh-ui-store-stamp', String(Date.now()))
  } catch (error) {}
  if (uiStorePush.inFlight || uiStorePush.retryTimer) return
  flushUiStorePush()
}

async function flushUiStorePush() {
  const api = uiStoreApi()
  if (not(api) || uiStorePush.inFlight) return
  uiStorePush.inFlight = true
  let full = false
  try {
    /* while：写盘的那几百毫秒里可能又保存了几次，补发到干净为止 */
    while (uiStorePush.dirty) {
      uiStorePush.dirty = false
      full = uiStorePush.full
      uiStorePush.full = false
      await api.uiStorePut(buildUiStorePayload({ light: !full }))
    }
    uiStorePush.retryDelay = 1000
  } catch (error) {
    uiStorePush.full = uiStorePush.full || full
    if (/STORE_TOO_LARGE|BODY_TOO_LARGE/.test(String(error && error.message))) {
      uiStorePush.dirty = false
      setStatus('会话存储已达到容量上限，新增记录无法同步。')
      return
    }
    uiStorePush.dirty = true
    if (not(uiStorePush.retryTimer)) {
      const delay = uiStorePush.retryDelay
      uiStorePush.retryDelay = Math.min(delay * 2, 30000)
      uiStorePush.retryTimer = setTimeout(() => {
        uiStorePush.retryTimer = null
        flushUiStorePush()
      }, delay)
    }
  } finally {
    uiStorePush.inFlight = false
  }
  if (uiStorePush.dirty && not(uiStorePush.retryTimer)) flushUiStorePush()
}

/* 关窗补刀：unload 阶段 fetch/invoke 不保证送达，sendBeacon 是浏览器保证「尽量发出」的
   那条通道。就算 beacon 也丢了，本地时间戳（dsh-ui-store-stamp）比服务端新，
   下次启动会以本地为准补送 —— 丢不了。 */
function beaconUiStore() {
  if (not(uiStorePush.dirty) && not(uiStorePush.inFlight)) return
  if (not(navigator.sendBeacon)) return
  if (location.protocol !== 'http:' && location.protocol !== 'https:') return
  try {
    const blob = new Blob([JSON.stringify(buildUiStorePayload())], { type: 'text/plain' })
    navigator.sendBeacon('/api/ui-store', blob)
  } catch (error) { /* 尽力而为 */ }
}

async function loadSessionStore() {
  try {
    sessionStore = JSON.parse(localStorage.getItem('dsh-sessions-v1') || '{}')
  } catch (error) {
    sessionStore = {}
  }
  uiStoreRemoteCurrentSessionId = ''
  uiPrefsFromServer = null
  const api = uiStoreApi()
  if (api) {
    try {
      const response = await api.uiStoreGet()
      const store = response && response.store ? response.store : null
      const remoteSessions = store && store.sessions ? store.sessions : null
      const remoteHasData = Boolean(remoteSessions) && Object.keys(remoteSessions).some(
        (key) => Array.isArray(remoteSessions[key]) && remoteSessions[key].length > 0
      )
      /* 新鲜度对表：本地保存时间戳比服务端 updatedAt 新（>1.5s 容差）说明
         上一次 PUT 没送到（关窗/崩溃/双客户端竞争）——这时**本地为准**，
         migrateSessionStore 的保存会把本地这份再推上去。不然最后一次
         「思考过程/消息」的保存会被服务端旧快照盖掉（用户报的「过程有时丢」）。 */
      const serverUpdatedAt = Number(response && response.store && response.store.updatedAt) || 0
      let localStamp = 0
      try {
        localStamp = Number(localStorage.getItem('dsh-ui-store-stamp')) || 0
      } catch (error) {}
      const localIsNewer = localStamp > serverUpdatedAt + 1500
      if (remoteHasData && not(localIsNewer)) {
        /* 服务端有数据且不比本地旧：以它为准（这才是「跟端口走」的那份） */
        sessionStore = remoteSessions
        uiStoreRemoteCurrentSessionId = String((store && store.currentSessionId) || '')
        uiPrefsFromServer = (store && store.prefs) || null
      }
      /* 服务端是空的（或本地更新）→ 保留 localStorage 的数据，migrateSessionStore 的保存会把它推上去（迁移/补送） */
    } catch (error) {
      /* GET 失败：回落 localStorage，行为同旧版 */
    }
  }
  /* 迁移会立即双写。先恢复当前会话，否则首轮 PUT 会把服务端记录的
     currentSessionId 覆盖成启动时的空串，最近会话在下次启动时就恢复不了。 */
  const savedSession = findSessionById(readSavedCurrentSessionId())
  state.currentSessionId = savedSession ? savedSession.id : ''
  migrateSessionStore()
}

function migrateSessionStore() {
  const recent = []
  for (const key of Object.keys(sessionStore)) {
    if (key === '__recent__') continue
    const list = Array.isArray(sessionStore[key]) ? sessionStore[key] : []
    sessionStore[key] = list.filter((session) => {
      if (session.scope === 'recent') {
        recent.push(session)
        return false
      }
      if (not(session.scope)) session.scope = 'project'
      return true
    })
  }
  if (recent.length > 0) {
    sessionStore.__recent__ = (Array.isArray(sessionStore.__recent__) ? sessionStore.__recent__ : []).concat(recent)
  }
  if (not(Array.isArray(sessionStore.__recent__))) sessionStore.__recent__ = []
  saveSessionStore()
}

let sessionStoreSaveTimer = null
function flushSessionStore() {
  if (sessionStoreSaveTimer === null) return
  clearTimeout(sessionStoreSaveTimer)
  sessionStoreSaveTimer = null
  try {
    localStorage.setItem('dsh-sessions-v1', JSON.stringify(sessionStore))
  } catch (error) {}
  scheduleUiStorePush()
}

function saveSessionStore() {
  if (sessionStoreSaveTimer === null) sessionStoreSaveTimer = setTimeout(flushSessionStore, 300)
}

function saveCurrentSessionId(sessionId) {
  try {
    if (sessionId) localStorage.setItem('dsh-current-session', sessionId)
    else localStorage.removeItem('dsh-current-session')
  } catch (error) {}
  /* 调用点都在 state.currentSessionId 更新之后，payload 里直接带权威值 */
  syncFilePanelContext()
  /* 切会话只改了 currentSessionId，会话库本身没动 → 发轻量那份，别把几 MB 再传一遍。 */
  scheduleUiStorePush({ light: true })
}

function readSavedCurrentSessionId() {
  /* 服务端记录的优先（跟端口无关的那份）；没有再退回本 origin 的 localStorage */
  if (uiStoreRemoteCurrentSessionId) return uiStoreRemoteCurrentSessionId
  try {
    return localStorage.getItem('dsh-current-session') || ''
  } catch (error) {
    return ''
  }
}

/* loadSessionStore 拿到服务端 prefs 后，把那些「init 开头已经按 localStorage 先画过一遍」
   的界面状态再校正一次（侧边栏折叠 / 消息区宽度 / 项目·最近折叠 / 输入历史）。 */
function applyUiPrefsFromServer() {
  if (not(uiPrefsFromServer)) return
  const app = byId('app')
  if (app && typeof uiPrefsFromServer.sidebarCollapsed === 'boolean') {
    const button = byId('sidebarToggle')
    app.classList.toggle('sidebar-collapsed', uiPrefsFromServer.sidebarCollapsed === true)
    if (button) button.title = uiPrefsFromServer.sidebarCollapsed ? '\u5c55\u5f00\u4fa7\u8fb9\u680f' : '\u6298\u53e0\u4fa7\u8fb9\u680f'
  }
  const savedWidth = Number(uiPrefsFromServer.messageWidth)
  if (savedWidth >= 480) document.documentElement.style.setProperty('--message-width', savedWidth + 'px')
  loadSectionCollapsed()
  applySectionCollapse()
  loadSentHistory()
}

/* ---- 侧边栏「项目 / 最近」折叠 ---- */

const SECTION_IDS = { projects: 'sectionProjects', recent: 'sectionRecent' }

function loadSectionCollapsed() {
  let saved = {}
  try {
    saved = JSON.parse(localStorage.getItem('dsh-section-collapsed') || '{}')
  } catch (error) {
    saved = {}
  }
  /* 服务端有就覆盖（跨端口一致的那份）；键不存在时保留 localStorage 的 */
  if (uiPrefsFromServer && uiPrefsFromServer.sectionCollapsed && typeof uiPrefsFromServer.sectionCollapsed === 'object') {
    saved = uiPrefsFromServer.sectionCollapsed
  }
  state.sectionCollapsed = {
    projects: saved.projects === true,
    recent: saved.recent === true
  }
}

function saveSectionCollapsed() {
  try {
    localStorage.setItem('dsh-section-collapsed', JSON.stringify(state.sectionCollapsed))
  } catch (error) {}
  scheduleUiStorePush()
}

function applySectionCollapse() {
  for (const key of Object.keys(SECTION_IDS)) {
    const section = byId(SECTION_IDS[key])
    if (not(section)) continue
    section.classList.toggle('collapsed', state.sectionCollapsed[key] === true)
  }
}

function toggleSectionCollapse(key) {
  if (key !== 'projects' && key !== 'recent') return
  state.sectionCollapsed[key] = not(state.sectionCollapsed[key] === true)
  saveSectionCollapsed()
  applySectionCollapse()
}

/* ---- 输入框上下键翻历史发送记录（最下方为空） ---- */

const SENT_HISTORY_KEY = 'dsh-sent-history'
const SENT_HISTORY_LIMIT = 100
let sentHistory = []
let sentHistoryIndex = -1 /* -1 = 底部空位（不在翻历史） */
let inputDraftBeforeHistory = ''

function loadSentHistory() {
  let raw = null
  /* 服务端有就用服务端的（跨端口一致） */
  if (uiPrefsFromServer && Array.isArray(uiPrefsFromServer.sentHistory)) {
    raw = uiPrefsFromServer.sentHistory
  }
  if (raw === null) {
    try {
      raw = JSON.parse(localStorage.getItem(SENT_HISTORY_KEY) || '[]')
    } catch (error) {
      raw = []
    }
  }
  sentHistory = Array.isArray(raw)
    ? raw.map((item) => String(item || '')).filter((item) => item !== '').slice(0, SENT_HISTORY_LIMIT)
    : []
}

function rememberSentMessage(text) {
  const value = String(text || '').replace(/\s+$/, '')
  if (value === '') return
  const existing = sentHistory.indexOf(value)
  if (existing !== -1) sentHistory.splice(existing, 1)
  sentHistory.unshift(value)
  if (sentHistory.length > SENT_HISTORY_LIMIT) sentHistory.length = SENT_HISTORY_LIMIT
  try {
    localStorage.setItem(SENT_HISTORY_KEY, JSON.stringify(sentHistory))
  } catch (error) {}
  scheduleUiStorePush()
  sentHistoryIndex = -1
  inputDraftBeforeHistory = ''
}

/* Ctrl/Shift+Enter：另起一行，且新行不带任何样式（2026-11-03 用户反馈）。
   输入框是 contenteditable，粘进来的是 <h2>/<strong>/<ul> 这类富文本；原来
   execCommand('insertLineBreak') 只往当前块里塞 <br>，光标仍留在原块的行内样式里，
   接着写的内容继续是大标题/粗体，跟自己写的那行分不清。
   做法：把光标所在的顶层块一分为二 —— 光标前原样保留，光标后的内容搬进一个干净的
   div（并压成纯文本），光标落在新 div 开头。顶层直接是文本节点（用户手打的纯文本）
   时不拆块，插 <br> 本来就干净。 */
function insertPlainLineBreak() {
  const input = byId('input')
  if (not(input)) return
  const selection = typeof window.getSelection === 'function' ? window.getSelection() : null
  if (not(selection) || selection.rangeCount === 0) return
  const range = selection.getRangeAt(0)
  if (not(input.contains(range.startContainer))) return
  let top = range.startContainer
  while (top && top !== input && top.parentNode !== input) top = top.parentNode
  if (not(top)) return
  if (top === input || top.nodeType !== 1) {
    document.execCommand('insertLineBreak')
    resizeComposerAtCaret()
    return
  }
  const plain = document.createElement('div')
  try {
    const tail = document.createRange()
    tail.setStart(range.endContainer, range.endOffset)
    tail.setEndAfter(top)
    plain.textContent = tail.extractContents().textContent || ''
  } catch (error) {
    plain.textContent = ''
  }
  if (plain.textContent === '') plain.appendChild(document.createElement('br'))
  top.parentNode.insertBefore(plain, top.nextSibling)
  try {
    const caret = document.createRange()
    caret.setStart(plain, 0)
    caret.collapse(true)
    selection.removeAllRanges()
    selection.addRange(caret)
  } catch (error) {}
  resizeComposerAtCaret()
}
function setInputContent(text) {
  const input = byId('input')
  if (not(input)) return
  clearedSendDrafts.delete(state.currentSessionId)
  input.innerHTML = ''
  while (input.childNodes && input.childNodes.length) input.removeChild(input.childNodes[0])
  if (text !== '') input.appendChild(document.createTextNode(text))
  try {
    const selection = typeof window.getSelection === 'function' ? window.getSelection() : null
    if (selection && document.createRange) {
      const range = document.createRange()
      range.selectNodeContents(input)
      range.collapse(true)
      selection.removeAllRanges()
      selection.addRange(range)
    }
  } catch (error) {}
  autoResizeComposer()
}

function navigateSentHistory(direction) {
  const input = byId('input')
  if (not(input) || sentHistory.length === 0) return
  if (direction === 'up') {
    if (sentHistoryIndex === -1) {
      inputDraftBeforeHistory = input.textContent
      sentHistoryIndex = 0
    } else if (sentHistoryIndex < sentHistory.length - 1) {
      sentHistoryIndex += 1
    } else {
      return
    }
  } else {
    if (sentHistoryIndex === -1) return
    if (sentHistoryIndex > 0) {
      sentHistoryIndex -= 1
    } else {
      sentHistoryIndex = -1
      setInputContent(inputDraftBeforeHistory)
      inputDraftBeforeHistory = ''
      return
    }
  }
  setInputContent(sentHistory[sentHistoryIndex] || '')
}

function getProjectSessions(projectId) {
  if (not(projectId)) return []
  const sessions = Array.isArray(sessionStore[projectId]) ? sessionStore[projectId] : []
  return sessions.filter((session) => session.archived !== true).sort((a,b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)))
}

function getRecentSessions() {
  const sessions = Array.isArray(sessionStore.__recent__) ? sessionStore.__recent__ : []
  return sessions.filter((session) => session.archived !== true).sort((left, right) => Number(Boolean(right.pinned)) - Number(Boolean(left.pinned)) || String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')))
}

async function openSessionAssociation(initialMode) {
  const overlay=document.createElement('div'),card=document.createElement('section');overlay.className='artifact-overlay';card.className='quick-menu';overlay.setAttribute('role','dialog');overlay.setAttribute('aria-modal','true');overlay.setAttribute('aria-label','新建会话');const prior=document.activeElement;let pending=false
  const close=()=>{if(pending)return;overlay.remove();if(prior&&prior.isConnected)prior.focus()}
  function button(text,fn){const b=document.createElement('button');b.type='button';b.textContent=text;b.addEventListener('click',async()=>{if(pending)return;pending=true;try{await fn()}catch(e){setStatus(e.message)}finally{pending=false}});card.append(b);return b}
  async function create(mode,item){let session
    if(mode==='project'){session=createSession(item.id,'新会话','project');state.expandedProjects[item.id]=true}
    else {session=createSession('','新会话','recent');if(mode==='knowledge'){try{const linked=await window.dsh.knowledgeRequest('bind-session',{sessionId:session.id,baseId:item.id,title:'知识库 · '+item.name});session.knowledgeBaseId=item.id;session.knowledgeBaseName=item.name;session.projectId='';session.workspacePath=linked.workspaceRoot;session.title='知识库 · '+item.name;saveSessionStore()}catch(e){sessionStore.__recent__=(sessionStore.__recent__||[]).filter(s=>s.id!==session.id);saveSessionStore();throw e}}}
    pending=false;close();await selectSession(session.id);setStatus(mode==='knowledge'?'已关联知识库：'+item.name:'新会话')
  }
  async function show(mode){card.textContent='';const title=document.createElement('h3');title.textContent=mode==='knowledge'?'选择知识库':mode==='project'?'选择项目':'新建会话';card.append(title)
    if(mode==='knowledge'){const data=await window.dsh.knowledgeRequest('list');for(const base of data.bases)button(base.name,()=>create('knowledge',base));if(!data.bases.length){const p=document.createElement('p');p.textContent='请先创建知识库';card.append(p)}}
    else if(mode==='project'){const projects=(state.settings&&state.settings.projects)||[];for(const project of projects)button(project.name,()=>create('project',project));if(!projects.length){const p=document.createElement('p');p.textContent='请先添加项目';card.append(p)}}
    else {button('普通会话（默认）',()=>create('normal'));button('关联项目',()=>show('project'));button('关联知识库',()=>show('knowledge'))}
    button('取消',async()=>{pending=false;close()});const first=card.querySelector('button');if(first)first.focus()
  }
  overlay.append(card);document.body.append(overlay);overlay.addEventListener('click',e=>{if(e.target===overlay)close()});overlay.addEventListener('keydown',e=>{if(e.key==='Escape'){e.preventDefault();close()}if(e.key==='Tab'){const items=Array.from(card.querySelectorAll('button')),first=items[0],last=items[items.length-1];if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus()}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus()}}});await show(initialMode)
}

function createSession(projectId, title, scope) {
  const isRecent = scope === 'recent'
  if (not(projectId) && not(isRecent)) return null
  const session = {
    id: 'session_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    projectId: isRecent ? '' : projectId || '',
    scope: isRecent ? 'recent' : 'project',
    workspacePath: isRecent ? recentWorkspaceFor() : sessionWorkspacePath({ scope: 'project', projectId }),
    title: title || '\u65b0\u4f1a\u8bdd',
    messages: [],
    readExecution: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }
  const key = isRecent ? '__recent__' : projectId
  sessionStore[key] = [session].concat(Array.isArray(sessionStore[key]) ? sessionStore[key] : [])
  saveSessionStore()
  return session
}

/* ---- 会话自动命名：第一条用户消息总结成短标题 ---- */

const AUTO_TITLE_LIMIT = 14
const DEFAULT_SESSION_TITLE = '\u65b0\u4f1a\u8bdd'

function summarizeTitle(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  if (clean === '') return ''
  if (clean.length <= AUTO_TITLE_LIMIT) return clean
  return clean.slice(0, AUTO_TITLE_LIMIT) + '\u2026'
}

function maybeAutoTitle(session, text) {
  if (not(session)) return
  const current = String(session.title || '')
  if (current !== '' && current !== DEFAULT_SESSION_TITLE) return
  const summary = summarizeTitle(text)
  if (summary === '') return
  session.title = summary
  session.updatedAt = new Date().toISOString()
}

function ensureProjectSession(projectId) {
  if (not(projectId)) return null
  const sessions = getProjectSessions(projectId)
  return sessions.find((item) => item.id === state.currentSessionId) || sessions[0] || null
}

function currentSession() {
  return findSessionById(state.currentSessionId)
}

/* 运行时监控插件只拿到会话 id 与历史估算，不暴露消息正文或写接口。 */
let sessionEstimateCache={key:'',value:null}
function telemetrySessionSnapshot(){
  const session=currentSession(),messages=(session&&session.messages)||[],last=messages.length?messages[messages.length-1]:null
  const key=(session&&session.id||'')+'|'+messages.length+'|'+(last&&last.id||'')+'|'+(last&&last.content!==undefined?String(last.content).length:0)
  if(key!==sessionEstimateCache.key)sessionEstimateCache={key,value:(window.agentUI&&window.agentUI.estimatedTokens)?window.agentUI.estimatedTokens(messages):null}
  return {id:session&&session.id||'',estimatedTokens:sessionEstimateCache.value}
}

function conversationVisible(sessionId) {
  const frame = byId('contentFrame')
  return sessionId === state.currentSessionId && frame && !frame.classList.contains('hidden') && !document.documentElement.classList.contains('chat-hidden') && document.visibilityState !== 'hidden' && (typeof document.hasFocus !== 'function' || document.hasFocus())
}

function executionReceipt(session) {
  const execution = session && session.lastExecution
  return execution && execution.id && !['idle', 'running'].includes(execution.status) ? execution.id + ':' + execution.status : ''
}

function markSessionRead(sessionId) {
  const session = findSessionById(sessionId)
  if (!session || !conversationVisible(sessionId)) return
  const receipt = executionReceipt(session)
  let changed = false
  if (session.readExecution !== receipt) { session.readExecution = receipt; changed = true }
  if (session.readReplyNotice !== (session.replyNotice || 0)) { session.readReplyNotice = session.replyNotice || 0; changed = true }
  if (changed) saveSessionStore()
  if (window.workflowChat) window.workflowChat.markRead(session)
  syncSessionUnread()
}

function sessionUnread(session) {
  return !!((session.replyNotice || 0) > (session.readReplyNotice || 0) || (session.readExecution !== undefined && executionReceipt(session) && session.readExecution !== executionReceipt(session)) || (window.workflowChat && window.workflowChat.unread(session)))
}

function noteSessionReply(sessionId, event) {
  if (!['assistant:delta', 'assistant:message'].includes(event.type) || !String(event.text || '').trim() || conversationVisible(sessionId)) return
  const session = findSessionById(sessionId)
  if (!session || (session.replyNotice || 0) > (session.readReplyNotice || 0)) return
  session.replyNotice = (session.replyNotice || 0) + 1
  saveSessionStore()
  syncSessionUnread()
}

function updateSessionUnread(item, session) {
  let badge = item.querySelector('.session-unread')
  if (!sessionUnread(session)) { if (badge) badge.remove(); return }
  if (!badge) {
    badge = document.createElement('span')
    badge.className = 'session-unread'
    badge.setAttribute('role', 'status')
    badge.setAttribute('aria-label', '有未读消息')
    badge.title = '有未读消息'
    item.appendChild(badge)
  }
}

function syncSessionUnread() {
  for (const item of document.querySelectorAll('.chat-item[data-session-id]')) {
    const session = findSessionById(item.dataset.sessionId)
    if (session) updateSessionUnread(item, session)
  }
}

function renderWindowTitle() {
  const element = byId('windowTitle')
  if (not(element)) return
  const session = currentSession()
  const projectId = state.activeProjectId || (state.settings && state.settings.currentProjectId)
  const panelTitle = byId('panelTitle')
  const fileOnly = document.documentElement.classList.contains('chat-hidden')
  const title = fileOnly
    ? ((panelTitle && panelTitle.textContent) || '文件')
    : ((session && session.scope !== 'recent' && getProjectName(session.projectId || projectId)) || (session && session.title) || getProjectName(projectId) || '新会话')
  if (element.textContent !== title) element.textContent = title
  element.title = title
  document.title = title + ' · Agent'
  scheduleTitleAlignment()
}

let titleAlignmentFrame = null
function scheduleTitleAlignment() {
  if (typeof requestAnimationFrame !== 'function' || titleAlignmentFrame !== null) return
  titleAlignmentFrame = requestAnimationFrame(() => {
    titleAlignmentFrame = null
    const title = byId('windowTitle'), header = byId('titlebarDrag')
    const target = document.documentElement.classList.contains('chat-hidden') ? byId('panelTabs') : byId('messagesInner')
    if (!title || !header || !target) return
    const bounds = header.getBoundingClientRect()
    let safeLeft = bounds.left + parseFloat(getComputedStyle(header).paddingLeft || '0')
    for (const id of ['sidebarToggle', 'restoreChat', 'pageActions']) {
      const node = byId(id)
      if (!node) continue
      const rect = node.getBoundingClientRect()
      if (rect.width) safeLeft = Math.max(safeLeft, rect.right + 12)
    }
    const content = target.getBoundingClientRect()
    const left = Math.max(safeLeft, content.left + parseFloat(getComputedStyle(target).paddingLeft || '0'))
    const panel = byId('panelToggle')
    const right = panel ? panel.getBoundingClientRect().left - 12 : bounds.right - 144
    title.style.left = Math.round(left - bounds.left) + 'px'
    title.style.width = Math.max(0, Math.floor(right - left)) + 'px'
  })
}

function setupTitleAlignment() {
  window.addEventListener('resize', scheduleTitleAlignment)
  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(scheduleTitleAlignment)
    for (const id of ['messagesInner', 'contentFrame', 'sidebar', 'filePanel']) {
      const node = byId(id)
      if (node) observer.observe(node)
    }
  }
  scheduleTitleAlignment()
}

function findSessionById(sessionId) {
  if (not(sessionId)) return null
  for (const projectId of Object.keys(sessionStore)) {
    const sessions = Array.isArray(sessionStore[projectId]) ? sessionStore[projectId] : []
    const found = sessions.find((session) => session.id === sessionId)
    if (found) return found
  }
  return null
}

function getAllSessions() {
  const result = []
  for (const projectId of Object.keys(sessionStore)) {
    const sessions = Array.isArray(sessionStore[projectId]) ? sessionStore[projectId] : []
    for (const session of sessions) result.push(session)
  }
  return result.sort((left, right) => Number(Boolean(right.pinned)) - Number(Boolean(left.pinned)) || String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')))
}

// One visible conversation only; never keep a cache of hidden conversation DOM trees.
let renderedConversation = null

/* 渲染目标：正常是 #messagesInner；补历史时是一块离屏 fragment。
   把 DOM 建在 fragment 上再一次性挂载，能避免每条消息都触发一次同步布局。 */
let renderTarget = null
function renderHost() {
  return renderTarget || messagesContent()
}

function updateSessionMessages(sessionId, messages, memory, stoppedTurnId) {
  if (renderedConversation && renderedConversation.id === sessionId) renderedConversation = null
  const session = findSessionById(sessionId)
  if (not(session) || not(Array.isArray(messages))) return
  for (const entry of session.processTimeline || []) {
    delete entry.planResult
    if (entry.status !== 'cancelled' || !(entry.userIndex >= 0) || (stoppedTurnId && stoppedTurnId === entry.turnId)) continue
    const prior = session.messages?.[entry.userIndex]
    const next = messages[entry.userIndex]
    if (prior?.role !== 'user' || next?.role !== 'user' ||
      (prior.content !== next.content && JSON.stringify(prior.content) !== JSON.stringify(next.content))) {
      entry.userIndex = -1
      entry.endMessage = messages.length
    }
  }
  session.messages = messages
  if (memory === null) delete session.memory
  else if (memory && typeof memory === 'object' && memory.text) session.memory = memory
  session.updatedAt = new Date().toISOString()
  saveSessionStore()
}

function addThinkingBlock(html, entry, session) {
  const stopped = entry?.status === 'cancelled'
  const container = renderHost()
  const previous = container.children[container.children.length - 1]
  if (!stopped && previous && previous.classList && previous.classList.contains('process-timeline') && !previous.hasAttribute('data-stopped-turn')) {
    const prior = previous.querySelector('.thinking-content')
    if (prior) {
      prior.innerHTML += THINKING_TURN_SEP + (html || '')
      if (not(currentRunning())) for (const step of prior.querySelectorAll('.tl-running')) closeTimelineStep(step, 'interrupted')
      refreshTimelineSummary(previous, prior, false); return
    }
  }
  const details = document.createElement('details')
  /* 历史块默认折叠，用户点开再看；运行中的块由 beginThinking 展开。 */
  details.open = currentRunning()
  details.className = 'thinking-block process-timeline'
  const summary = document.createElement('summary')
  summary.textContent = '思考过程'
  const content = document.createElement('div')
  content.className = 'thinking-content'
  content.innerHTML = html || ''
  if (not(currentRunning())) for (const step of content.querySelectorAll('.tl-running')) closeTimelineStep(step, 'interrupted')
  details.appendChild(summary)
  details.appendChild(content)
  renderHost().appendChild(details)
  /* 老会话存的是纯文本 / .thinking-tool，没有 .tl-step：这时 summary 保持「思考过程」，
     有步骤的新记录才升级成「已执行 N 步」。 */
  refreshTimelineSummary(details, content, false)
  if (stopped) {
    details.open = false
    details.setAttribute('data-stopped-turn', entry.turnId || '')
    const parts = ensureTimelineSummary(summary)
    const count = timelineStepCount(content)
    parts.title.textContent = count ? '已停止 · ' + count + ' 步' : '已停止'
    if (entry.elapsedMs >= 0) parts.time.textContent = '总等待 ' + formatDuration(entry.elapsedMs)
    const user = session?.messages?.[entry.userIndex]
    if (user?.role === 'user') {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'turn-retry'
      button.textContent = '取回原输入'
      button.title = '复制到输入框，不会自动发送或重复执行工具'
      button.addEventListener('click', async () => {
        const available = () => {
          const draft = composerMessage()
          return currentSession() === session && !draft.text && !draft.images.length && !chatUploads
        }
        if (!available()) { await alertDialog('请先保留或清空当前草稿，再取回原输入。'); return }
        const parts = extractUserContent(user.content)
        try {
          parts.images = await Promise.all(parts.images.map(async (image) => {
            if (typeof image === 'string') return image
            const value = await window.dsh.readAsset(image.assetId)
            if (!value?.dataUrl) throw new Error('ATTACHMENT_NOT_FOUND')
            return value.dataUrl
          }))
        } catch (_) { if (currentSession() === session) await alertDialog('原输入的图片不可用，请重新添加后发送。'); return }
        if (!available()) return
        restoreComposer(parts)
        byId('input').focus()
      })
      details.appendChild(button)
    }
  }
}

/* UI 过程按模型回复定位；不进入发给模型的 messages，也不参与执行状态迁移。 */
function recordProcessTimeline(sessionId, event) {
  if (event.type === 'assistant:message' || event.type === 'finished') flushProcessSaves()
  const session = findSessionById(sessionId)
  if (not(session)) return
  const processTypes = ['assistant:thinking', 'assistant:retry', 'tool:start', 'tool:result', 'notice', 'capability:missing']
  const isProcess = processTypes.indexOf(event.type) !== -1
  if (not(isProcess) && event.type !== 'assistant:message' && event.type !== 'finished') return
  const stopped = event.type === 'finished' && (event.cancelled || event.execution?.status === 'cancelled')
  if (not(Array.isArray(session.processTimeline))) {
    if (!isProcess && !stopped) return
    const resumed = sessionId === state.currentSessionId && state.currentThinking && state.thinkingBase === ''
      && state.currentThinking.innerHTML === session.processHtml
    session.legacyProcessHtml = resumed ? '' : (session.processHtml || '')
    session.processTimeline = []
    session.legacyMessageCount = Array.isArray(session.messages) ? session.messages.length : 0
  }
  const entries = session.processTimeline
  let entry = entries[entries.length - 1]
  if (event.type === 'assistant:message' || event.type === 'finished') {
    const traceContent = sessionId === state.currentSessionId ? state.currentThinking : state.processBuffers[sessionId]
    if (traceContent) {
      const step = activeTimelineStep(traceContent)
      if (step) {
        const status = event.cancelled ? 'cancelled' : event.execution?.status
        closeTimelineStep(step, status === 'cancelled' ? 'cancelled' : status === 'failed' || status === 'timed_out' ? false : true)
        if (sessionId === state.currentSessionId) saveThinkingProcess(traceContent)
      }
    }
    if (state.processBuffers[sessionId]) {
      commitProcessRecord(sessionId)
      dropProcessRecord(sessionId)
      entry = entries[entries.length - 1]
    }
    const messages = Array.isArray(event.messages) ? event.messages : []
    if (stopped) {
      const execution = event.execution
      if (execution?.id && entries.some(item => item.turnId === execution.id)) return
      if (!entry || entry.beforeText || entry.status) {
        entry = { html: '', beforeText: '', afterMessage: messages.length }
        entries.push(entry)
      }
      const userIndex = event.stoppedUserIndex
      const elapsed = Date.parse(execution?.endedAt) - Date.parse(execution?.startedAt)
      Object.assign(entry, {
        status: 'cancelled', turnId: execution?.id || '',
        endMessage: Array.isArray(event.messages) ? messages.length : (session.messages || []).length,
        userIndex: execution?.id && Number.isInteger(userIndex) && messages[userIndex]?.role === 'user' ? userIndex : -1,
        elapsedMs: Number.isFinite(elapsed) ? Math.max(0, elapsed) : -1
      })
      saveSessionStore()
      return
    }
    const lastAssistant = messages.slice().reverse().find((item) => item.role === 'assistant' && typeof item.content === 'string' && item.content)
    const text = event.text || (lastAssistant && lastAssistant.content)
    if (entry && !entry.status && not(entry.beforeText) && text) {
      entry.beforeText = String(text)
      saveSessionStore()
    }
    return
  }
  // Record the reported tool fact for both foreground and background sessions.
  // Live messages are not reconciled until finished; do not mutate Agent history
  // or introduce a separate progress store just to restore the plan card.
  if (event.type === 'tool:result' && typeof event.result === 'string' && event.result.startsWith('[agent-plan:v1]')) {
    if (not(entry) || entry.beforeText || entry.status) {
      entry = { html: '', beforeText: '', afterMessage: Array.isArray(session.messages) ? session.messages.length : 0 }
      entries.push(entry)
    }
    entry.planResult = event.result
    saveSessionStore()
  }
  /* 内容由前台/后台共用的保存入口写入，避免重复记录同一增量。 */
}

function saveProcessTimelineContent(session, html) {
  const entries = session.processTimeline
  let entry = entries[entries.length - 1]
  if (not(entry) || entry.beforeText || entry.status) {
    entry = { html: '', beforeText: '', afterMessage: Array.isArray(session.messages) ? session.messages.length : 0 }
    entries.push(entry)
  }
  entry.html = html
  session.processHtml = trimProcessHtml([session.legacyProcessHtml || ''].concat(entries.map((item) => item.html)).filter(Boolean).join(THINKING_TURN_SEP))
  saveSessionStore()
}

/* ---- 历史消息窗口化渲染 ----
   切会话时把几百条消息一次性同步画完，是 200-270ms 的主线程长任务：Markdown 解析本来就贵，
   更贵的是每插一条 addBubble 都调 scrollToBottom()（读 scrollHeight 会触发强制同步布局），
   三百条就是三百次 layout。现在按主流 agent 的做法拆成两步：
   1. 首屏只同步画最近 HISTORY_WINDOW 条（写进离屏 fragment，一次挂载 + 一次滚动），
      切过去立刻能读、能输入；
   2. 更早的历史在顶部给「载入更早」入口，点击或滚到顶时再按 8ms 帧预算分片回填 ——
      每片同样写在离屏 fragment 里，全部就绪才一次挂上，回填期间一次 layout 都不触发。 */
const HISTORY_WINDOW = 24
const HISTORY_PAGE = 40
const HISTORY_FRAME_MS = 8
const historyStarts = new Map()
let historyToken = 0
let historyJob = null

const CHAT_DELIVERY_MAX_FILES = 12
const CHAT_DELIVERY_MAX_LIVE_FILES = 36
const CHAT_DELIVERY_MAX_LOOKUPS = 72
const liveChatDeliveries = new Map()
let liveChatDeliveryScope = null

function chatDeliveryPath(value) {
  if (typeof value !== 'string' || !value || value.length > 512 || /[\x00-\x1f\x7f:*?"<>|]/.test(value)) return null
  const relative = value.replace(/\\/g, '/').replace(/^\.\//, '')
  return relative.split('/').every(part => part && part !== '.' && part !== '..' && !/[. ]$/.test(part) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?: *\.|$)/i.test(part)) ? relative : null
}

function officeDeliveryExtension(tool) {
  if (tool === 'office_pptx_create') return 'pptx'
  return /^mcp__documents__(docx|xlsx)_(?:create|edit)$/.exec(tool || '')?.[1] || ''
}

function isChatFileIdentity(value) {
  return typeof value === 'string' && /^-?\d{1,24}:-?\d{1,24}:-?\d{1,24}$/.test(value)
}

function chatDeliveryPaths(tool, content) {
  const ext = officeDeliveryExtension(tool)
  if ((tool !== 'publish_files' && !ext) || typeof content !== 'string' || content.length > 8192) return []
  let receipt
  try { receipt = JSON.parse(content) } catch (error) { return [] }
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return []
  const isFile = item => item && Number.isSafeInteger(item.bytes) && item.bytes >= 0
  if (ext) {
    const path = isFile(receipt) && chatDeliveryPath(receipt.path)
    const hash = ext === 'pptx' ? receipt.sha256 : receipt.revision
    return path && path.toLowerCase().endsWith('.' + ext) && typeof hash === 'string' && /^[\da-f]{64}$/i.test(hash) ? [{ path }] : []
  }
  if (receipt.type !== 'workspace-files' || receipt.version !== 1 || !isChatFileIdentity(receipt.rootIdentity) ||
      !Array.isArray(receipt.files) || !receipt.files.length || receipt.files.length > CHAT_DELIVERY_MAX_FILES) return []
  const files = receipt.files.map(item => {
    const path = isFile(item) && chatDeliveryPath(item.path)
    return path && isChatFileIdentity(item.fileIdentity) && { path, rootIdentity: receipt.rootIdentity, fileIdentity: item.fileIdentity }
  })
  return files.every(Boolean) ? files : []
}

// Only the current conversation's selected root counts, not any other root the file API serves.
function chatDeliveryRoot(session) {
  if (!session || session.knowledgeBaseId) return ''
  if (session.scope === 'recent') return recentWorkspaceFor()
  const project = (state.settings?.projects || []).find(item => item.id === session.projectId)
  return project?.folders?.[0] || ''
}

function createChatDeliveryScope(session) {
  const root = chatDeliveryRoot(session)
  if (!root || typeof window.dsh?.fsFile !== 'function') return null
  const sessionId = session.id
  const token = historyToken
  const windows = /^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(root)
  const key = value => windows ? value.replace(/\\/g, '/').toLowerCase() : value
  const prefix = key(root).replace(/\/+$/, '') + '/'
  if (!windows && !prefix.startsWith('/')) return null
  const current = () => token === historyToken && sessionId === state.currentSessionId &&
    key(chatDeliveryRoot(currentSession())).replace(/\/+$/, '') + '/' === prefix
  const checks = new Map()
  let pending = Promise.resolve()
  async function readMeta(absolute, relative) {
    if (!current()) return null
    await projectContextSwitch
    if (!current()) return null
    const meta = await window.dsh.fsFile(absolute)
    if (!current() || typeof meta?.path !== 'string' || typeof meta.root !== 'string' || !meta.root ||
        !Number.isSafeInteger(meta.size) || meta.size < 0 || !isChatFileIdentity(meta.rootIdentity) || !isChatFileIdentity(meta.fileIdentity)) return null
    // The host reports canonical paths (e.g. a selected Windows junction can
    // have a different canonical spelling). Match both the owning workspace's
    // configured path and the exact relative suffix within its canonical root.
    const owner = typeof meta.workspacePath === 'string' && meta.workspacePath ? meta.workspacePath : meta.root
    if (key(owner).replace(/\/+$/, '') + '/' !== prefix) return null
    const canonicalPrefix = key(meta.root).replace(/\/+$/, '') + '/'
    const target = key(meta.path)
    return target === canonicalPrefix + key(relative) ? meta : null
  }
  function verify(relative) {
    const id = key(relative)
    if (checks.has(id)) return checks.get(id)
    if (checks.size >= CHAT_DELIVERY_MAX_LOOKUPS) return null
    // Serialize the bounded metadata lookups. readMeta waits for the host's
    // authorized roots to catch up after a session switch.
    const absolute = (windows ? root.replace(/\\/g, '/') : root).replace(/\/+$/, '') + '/' + relative
    const check = pending.then(() => readMeta(absolute, relative)).catch(() => null)
    checks.set(id, check)
    pending = check
    return check
  }
  return { current, verify, key }
}

function chatDeliveryButton(scope, meta, label) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'chat-delivery-link'
  button.textContent = label
  button.setAttribute('aria-haspopup', 'menu')
  button.addEventListener('click', () => {
    if (scope.current()) window.filePanel?.openFileAction?.(meta.path, meta)
  })
  const showMenu = event => {
    if (scope.current()) window.filePanel?.showFileMenu?.(event, meta.path, false, false, meta)
  }
  button.addEventListener('contextmenu', showMenu)
  button.addEventListener('keydown', event => {
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) showMenu(event)
  })
  return button
}

function renderChatDeliveries(scope, files) {
  if (!scope || !files?.length) return
  const checks = files.map(file => ({ file, check: scope.verify(file.path) })).filter(item => item.check)
  if (!checks.length) return
  const group = document.createElement('div')
  group.className = 'chat-deliverables'
  group.hidden = true
  renderHost().appendChild(group)
  Promise.all(checks.map(item => item.check)).then(targets => {
    if (scope.current()) targets.forEach((meta, index) => {
      const { path, rootIdentity, fileIdentity } = checks[index].file
      if (!meta || (fileIdentity && (fileIdentity !== meta.fileIdentity || rootIdentity !== meta.rootIdentity))) return
      group.appendChild(chatDeliveryButton(scope, meta, path))
    })
    if (group.childNodes.length) group.hidden = false
    else group.remove()
  })
}

function linkInlineOfficeFiles(body, scope) {
  if (!scope) return
  let count = 0
  for (const code of body.querySelectorAll('code')) {
    if (code.closest('pre, a, button')) continue
    const label = code.textContent
    const path = chatDeliveryPath(label)
    if (!path || !/\.(?:docx?|xlsx?|pptx?)$/i.test(path)) continue
    if (count++ >= 6) break
    scope.verify(path)?.then(meta => {
      if (!meta || !scope.current() || !body.contains(code)) return
      const button = chatDeliveryButton(scope, meta, '')
      code.replaceWith(button)
      // Preserve the original inline-code formatting and copy text.
      button.appendChild(code)
    })
  }
}

function indexChatDeliveries(list, scope, start, end) {
  const results = new Map()
  const pending = new Map()
  const turn = new Map()
  if (!scope) return { results, seen: new Set() }
  function flushTurn() {
    for (const { index, file } of turn.values()) {
      if (index < start || index >= end) continue
      if (!results.has(index)) results.set(index, [])
      results.get(index).push(file)
    }
  }
  for (let index = 0; index < list.length; index += 1) {
    const message = list[index]
    if (message?.role === 'user') {
      flushTurn()
      turn.clear()
    }
    if (message?.role !== 'tool') {
      pending.clear()
      if (message?.role === 'assistant' && Array.isArray(message.tool_calls)) for (const call of message.tool_calls) {
        if (call?.id && call.function?.name) pending.set(call.id, call.function.name)
      }
      continue
    }
    const tool = pending.get(message.tool_call_id)
    if (!tool) continue
    pending.delete(message.tool_call_id)
    for (const file of chatDeliveryPaths(tool, message.content)) {
      const id = scope.key(file.path)
      // Prefer the publication's durable binding to legacy Office metadata.
      if (!turn.has(id) || file.fileIdentity) turn.set(id, { index, file })
    }
  }
  flushTurn()
  return { results, seen: new Set(turn.keys()) }
}

function renderLiveChatDeliveries(session, seen = new Set()) {
  liveChatDeliveryScope = { scope: createChatDeliveryScope(session), seen, sessionId: session?.id }
  appendLiveChatDeliveries()
}

function appendLiveChatDeliveries() {
  const { scope, sessionId, seen } = liveChatDeliveryScope
  if (!scope) return
  const fresh = Array.from(liveChatDeliveries.get(sessionId)?.values() || []).filter(file => {
    const id = scope.key(file.path)
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
  renderChatDeliveries(scope, fresh)
}

function recordLiveChatDelivery(event) {
  if (!event.sessionId || !event.id || event.outcome !== 'success') return
  const sessionId = String(event.sessionId)
  const files = chatDeliveryPaths(event.name, event.result)
  if (!files.length || !findSessionById(sessionId)) return
  const pending = liveChatDeliveries.get(sessionId) || new Map()
  for (const file of files) {
    if (pending.has(file.path) ? file.fileIdentity : pending.size < CHAT_DELIVERY_MAX_LIVE_FILES) pending.set(file.path, file)
  }
  liveChatDeliveries.set(sessionId, pending)
  if (sessionId !== state.currentSessionId) return
  if (liveChatDeliveryScope?.sessionId !== sessionId || !liveChatDeliveryScope.scope?.current()) renderLiveChatDeliveries(currentSession())
  else appendLiveChatDeliveries()
}

/* 渲染上下文：把「画到第几条了」以及过程队列的状态收进一个对象，
   这样同一段逻辑既能同步画首屏，也能分片画历史（分片之间必须能续上状态）。 */
/* afterMessage 是记录时的消息下界：运行中 messages 尚未收到 finished，
   同一轮多段过程会共用这个值。先按回复顺序定位，再按页面范围取用，
   不把这个下界当成分页位置，也不把后续页的过程在回填时提前 flush。 */
function locateProcessTimeline(entries, list) {
  const pending = entries.filter(entry => entry.status !== 'cancelled'), located = []
  for (const entry of entries) if (entry.status === 'cancelled') {
    located.push({ ...entry, beforeMessage: Math.min(entry.endMessage, list.length) })
  }
  for (let index = 0; index < list.length; index += 1) {
    const message = list[index]
    if (message.role !== 'assistant' || not(message.content)) continue
    const text = Array.isArray(message.content) ? extractUserContent(message.content).text : message.content
    const match = pending.findIndex((entry) => entry.beforeText === text && index >= (entry.afterMessage || 0))
    if (match === -1) continue
    // Missing reply anchors travel with the next matched reply, preserving order.
    for (const entry of pending.splice(0, match + 1)) located.push(Object.assign({}, entry, { beforeMessage: index }))
  }
  // Unfinished/orphaned records belong only to the end of the conversation.
  for (const entry of pending) located.push(Object.assign({}, entry, { beforeMessage: list.length }))
  return located.sort((a, b) => a.beforeMessage - b.beforeMessage)
}
function publishedHtmlByReply(list) {
  const replies = new Map(), pending = new Set(), files = new Map()
  for (const [index, message] of list.entries()) {
    if (message?.role === 'tool') {
      if (!pending.delete(message.tool_call_id) || message.error || message.isError ||
          message.name && message.name !== 'publish_files' || typeof message.content !== 'string' || message.content.length > 16 * 1024) continue
      let receipt
      try { receipt = JSON.parse(message.content) } catch (_) { continue }
      if (receipt?.type !== 'workspace-files' || receipt.version !== 1 || !Array.isArray(receipt.files) || receipt.files.length > 12) continue
      receipt.files.forEach((file, fileIndex) => {
        if (typeof file?.path !== 'string' || file.path.length > 512 || !/\.html?$/i.test(file.path)) return
        files.set(file.path, { toolCallId: message.tool_call_id, fileIndex, name: file.path.split('/').pop() })
      })
      continue
    }
    pending.clear()
    if (message?.role === 'assistant') {
      if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
        for (const call of message.tool_calls) if (typeof call?.id === 'string' && call.function?.name === 'publish_files') pending.add(call.id)
        continue
      }
      if (message.content && files.size) replies.set(index, [...files.values()])
    }
    files.clear()
  }
  return replies
}

function createRenderContext(session, list, runningHere, staticProcessHtml, start, end) {
  const timeline = Boolean(session && Array.isArray(session.processTimeline))
  const toolNames = new Map()
  for (const message of list || []) for (const call of message.tool_calls || []) toolNames.set(call.id, call.function.name)
  const first = start || 0
  const last = typeof end === 'number' ? end : (list || []).length
  const deliveryScope = createChatDeliveryScope(session)
  const deliveries = indexChatDeliveries(list || [], deliveryScope, first, last)
  const ctx = {
    toolNames,
    publishedHtml: session && !session.knowledgeBaseId ? publishedHtmlByReply(list || []) : new Map(),
    deliveryScope,
    deliveries,
    session: session || null,
    list: list || [],
    runningHere: Boolean(runningHere),
    staticProcessHtml: staticProcessHtml || '',
    start: first,
    end: last,
    timeline,
    remaining: timeline ? locateProcessTimeline(session.processTimeline, list || []) : null,
    processRendered: false,
    toolThinking: null,
    legacyCount: session ? (session.legacyMessageCount || 0) : 0,
    activeHtml: ''
  }
  if (ctx.timeline || ctx.start > 0) advanceToWindow(ctx, ctx.start)
  return ctx
}

/* 窗口外不建 DOM。时间线按已定位的回复索引筛选，旧会话仍按助手消息推进。 */
function advanceToWindow(ctx, start) {
  if (ctx.timeline) {
    ctx.remaining = ctx.remaining.filter((entry) => entry.beforeMessage >= start
      && (entry.beforeMessage < ctx.end || ctx.end === ctx.list.length))
    return
  }
  for (let index = 0; index < start; index += 1) {
    const message = ctx.list[index]
    if (message.role === 'assistant' && message.content) {
      ctx.processRendered = true
      break
    }
  }
}

/* 画第 index 条消息。以前这段是写死在 renderMessages 里的两个 for 循环，
   现在抽出来，首屏和历史回填共用同一份逻辑。 */
function renderToolCard(name, value) {
  if (!window.workflowChat) return
  const host = document.createElement('div')
  window.workflowChat.decorateToolResult(host, name, value)
  if (!host.childNodes.length) return
  const body = addBubble('assistant', '', { noActions: true })
  body.parentNode.classList.add('workflow-tool-card')
  body.appendChild(host)
}

function renderOneMessage(ctx, index) {
  const host = renderHost()
  const count = host.childNodes.length
  renderMessageContent(ctx, index)
  for (let i = count; i < host.childNodes.length; i++) {
    const child = host.childNodes[i]
    if (child.dataset) child.dataset.chatMessageIndex = String(index)
  }
}

function renderMessageContent(ctx, index) {
  const message = ctx.list[index]
  if (not(message)) return
  const toolName = message.name || ctx.toolNames.get(message.tool_call_id)
  if (message.role === 'tool') {
    renderToolCard(toolName, message.content)
    renderChatDeliveries(ctx.deliveryScope, ctx.deliveries.results.get(index))
  }
  if (ctx.timeline) {
    while (ctx.remaining.length && ctx.remaining[0].beforeMessage === index) {
      const entry = ctx.remaining.shift()
      if (entry.html || entry.status) addThinkingBlock(entry.html, entry, ctx.session)
    }
    if (message.role === 'user') addUserBubble(message.content, message.elapsedMs, message.sentAt)
    if (message.role === 'tool' && message.content && index < ctx.legacyCount) {
      const content = document.createElement('div')
      appendProcessToolResult(content, message.name || '工具', message.content)
      addThinkingBlock(content.innerHTML)
    }
    if (message.role !== 'assistant' || not(message.content)) return
    const text = Array.isArray(message.content) ? extractUserContent(message.content).text : message.content
    if (text || hasUiBlocks(message)) renderAssistantMessage(ctx, index, text)
    return
  }
  if (message.role === 'user') {
    ctx.toolThinking = null
    addUserBubble(message.content, message.elapsedMs, message.sentAt)
  }
  if (message.role === 'assistant' && message.content) {
    ctx.toolThinking = null
    const assistantText = Array.isArray(message.content) ? extractUserContent(message.content).text : message.content
    if (assistantText || hasUiBlocks(message)) {
      if (not(ctx.processRendered) && ctx.staticProcessHtml) {
        addThinkingBlock(ctx.staticProcessHtml)
        ctx.processRendered = true
      }
      renderAssistantMessage(ctx, index, assistantText)
    }
  }
  if (message.role === 'tool' && message.content) {
    /* 旧数据只有会话级过程 HTML：仍在工具原位置恢复结果，不能全部隐藏。 */
    if (not(ctx.toolThinking)) {
      const details = document.createElement('details')
      details.className = 'thinking-block'
      const summary = document.createElement('summary')
      summary.textContent = '\u601d\u8003\u8fc7\u7a0b'
      const content = document.createElement('div')
      content.className = 'thinking-content'
      details.appendChild(summary)
      details.appendChild(content)
      renderHost().appendChild(details)
      ctx.toolThinking = content
    }
    const block = document.createElement('div')
    block.className = 'thinking-tool-result'
    block.textContent = '\u5de5\u5177\u7ed3\u679c\n' + message.content
    ctx.toolThinking.appendChild(block)
  }
}

// Keep ordinary replies on their existing rendering path. Mixed messages keep
// Markdown text and UI blocks in order, without giving model data access to DOM
// construction or arbitrary scripts. UI-only/mixed message actions stay disabled
// until message-targeted transitions can safely handle these new block types.
function hasUiBlocks(message) {
  return Boolean(message && Array.isArray(message.content) && message.content.some(part => part && part.type === 'ui'))
}
function appendPublishedHtml(ctx, index, body) {
  if (!generativeUiChat || !ctx.session?.id) return
  for (const { toolCallId, fileIndex, name } of ctx.publishedHtml.get(index) || []) {
    const host = document.createElement('div')
    host.className = 'gui-published-html'
    body.appendChild(host)
    generativeUiChat.addPublished(host, { sessionId: ctx.session.id, toolCallId, fileIndex }, name)
  }
}

function renderAssistantMessage(ctx, index, text) {
  const message = ctx.list[index]
  if (!hasUiBlocks(message)) {
    if (text) {
      const body = addBubble('assistant', text, { markdown: true })
      if (message.rewritten === true) {
        const label = document.createElement('span')
        label.className = 'muted'
        label.textContent = '重新组织的回答（未执行工具）'
        body.parentNode.insertBefore(label, body)
      }
      linkInlineOfficeFiles(body, ctx.deliveryScope)
      appendPublishedHtml(ctx, index, body)
    }
    return
  }
  const body = addBubble('assistant', '', { markdown: true, noActions: true })
  const wrapper = body.parentNode
  wrapper.classList.add('gui-chat-bubble')
  body.textContent = ''
  body.dataset.raw = text || ''
  const group = generativeUiChat && generativeUiChat.group(wrapper, Boolean(text))
  let pendingText = ''
  function appendText() {
    if (!pendingText) return
    const element = document.createElement('div')
    element.className = 'gui-chat-text'
    setBubbleText(element, pendingText, true)
    body.appendChild(element)
    linkInlineOfficeFiles(element, ctx.deliveryScope)
    pendingText = ''
  }
  for (let partIndex = 0; partIndex < message.content.length; partIndex += 1) {
    const part = message.content[partIndex]
    if (part && part.type === 'text' && typeof part.text === 'string') { pendingText += part.text; continue }
    if (!part || part.type !== 'ui') continue
    appendText()
    const host = document.createElement('div')
    host.className = 'gui-chat-slot'
    body.appendChild(host)
    if (generativeUiChat && ctx.session && ctx.session.id) generativeUiChat.addSlot(host, group, ctx.session.id, ctx.list, index, partIndex)
    else { host.setAttribute('role', 'status'); host.textContent = '此界面暂不可用。' }
  }
  appendText()
  appendPublishedHtml(ctx, index, body)
}

/* 一段消息画完后的收尾：把剩下没定位到的过程块补在最末（仍在离屏目标里画）。 */
function flushRenderContext(ctx) {
  if (ctx.timeline) {
    const remaining = ctx.remaining
    ctx.remaining = []
    for (const entry of remaining) {
      if (ctx.runningHere && !entry.beforeText && !entry.status) ctx.activeHtml += entry.html || ''
      else if (entry.html || entry.status) addThinkingBlock(entry.html, entry, ctx.session)
    }
    return
  }
  if (not(ctx.processRendered) && ctx.staticProcessHtml) addThinkingBlock(ctx.staticProcessHtml)
}

function renderRange(ctx, from, to) {
  for (let index = from; index < to; index += 1) renderOneMessage(ctx, index)
}

function renderMessages(session) {
  flushProcessSaves()
  historyToken += 1
  cancelHistoryFill()
  clearMessages()
  state.currentAssistant = null
  state.currentThinking = null
  clearWaitingTimer()
  const list = session && Array.isArray(session.messages) ? session.messages : []
  const processHtml = session && session.processHtml ? session.processHtml : ''
  if (window.agentUI) window.agentUI.planFromMessages(list, session && session.processTimeline)
  if (list.length === 0 && !(window.workflowChat && window.workflowChat.hasRuns(session)) && not(currentRunning()) && window.agentUI) {
    window.agentUI.empty(messagesContent(), getProjectName(session ? (session.scope === 'project' ? session.projectId : '') : state.activeProjectId))
  }
  if (session && session.memory && session.memory.text) {
    const memoryDetails = document.createElement('details')
    memoryDetails.className = 'thinking-block memory-block'
    const memorySummary = document.createElement('summary')
    memorySummary.textContent = '历史记忆 (' + (session.memory.compressedCount || 0) + ')'
    const memoryContent = document.createElement('div')
    memoryContent.className = 'thinking-content'
    memoryContent.textContent = session.memory.text
    memoryDetails.appendChild(memorySummary)
    memoryDetails.appendChild(memoryContent)
    messagesContent().appendChild(memoryDetails)
  }
  /* 这条会话正在跑 → 过程还在长：不要再摆一份静态快照（否则会变成两块，一块是切走时的
     旧内容、一块是新的空块），直接把已有内容接进「进行中」的块，后续增量往里续写。 */
  const runningHere = Boolean(session && session.id === state.currentSessionId && currentRunning())
  const seedHtml = runningHere && session && session.processHtml ? session.processHtml : ''
  const staticProcessHtml = runningHere ? '' : processHtml
  const total = list.length
  const start = total > HISTORY_WINDOW ? total - HISTORY_WINDOW : 0
  if (session && session.id) historyStarts.set(session.id, start)
  const ctx = createRenderContext(session, list, runningHere, staticProcessHtml, start)
  /* 首屏也走离屏 fragment：一条消息一个 scrollToBottom 的写法，光是强制布局就够呛。 */
  const fragment = document.createDocumentFragment()
  renderTarget = fragment
  try {
    /* 老会话把早期的过程存成一整段 HTML（legacyProcessHtml），只在窗口覆盖到会话
       开头时才有它的位置；窗口是从中间切进来的，它就属于还没画的那部分历史。 */
    if (start === 0 && session && session.legacyProcessHtml) addThinkingBlock(session.legacyProcessHtml)
    renderRange(ctx, start, total)
    flushRenderContext(ctx)
    if (!runningHere && list.length && session?.lastExecution?.status === 'failed') renderFailedTurn(session)
    if (!runningHere && session && workspaceRejections.has(session.id)) renderWorkspaceRejection(session)
    if (session && attachmentRejections.has(session)) {
      const body = addBubble('error', '有一条消息因附件不可用而未发送。请移除失效附件，或重新添加后再发送。', { noActions: true })
      body.parentNode.dataset.attachmentRejection = ''
    }
  } finally {
    renderTarget = null
  }
  messagesContent().appendChild(fragment)
  renderLiveChatDeliveries(session, runningHere ? ctx.deliveries.seen : undefined)
  if (runningHere) {
    /* 之前的游离累积区已经同步进 processHtml，接着画就够，别再单独记一份 */
    dropProcessRecord(session.id)
    resumeThinking(ctx.timeline ? ctx.activeHtml : seedHtml)
    const reply = liveReplies.get(session.id)
    if (reply?.text) {
      const body = beginAssistant()
      body.dataset.requestId = reply.requestId
      body.dataset.raw = reply.text
      scheduleStreamPaint(body)
    }
    scheduleWaitingHint()
  }
  if (window.workflowChat) window.workflowChat.mountRun(session, messagesContent())
  if (window.agentUI && window.agentUI.positionPlan) window.agentUI.positionPlan()
  /* 先把「载入更早」入口插好再滚到底：两件事都要读布局，反过来的话就是两次强制布局。 */
  syncHistoryMore()
  scrollToBottom(true)
  if (session && !currentRunning() && !ctx.timeline) renderedConversation = { id: session.id, session, messages: session.messages, memory: session.memory, processTimeline: session.processTimeline, processHtml: session.processHtml, updatedAt: session.updatedAt }
}

/* 顶部「载入更早」入口：剩余条数、忙碌态都在这里统一刷新。 */
function syncHistoryMore() {
  const host = messagesContent()
  if (not(host)) return
  const session = currentSession()
  const start = session && session.id ? (historyStarts.get(session.id) || 0) : 0
  let button = host.querySelector('.history-more')
  if (not(session) || start <= 0) {
    if (button) button.remove()
    return
  }
  if (not(button)) {
    button = document.createElement('button')
    button.type = 'button'
    button.className = 'history-more'
    button.addEventListener('click', function () { loadEarlierMessages() })
    host.insertBefore(button, host.firstChild)
  }
  const busy = Boolean(historyJob)
  button.disabled = busy
  button.dataset.remaining = String(start)
  button.classList.toggle('is-busy', busy)
  button.textContent = busy ? '正在载入更早的消息…' : '载入更早的消息（还有 ' + start + ' 条）'
}

function cancelHistoryFill() {
  if (not(historyJob)) return
  if (generativeUiChat) generativeUiChat.disposeWithin(historyJob.frag)
  historyJob.cancelled = true
  historyJob = null
}

/* 回填一批更早的消息：分片只建 frag，全部画完才挂上去，所以中途不产生任何布局。 */
function loadEarlierMessages() {
  if (historyJob) return
  const session = currentSession()
  if (not(session) || not(Array.isArray(session.messages))) return
  const list = session.messages
  const start = historyStarts.get(session.id) || 0
  if (start <= 0) { syncHistoryMore(); return }
  const from = Math.max(0, start - HISTORY_PAGE)
  const staticHtml = from === 0 ? (session.processHtml || '') : ''
  const ctx = createRenderContext(session, list, false, staticHtml, from, start)
  /* from 为 0 说明历史从头补起，会话级过程 HTML 该画在这批的最前面。 */
  if (from === 0 && not(ctx.timeline)) ctx.processRendered = false
  historyJob = {
    session, list, from, to: start, index: from,
    ctx,
    /* 补到会话开头时，早期那整段 legacy 过程 HTML 也该落在这一批的最前面 */
    pendingLegacy: from === 0 ? (session.legacyProcessHtml || '') : '',
    frag: document.createDocumentFragment(),
    token: historyToken,
    cancelled: false
  }
  syncHistoryMore()
  fillEarlier(historyJob)
}

function fillEarlier(job) {
  if (job.cancelled || job.token !== historyToken) return
  const deadline = performance.now() + HISTORY_FRAME_MS
  const previous = renderTarget
  renderTarget = job.frag
  try {
    if (job.pendingLegacy) {
      addThinkingBlock(job.pendingLegacy)
      job.pendingLegacy = ''
    }
    while (job.index < job.to) {
      renderOneMessage(job.ctx, job.index)
      job.index += 1
      if ((job.index & 3) === 0 && performance.now() > deadline) break
    }
    if (job.index >= job.to) flushRenderContext(job.ctx)
  } finally {
    renderTarget = previous
  }
  if (job.index < job.to) {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(function () { fillEarlier(job) })
    else setTimeout(function () { fillEarlier(job) }, 16)
    return
  }
  commitEarlier(job)
}

function commitEarlier(job) {
  if (job.cancelled || job.token !== historyToken) return
  const host = messagesContent()
  const scroller = byId('messages')
  /* 前置插入会让 scrollTop 一起跳，先记住「离底部还有多远」，插完再补回来，
     用户正在看的那屏内容就不会动。 */
  const distanceToBottom = scroller ? scroller.scrollHeight - scroller.scrollTop : 0
  const head = (host && (host.querySelector('.memory-block') || host.querySelector('.history-more'))) || null
  const before = head ? head.nextSibling : (host ? host.firstChild : null)
  if (host) host.insertBefore(job.frag, before)
  historyStarts.set(job.session.id, job.from)
  historyJob = null
  if (window.workflowChat) window.workflowChat.mountRun(job.session, host)
  if (scroller) scroller.scrollTop = scroller.scrollHeight - distanceToBottom
  syncHistoryMore()
}

/* 滚到顶自动补一批（顶部还有入口可点，两条路都通）。 */
function bindHistoryAutoLoad() {
  const scroller = byId('messages')
  if (not(scroller) || scroller.__historyBound) return
  scroller.__historyBound = true
  let ticking = false
  scroller.addEventListener('scroll', function () {
    if (ticking) return
    ticking = true
    const run = function () {
      ticking = false
      if (scroller.scrollTop > 80) return
      const session = currentSession()
      if (not(session) || not(session.id)) return
      if ((historyStarts.get(session.id) || 0) <= 0) return
      loadEarlierMessages()
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
    else setTimeout(run, 16)
  }, { passive: true })
}

/* 切项目上下文 = 写设置 + 刷状态，两趟服务端往返 + 一堆设置面板重绘。
   调用方一律不等它：先把这一屏消息画出来，别的随后再说。 */
let projectContextSwitch = Promise.resolve()
function switchProjectContext(project, sessionId) {
  if (not(project)) return Promise.resolve()
  projectContextSwitch = projectContextSwitch.then(async () => {
    if (state.currentSessionId !== sessionId) return
    const workspacePath = (project.folders || [])[0] || state.workspacePath
    if ((state.settings?.currentProjectId || '') === project.id && state.settings?.workspacePath === workspacePath) return
    try {
      state.settings = await window.dsh.saveSettings({ currentProjectId: project.id, workspacePath })
      if (state.currentSessionId === sessionId) await refreshState()
    } catch (error) {}
  })
  return projectContextSwitch
}

async function selectSession(sessionId) {
  if(window.workflowUI)window.workflowUI.hide()
  if (window.knowledgeUI) { window.knowledgeUI.hide(); byId('contentFrame').classList.remove('hidden') }
  const center = byId('capabilityCenter')
  if (center && !center.classList.contains('hidden')) {
    center.classList.add('hidden')
    byId('contentFrame').classList.remove('hidden')
    byId('app').classList.remove('capabilities-open')
    byId('openCustomize').removeAttribute('aria-current')
  }
  const session = findSessionById(sessionId)
  if (not(session)) return
  const settings = state.settings || {}
  let pendingProjectSwitch = null
  if (session.scope === 'recent') {
    state.activeProjectId = ''
    state.workspacePath = session.knowledgeBaseId ? session.workspacePath || '' : recentWorkspaceFor()
    if (!session.knowledgeBaseId && state.workspacePath) {
      pendingProjectSwitch = { id: '', folders: [state.workspacePath] }
    }
  } else {
    state.activeProjectId = session.projectId
    pendingProjectSwitch = (settings.projects || []).find((item) => item.id === session.projectId)
  }
  const shown=renderedConversation
  if(state.currentSessionId===sessionId&&shown&&shown.id===sessionId&&shown.session===session&&shown.messages===session.messages&&shown.memory===session.memory&&shown.processTimeline===session.processTimeline&&shown.processHtml===session.processHtml&&shown.updatedAt===session.updatedAt&&!currentRunning()&&!state.liveRun&&!pendingProcessSaves.has(sessionId)){
    // Returning from a module to an unchanged idle conversation does not rebuild Markdown
    // or push the entire history back to storage. Still reconcile actual execution state.
    syncRunningState().then(()=>flushPendingMessage()).catch(()=>{})
    if(state.pendingMessages.length>0)scheduleQueueFlush()
    applyRunState()
    markSessionRead(sessionId)
    switchProjectContext(pendingProjectSwitch, sessionId)
    return
  }
  if (state.currentSessionId !== sessionId) {
    if (state.currentSessionId) {
      rememberVisibleReply(state.currentSessionId)
      composerDrafts.set(state.currentSessionId, composerMessage())
    }
    restoreComposer(composerDrafts.get(sessionId))
  }
  state.currentSessionId = sessionId
  saveCurrentSessionId(sessionId)
  /* 换会话前先丢掉上一个会话留下的「思考中」引用（它们是上一个会话的 DOM 节点，
     留着会让 beginThinking 复用到一个已经不在文档里的块）。 */
  state.currentThinking = null
  state.currentThinkingDetails = null
  clearWaitingTimer()
  /* 本窗口没有连续跟踪这条会话的流 —— 它跑完时要从权威消息重画一次，
     否则「切走期间丢掉的增量」会留下一条半截回答。 */
  state.liveRun = false
  const fresh = findSessionById(sessionId)
  renderMessages(fresh)
  if (fresh) restoreConversation(fresh)
  renderWorkspaceList()
  markSessionRead(sessionId)
  /* 换会话时必须跟宿主对一次表：上一个会话跑完但事件没到（断线/错过 finished）时，
     发送按钮会一直停在「停止」态、新消息只能排队 —— 用户报的「切换会话后不能发送」。
     对了表后把「当前会话」积压的队列冲出去（别的会话的队列等切回去再说）。 */
  syncRunningState().then(() => flushPendingMessage()).catch(() => {})
  if (state.pendingMessages.length > 0) scheduleQueueFlush()
  /* 换了会话 = 换了「谁在跑」的参照物，发送/停止按钮和提示条都要重算 */
  applyRunState()
  setStatus('\u4f1a\u8bdd\u5df2\u5207\u6362')
  /* 首屏已经画完，这时候再去切项目上下文，网络多慢都不影响用户看到内容。 */
  switchProjectContext(pendingProjectSwitch, sessionId)
}

async function renameSession(session) {
  if (not(session)) return
  const title = await promptText('\u4f1a\u8bdd\u6807\u9898', session.title || '\u65b0\u4f1a\u8bdd')
  if (not(title)) return
  session.title = title
  session.updatedAt = new Date().toISOString()
  saveSessionStore()
  renderWorkspaceList()
  setStatus('\u4f1a\u8bdd\u6807\u9898\u5df2\u4fee\u6539')
}

function getProjectName(projectId) {
  const settings = state.settings || {}
  const project = (settings.projects || []).find((item) => item.id === projectId)
  return project ? (project.name || workspaceLabel((project.folders || [])[0])) : ''
}

async function deleteSession(session) {
  if (not(session)) return
  if (isSessionRunning(session.id)) { setStatus('请先停止该会话再删除'); return }
  const confirmed = await confirmDialog('\u786e\u5b9a\u5220\u9664\u8fd9\u4e2a\u4f1a\u8bdd\uff1f')
  if (not(confirmed)) return
  try { await window.dsh.knowledgeRequest('delete-session',{sessionId:session.id}) } catch(error) { setStatus('删除失败：'+error.message); return }
  try { const files=JSON.parse(localStorage.getItem('dsh-panel-session-files')||'{}');delete files[session.id];localStorage.setItem('dsh-panel-session-files',JSON.stringify(files)) } catch(_) {}
  for (const key of Object.keys(sessionStore)) {
    if (Array.isArray(sessionStore[key])) {
      sessionStore[key] = sessionStore[key].filter((item) => item.id !== session.id)
    }
  }
  saveSessionStore()
  if(window.knowledgeUI)window.knowledgeUI.refresh()
  if (state.currentSessionId === session.id) {
    state.currentSessionId = ''
    saveCurrentSessionId('')
    renderMessages(null)
  }
  renderWorkspaceList()
  setStatus('\u4f1a\u8bdd\u5df2\u5220\u9664')
}

let confirmPriorFocus = null
const confirmBacklog = []
function confirmDialog(message, options) {
  const opts = options || {}
  if (opts.signal && opts.signal.aborted) return Promise.resolve(false)
  if (state.confirmResolver) return new Promise(resolve => {
    const item = { message, options, resolve(value) { if (opts.signal) opts.signal.removeEventListener('abort', abort); resolve(value) } }
    const abort = () => { const index = confirmBacklog.indexOf(item); if (index >= 0) { confirmBacklog.splice(index, 1); item.resolve(false) } }
    confirmBacklog.push(item)
    if (opts.signal) opts.signal.addEventListener('abort', abort, { once: true })
  })
  confirmPriorFocus=document.activeElement
  return new Promise((resolve) => {
    const finish = value => { if (opts.signal) opts.signal.removeEventListener('abort', abort); resolve(value) }
    const abort = () => { if (state.confirmResolver === finish) resolveConfirm(false) }
    state.confirmResolver = finish
    if (opts.signal) opts.signal.addEventListener('abort', abort, { once: true })
    byId('confirmTitle').textContent = opts.cancel === false ? '\u63d0\u793a' : '\u786e\u8ba4'
    byId('confirmMessage').textContent = message || '\u786e\u8ba4\u64cd\u4f5c\uff1f'
    const cancel = byId('confirmCancel')
    if (opts.cancel === false) cancel.classList.add('hidden')
    else cancel.classList.remove('hidden')
    byId('confirmModal').classList.remove('hidden')
    if(typeof cancel.focus==='function')(opts.cancel===false?byId('confirmOk'):cancel).focus()
  })
}

function alertDialog(message) {
  return confirmDialog(message, { cancel: false })
}

function resolveConfirm(value) {
  if (not(state.confirmResolver)) return
  const resolver = state.confirmResolver
  state.confirmResolver = null
  byId('confirmModal').classList.add('hidden')
  if(confirmPriorFocus&&confirmPriorFocus.isConnected&&typeof confirmPriorFocus.focus==='function')confirmPriorFocus.focus()
  resolver(value)
  const next=confirmBacklog.shift();if(next)confirmDialog(next.message,next.options).then(next.resolve)
  else {const prior=confirmPriorFocus;setTimeout(()=>{if(!state.confirmResolver&&prior&&prior.isConnected&&typeof prior.focus==='function')prior.focus()},0)}
}
window.appDialogs={confirm:confirmDialog,prompt:promptText,alert:alertDialog}

/* ---------- 授权（approval）策略 ----------
   两档记忆，命中即自动批准，不再弹窗：
   - 会话级：session.approvals 存 kind（command / write / edit），跟着会话对象走；
     新建会话天然是空的，等于恢复询问。
   - 全局级：settings.approvalAllow 存 signature（例如 command:npm），持久化，可在设置里清空。
   服务端只负责「问」，本层负责「答」，所以策略全部收敛在这里。 */

const APPROVAL_KIND_LABELS = {
  command: '\u8fd0\u884c\u547d\u4ee4',
  write: '\u5199\u5165\u6587\u4ef6',
  edit: '\u7f16\u8f91\u6587\u4ef6'
}

function sessionApprovals(session) {
  if (not(session)) return []
  if (not(Array.isArray(session.approvals))) session.approvals = []
  return session.approvals
}

function globalApprovals() {
  const settings = state.settings || {}
  return Array.isArray(settings.approvalAllow) ? settings.approvalAllow : []
}

function approvalGrant(request, session) {
  const kind = String(request.kind || 'command')
  const signature = String(request.signature || '')
  if (sessionApprovals(session).indexOf(kind) !== -1) return 'session'
  if (signature !== '' && globalApprovals().indexOf(signature) !== -1) return 'global'
  return ''
}

/* 授权弹窗。sessionLabel 只有「后台会话」的请求才带 —— 那时用户正看着另一条会话，
   弹窗必须点明是谁在等授权，否则不知道按下去会发生什么。 */
function approvalDialog(request, sessionLabel) {
  return new Promise((resolve) => {
    const kind = String(request.kind || 'command')
    const program = String(request.program || '')
    const signature = String(request.signature || '')
    const canAlways = kind === 'command' && program !== ''
    state.approvalResolver = resolve
    byId('approvalTitle').textContent = '需要确认：' + (APPROVAL_KIND_LABELS[kind] || '执行操作')
    byId('approvalKind').textContent = (APPROVAL_KIND_LABELS[kind] || '\u64cd\u4f5c') +
      (sessionLabel ? '\uff08\u6765\u81ea\u4f1a\u8bdd\uff1a' + sessionLabel + '\uff09' : '')
    const sigNode = byId('approvalSignature')
    sigNode.textContent = signature
    if (signature === '') sigNode.classList.add('hidden')
    else sigNode.classList.remove('hidden')
    byId('approvalDetail').textContent = String(request.detail || request.title || '').trim()
    const always = byId('approvalAlways')
    always.textContent = canAlways ? '\u59cb\u7ec8\u5141\u8bb8 ' + program : '\u59cb\u7ec8\u5141\u8bb8'
    if (canAlways) always.classList.remove('hidden')
    else always.classList.add('hidden')
    byId('approvalNote').textContent = canAlways
      ? '\u300c\u672c\u4f1a\u8bdd\u90fd\u5141\u8bb8\u300d= \u5f53\u524d\u4f1a\u8bdd\u5185\u540e\u7eed\u6240\u6709\u547d\u4ee4\u90fd\u4e0d\u518d\u8be2\u95ee\uff1b\u300c\u59cb\u7ec8\u5141\u8bb8\u300d\u53ea\u653e\u884c ' + program + '\uff0c\u5e76\u4f1a\u5199\u8fdb\u8bbe\u7f6e\u91cc\u7684\u653e\u884c\u6e05\u5355\u3002'
      : '\u300c\u672c\u4f1a\u8bdd\u90fd\u5141\u8bb8\u300d= \u5f53\u524d\u4f1a\u8bdd\u5185\u540c\u7c7b\u64cd\u4f5c\u4e0d\u518d\u8be2\u95ee\u3002'
    state.approvalFocus = document.activeElement
    byId('approvalModal').classList.remove('hidden')
    byId('approvalOnce').focus()
  })
}

function resolveApproval(approved, scope) {
  if (not(state.approvalResolver)) return
  const resolver = state.approvalResolver
  state.approvalResolver = null
  byId('approvalModal').classList.add('hidden')
  if (state.approvalFocus && typeof state.approvalFocus.focus === 'function') state.approvalFocus.focus()
  state.approvalFocus = null
  resolver(approved == null ? null : { approved: approved === true, scope: scope || 'once' })
}

/* 授权请求的统一入口：排队拿弹窗。
   弹窗一次只能显示一个（approvalDialog 用单槽 state.approvalResolver），而并发之后
   两条会话完全可能同时要授权 —— 后到的若直接抢槽，先弹的那个 resolver 就被顶掉，
   那条会话会一直卡到服务端 5 分钟超时被拒（用户看不见任何提示）。所以排队。 */
function requestApproval(request, sessionLabel, requestId) {
  return new Promise((resolve) => {
    state.approvalQueue.push({
      request: request,
      sessionLabel: sessionLabel || '',
      requestId: String(requestId || ''),
      resolve: resolve
    })
    pumpApprovalQueue()
  })
}

async function pumpApprovalQueue() {
  if (state.approvalBusy === true) return
  if (state.approvalQueue.length === 0) return
  state.approvalBusy = true
  const item = state.approvalQueue.shift()
  state.approvalCurrentId = item.requestId || ''
  try {
    const decision = await approvalDialog(item.request, item.sessionLabel)
    item.resolve(decision)
  } finally {
    state.approvalCurrentId = ''
    state.approvalBusy = false
  }
  pumpApprovalQueue()
}

function expireApproval(approvalId) {
  const id = String(approvalId || '')
  if (id === '') return
  if (state.approvalCurrentId === id) resolveApproval(null)
  const rest = []
  for (const item of state.approvalQueue) {
    if (item.requestId === id) item.resolve(null)
    else rest.push(item)
  }
  state.approvalQueue = rest
}

/* 能力缺失弹窗：显示缺失详情，可直达设置→插件 */
function showCapabilityModal(text) {
  byId('capabilityText').textContent = String(text || '')
  byId('capabilityModal').classList.remove('hidden')
}

function hideCapabilityModal() {
  byId('capabilityModal').classList.add('hidden')
}

/* 链接一律走系统默认浏览器：桌面壳经 IPC，浏览器模式开新标签 */
function openExternalLink(target) {
  const link = String(target || '')
  if (not(/^https?:\/\//i.test(link))) return false
  if (window.dsh && typeof window.dsh.openExternal === 'function') {
    window.dsh.openExternal(link).catch(() => {})
  } else {
    window.open(link, '_blank', 'noopener')
  }
  return true
}

/* 当前软件自己的地址。
   桌面壳的窗口本身就是从本地服务 loadURL 起来的（shell/main.js 的 resolvedServiceUrl），
   浏览器里更是直接访问这个地址 —— 所以 location.origin 就是「当前软件的链接」。
   开发模式（src/main/main.js 直接 load file://）拿不到链接，返回空串让调用方兜底。 */
function appLink() {
  try {
    const loc = window.location
    if (not(loc) || not(loc.protocol)) return ''
    if (loc.protocol !== 'http:' && loc.protocol !== 'https:') return ''
    const origin = String(loc.origin || '')
    if (origin === '' || origin === 'null') return ''
    return origin + '/'
  } catch (error) {
    return ''
  }
}

/* 刷新整页。整页就是一个网页（桌面壳也是 loadURL 起来的），所以刷新 = reload。
   跑任务时也能刷：跑的是服务端常驻循环，刷新后 init() 会对表把运行状态接回来。 */
function reloadPage() {
  setStatus('\u6b63\u5728\u5237\u65b0\u9875\u9762')
  try {
    window.location.reload()
  } catch (error) {
    try { window.location.href = window.location.href } catch (inner) {}
  }
}

/* 转发：把当前软件的链接复制到剪贴板 + 丢给系统默认浏览器。
   剪贴板没权限（浏览器非安全上下文）就只打开，不拦着。 */
async function sharePageLink() {
  const link = appLink()
  if (link === '') {
    setStatus('\u5f53\u524d\u73af\u5883\u62ff\u4e0d\u5230\u53ef\u5206\u4eab\u7684\u94fe\u63a5')
    return
  }
  const copied = await copyToClipboard(link)
  const opened = openExternalLink(link)
  if (opened) setStatus(copied ? '\u94fe\u63a5\u5df2\u590d\u5236\uff0c\u5df2\u5728\u6d4f\u89c8\u5668\u6253\u5f00' : '\u5df2\u5728\u6d4f\u89c8\u5668\u6253\u5f00\uff1a' + link)
  else setStatus(link)
}

function approvalDenyScope() {
  resolveApproval(false, 'once')
}

async function rememberApproval(scope, request, session) {
  if (scope === 'session') {
    const kind = String(request.kind || 'command')
    const list = sessionApprovals(session)
    if (list.indexOf(kind) === -1) {
      list.push(kind)
      saveSessionStore()
    }
    return
  }
  if (scope === 'always') {
    const signature = String(request.signature || '')
    if (signature === '') return
    const list = globalApprovals().slice()
    if (list.indexOf(signature) === -1) {
      list.push(signature)
      state.settings = await window.dsh.saveSettings({ approvalAllow: list })
      renderApprovalAllow()
    }
  }
}

function renderApprovalAllow() {
  const list = byId('approvalAllowList')
  if (not(list)) return
  list.textContent = ''
  const items = globalApprovals()
  if (items.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'muted'
    empty.textContent = '\u6682\u65e0\uff08\u6388\u6743\u65f6\u9009\u300c\u59cb\u7ec8\u5141\u8bb8\u300d\u4f1a\u52a0\u5230\u8fd9\u91cc\uff09'
    list.appendChild(empty)
    return
  }
  for (const item of items) {
    const chip = document.createElement('span')
    chip.className = 'approval-allow-item'
    chip.textContent = item
    list.appendChild(chip)
  }
}

async function clearApprovalAllow() {
  if (globalApprovals().length === 0) {
    setStatus('\u653e\u884c\u6e05\u5355\u672c\u6765\u5c31\u662f\u7a7a\u7684')
    return
  }
  state.settings = await window.dsh.saveSettings({ approvalAllow: [] })
  renderApprovalAllow()
  setStatus('\u653e\u884c\u6e05\u5355\u5df2\u6e05\u7a7a')
}

function placeContextMenu(menu, event) {
  const rect = event.currentTarget.getBoundingClientRect()
  menu.classList.remove('hidden')
  const width = menu.offsetWidth || 120
  let left = rect.right - width
  const viewport = window.innerWidth || 0
  if (viewport && left > viewport - width - 8) left = viewport - width - 8
  if (left < 8) left = 8
  menu.style.left = left + 'px'
  menu.style.top = (rect.bottom + 4) + 'px'
}

function openSessionMenu(session, event) {
  state.menuSession = session
  if (byId('sessionMenuPin')) byId('sessionMenuPin').textContent = session.pinned ? '取消置顶' : '置顶会话'
  placeContextMenu(byId('sessionMenu'), event)
  event.stopPropagation()
}

function closeSessionMenu() {
  const menu = byId('sessionMenu')
  if (menu) menu.classList.add('hidden')
  state.menuSession = null
}

async function archiveSession(session) {
  if (not(session)) return
  const ok = await confirmDialog('\u786e\u5b9a\u5f52\u6863\u8fd9\u4e2a\u4f1a\u8bdd\u5417\uff1f\u5f52\u6863\u540e\u4e0d\u518d\u5728\u9879\u76ee\u548c\u6700\u8fd1\u663e\u793a\u3002')
  if (not(ok)) return
  session.archived = true
  session.updatedAt = new Date().toISOString()
  saveSessionStore()
  if (state.currentSessionId === session.id) {
    state.currentSessionId = ''
    saveCurrentSessionId('')
    renderMessages(null)
  }
  closeSessionMenu()
  renderWorkspaceList()
  setStatus('\u4f1a\u8bdd\u5df2\u5f52\u6863')
}

function openProjectMenu(project, event) {
  closeSessionMenu()
  state.menuProject = project
  placeContextMenu(byId('projectMenu'), event)
  event.stopPropagation()
}

function closeProjectMenu() {
  const menu = byId('projectMenu')
  if (menu) menu.classList.add('hidden')
  state.menuProject = null
}

function closeAllMenus() {
  closeSessionMenu()
  closeProjectMenu()
}

async function renameProject(project) {
  if (not(project)) return
  const settings = state.settings || {}
  const fallback = project.name || workspaceLabel((project.folders || [])[0])
  const name = await promptText('\u5de5\u4f5c\u533a\u540d\u79f0', fallback)
  if (not(name)) return
  const projects = (settings.projects || []).map((item) => {
    if (item.id !== project.id) return item
    return Object.assign({}, item, { name })
  })
  state.settings = await window.dsh.saveSettings({ projects })
  renderWorkspaceList()
  setStatus('\u5de5\u4f5c\u533a\u5df2\u91cd\u547d\u540d')
}

async function deleteProject(project) {
  if (not(project)) return
  const settings = state.settings || {}
  const label = project.name || workspaceLabel((project.folders || [])[0]) || '\u672a\u547d\u540d'
  const ok = await confirmDialog('\u786e\u5b9a\u5220\u9664\u5de5\u4f5c\u533a\u300c' + label + '\u300d\u5417\uff1f\u8be5\u5de5\u4f5c\u533a\u4e0b\u7684\u4f1a\u8bdd\u4e5f\u4f1a\u4e00\u5e76\u5220\u9664\u3002')
  if (not(ok)) return
  const projects = (settings.projects || []).filter((item) => item.id !== project.id)
  const currentSession = findSessionById(state.currentSessionId)
  const sessionBelongedHere = currentSession && currentSession.projectId === project.id
  delete sessionStore[project.id]
  delete state.expandedProjects[project.id]
  const patch = { projects }
  if (settings.currentProjectId === project.id) {
    const nextProject = projects[0] || null
    patch.currentProjectId = nextProject ? nextProject.id : ''
    if (nextProject) patch.workspacePath = (nextProject.folders || [])[0] || state.workspacePath
  }
  state.settings = await window.dsh.saveSettings(patch)
  saveSessionStore()
  if (state.activeProjectId === project.id) state.activeProjectId = patch.currentProjectId || ''
  if (sessionBelongedHere) {
    state.currentSessionId = ''
    saveCurrentSessionId('')
    renderMessages(null)
  }
  await refreshState()
  setStatus('\u5de5\u4f5c\u533a\u5df2\u5220\u9664')
}

/* 侧边栏高频列表（项目/会话）的两处开销，2026-11-04 优化：
   ① 图标原来每次 innerHTML = SVG 字符串，重建一次要解析上千个 svg；改成缓存节点的 cloneNode；
   ② 展开/收起原来走 renderWorkspaceList 整列重建（项目 + 会话 + 聊天全删重插，一次 7000+ 节点）；
      现在只动被点的那一个项目节点。 */
function setIcon(button, name) {
  if (not(button)) return
  const node = window.iconNode ? window.iconNode(name) : null
  button.textContent = ''
  /* 拿不到缓存节点（比如 smoke 的精简 DOM 没有 template.content）就退回字符串写法 */
  if (node) button.appendChild(node)
  else button.innerHTML = window.renderIcon(name)
}

function createSessionRow(session) {
  const item = document.createElement('div')
  item.className = 'flat-item chat-item' + (session.id === state.currentSessionId ? ' active' : '') + (session.pinned ? ' pinned' : '')
  item.dataset.sessionId = session.id
  const title = document.createElement('span')
  title.className = 'flat-name'
  title.textContent = session.title || '新会话'
  title.title = title.textContent
  const more = document.createElement('button')
  more.className = 'chat-more'
  setIcon(more, 'more')
  more.title = '更多'
  more.addEventListener('click', (event) => {
    event.stopPropagation()
    openSessionMenu(session, event)
  })
  if (window.agentUI) item.appendChild(window.agentUI.sessionBadge(session, isSessionRunning(session.id)))
  item.appendChild(title)
  item.appendChild(more)
  updateSessionUnread(item, session)
  item.setAttribute('role', 'button'); item.tabIndex = 0
  item.addEventListener('keydown', (event) => { if (event.target === item && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); selectSession(session.id) } })
  item.addEventListener('click', () => selectSession(session.id))
  return item
}

/* 运行状态变化只换徽标：原来这里走 renderWorkspaceList() 整列重建，
   而 syncRunningState() 每 500ms 一轮，运行中的会话会让侧边栏一直重建
   （鼠标下的行被换掉、滚动位置被打断，看起来就是卡）。 */
function syncSessionBadges() {
  syncSessionUnread()
  if (not(window.agentUI) || typeof window.agentUI.sessionBadge !== 'function') return
  const rows = document.querySelectorAll('.flat-item.chat-item')
  for (const item of rows) {
    const id = item.dataset ? item.dataset.sessionId : ''
    if (not(id)) continue
    const session = findSessionById(id)
    if (not(session)) continue
    const next = window.agentUI.sessionBadge(session, isSessionRunning(id))
    const current = item.querySelector('.session-state')
    if (current) {
      /* 状态没变就别换节点：syncRunningState 每 500ms 一轮，无条件 replaceChild 会让
         侧边栏持续做样式重算，滚动或点开列表时看着就是"一直有点卡"。 */
      if (current.className === next.className && current.textContent === next.textContent) continue
      item.replaceChild(next, current)
    } else item.insertBefore(next, item.firstChild)
  }
}

/* 会话行的内容签名：只有「有哪些会话 / 标题 / 置顶」变了才需要重建 DOM。
   收起时不再销毁列表（见 syncProjectNode），所以展开要先比一下数据有没有过期。 */
function projectSessionsKey(sessions) {
  return (sessions || []).map((session) => session.id + ':' + (session.title || '') + (session.pinned ? '*' : '')).join('|')
}

function syncActiveSessionRow() {
  for (const item of document.querySelectorAll('.sidebar .chat-item')) {
    if (not(item.dataset) || not(item.dataset.sessionId)) continue
    item.classList.toggle('active', item.dataset.sessionId === state.currentSessionId)
  }
}

function createProjectSessionList(project) {
  const sessions = getProjectSessions(project.id)
  const list = document.createElement('div')
  list.className = 'project-session-list'
  list.dataset.sessionsKey = projectSessionsKey(sessions)
  if (sessions.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'flat-empty session-empty'
    empty.textContent = '暂无会话'
    list.appendChild(empty)
    return list
  }
  const frag = document.createDocumentFragment()
  for (const session of sessions) frag.appendChild(createSessionRow(session))
  list.appendChild(frag)
  return list
}

function findProjectNode(id) {
  const list = byId('projectList')
  if (not(list) || not(id)) return null
  for (const node of list.children) {
    if (node && node.dataset && node.dataset.projectId === id) return node
  }
  return null
}

/* 只改一个项目节点的展开态：重建它的会话列表，其它项目、聊天列表都不动。
   收起不销毁列表，只把 .is-collapsed 挂上（display:none）—— 再次展开时如果会话数据没变
   就直接显示，省掉整列重新创建 + 图标重新克隆；顺带保住滚动位置。 */
function syncProjectNode(node, project, expanded) {
  if (not(node)) return
  const folder = node.querySelector('.project-folder-toggle')
  if (folder) {
    setIcon(folder, expanded ? 'folder-open' : 'folder')
    folder.title = expanded ? '收起会话' : '展开会话'
    folder.setAttribute('aria-label', folder.title)
    folder.setAttribute('aria-expanded', String(expanded))
  }
  const current = node.querySelector('.project-session-list')
  if (expanded) {
    if (current && current.dataset && current.dataset.sessionsKey === projectSessionsKey(getProjectSessions(project.id))) {
      current.classList.remove('is-collapsed')
    } else {
      const next = createProjectSessionList(project)
      if (current) node.replaceChild(next, current)
      else node.appendChild(next)
    }
    syncActiveSessionRow()
  } else if (current) {
    current.classList.add('is-collapsed')
  }
}

function setProjectExpanded(project, expanded) {
  if (not(project)) return
  state.expandedProjects[project.id] = expanded
  const node = findProjectNode(project.id)
  if (node) syncProjectNode(node, project, expanded)
  else renderProjectList()
}

function createProjectNode(project) {
  const expanded = state.expandedProjects[project.id] !== false
  const node = document.createElement('div')
  node.className = 'project-node'
  node.dataset.projectId = project.id
  const row = document.createElement('div')
  row.className = 'flat-item project-item'
  const folder = document.createElement('button')
  folder.className = 'project-folder-toggle'
  setIcon(folder, expanded ? 'folder-open' : 'folder')
  folder.title = expanded ? '收起会话' : '展开会话'
  folder.setAttribute('aria-label', folder.title)
  folder.setAttribute('aria-expanded', String(expanded))
  folder.addEventListener('click', (event) => {
    event.stopPropagation()
    /* 从 state 读当前值：节点会被局部更新复用，闭包里的 expanded 是渲染时的旧值 */
    setProjectExpanded(project, state.expandedProjects[project.id] === false)
  })
  const name = document.createElement('span')
  name.className = 'flat-name'
  name.textContent = project.name || workspaceLabel((project.folders || [])[0])
  name.title = name.textContent + '\n' + (project.folders || []).join('\n')
  const add = document.createElement('button')
  add.className = 'project-add'
  setIcon(add, 'plus')
  add.title = '新建会话'
  add.addEventListener('click', (event) => {
    event.stopPropagation()
    const session = createSession(project.id, '新会话', 'project')
    state.expandedProjects[project.id] = true
    selectSession(session.id)
  })
  const more = document.createElement('button')
  more.className = 'project-more'
  setIcon(more, 'more')
  more.title = '更多'
  more.addEventListener('click', (event) => {
    event.stopPropagation()
    openProjectMenu(project, event)
  })
  row.appendChild(folder)
  row.appendChild(name)
  row.appendChild(add)
  row.appendChild(more)
  row.addEventListener('click', () => {
    /* 点行只当「展开 / 收起」开关，不再顺手切工作区。
       原来收起态点行走 selectProject：saveSettings + refreshState + 切到该项目最近会话 +
       重画整段历史。真机实测一次 197ms，其中 186ms 是单条长任务（渲染 294 条消息的
       Markdown），点一下项目就肉眼可见地顿住 —— 用户反馈的「展开关闭卡顿」就是它。
       要切到某个项目，点它下面的会话就行（selectSession 会连带切项目），
       或者点「+」新建该项目的会话。 */
    setProjectExpanded(project, state.expandedProjects[project.id] === false)
  })
  node.appendChild(row)
  if (expanded) node.appendChild(createProjectSessionList(project))
  return node
}

function renderProjectList() {
  const list = byId('projectList')
  if (not(list)) return
  const settings = state.settings || {}
  const projects = Array.isArray(settings.projects) ? settings.projects : []
  list.textContent = ''
  if (projects.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'flat-empty'
    empty.textContent = '暂无项目'
    list.appendChild(empty)
    return
  }
  const frag = document.createDocumentFragment()
  for (const project of projects) frag.appendChild(createProjectNode(project))
  list.appendChild(frag)
}

function renderChatList() {
  const list = byId('chatList')
  if (not(list)) return
  const sessions = getRecentSessions()
  list.textContent = ''
  if (sessions.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'flat-empty'
    empty.textContent = '暂无会话'
    list.appendChild(empty)
    return
  }
  const frag = document.createDocumentFragment()
  for (const session of sessions) frag.appendChild(createSessionRow(session))
  list.appendChild(frag)
}

function syncFilePanelContext() {
  if (!window.filePanel || typeof window.filePanel.setContext !== 'function') return
  const session = currentSession()
  const projectId = session && session.scope !== 'recent' ? session.projectId : (!session ? state.activeProjectId : '')
  const project = ((state.settings && state.settings.projects) || []).find((item) => item.id === projectId)
  window.filePanel.setContext({
    sessionId: session ? session.id : '',
    scope: project ? 'project' : 'recent',
    projectId: project ? project.id : '',
    projectName: project ? getProjectName(project.id) : '',
    folders: project ? project.folders || [] : [],
    workspacePath: sessionWorkspacePath(session),
    openWorkspace: () => openFolderAction(sessionWorkspacePath(currentSession()), '目录路径已复制').catch(error => setStatus(formatError(error.message))),
    chooseWorkspace: () => chooseDefaultWorkspace()
  })
}

function renderWorkspaceList() {
  const context = byId('composerKnowledgeContext')
  const session = currentSession()
  const knowledgeName = session?.knowledgeBaseId ? String(session.knowledgeBaseName || '').trim() : ''
  context.textContent = knowledgeName ? '知识库：' + knowledgeName : ''
  context.hidden = !knowledgeName

  if(window.workflowChat)window.workflowChat.render(session)
  syncFilePanelContext()
  renderProjectList()
  renderChatList()
  renderWindowTitle()
}


async function refreshState() {
  const next = await window.dsh.getState()
  state.settings = next.settings
  state.workspacePath = next.workspacePath
  hideStaleWorkspaceNotice()
  renderSkills(next.skills)
  renderPlugins(next.plugins, next.tools)
  renderModelSelect()
  renderModelInfo()
  renderWorkspace()
  fillSettingsForm()
  renderApprovalAllow()
  renderPermission()
  applyTheme(state.settings.theme)
  return next
}

async function setWorkspacePath(target) {
  const next = await window.dsh.setWorkspace(target)
  state.settings = next.settings || state.settings
  state.workspacePath = next.workspacePath || target
  if (!state.activeProjectId) {
    state.settings = await window.dsh.saveSettings({ recentWorkspacePath: target })
    state.workspacePath = state.settings.workspacePath || target
  }
  renderWorkspace()
  renderModelInfo()
  fillSettingsForm()
  setStatus('workspace changed')
}

async function addModel(template) {
  const local = template === 'ollama'
  const current = local ? {} : activeModel() || {}
  const models = (state.settings && Array.isArray(state.settings.models)) ? state.settings.models : []
  const id = 'model_' + Date.now().toString(36)
  const model = {
    id,
    name: local ? '\u672c\u5730 Ollama' : '\u65b0\u6a21\u578b ' + (models.length + 1),
    baseURL: current.baseURL || 'http://127.0.0.1:11434/v1',
    apiKey: current.apiKey || 'ollama',
    model: '',
    protocol: current.protocol || 'openai-completions',
    thinking: false,
    modelList: []
  }
  state.settings = await window.dsh.saveSettings({ models: models.concat(model) })
  state.expandedProviderId = id
  renderModelSelect()
  renderProviderList()
  showSettingsTab('model')
  byId('settingsModal').classList.remove('hidden')
  setStatus('model created')
}

function renderProviderList() {
  const list = byId('providerList')
  if (not(list)) return
  list.textContent = ''
  const settings = state.settings || {}
  const models = Array.isArray(settings.models) ? settings.models : []
  const expandedId = state.expandedProviderId
  for (const model of models) {
    const card = document.createElement('div')
    card.className = 'provider-card-flat'
    const head = document.createElement('div')
    head.className = 'provider-card-head'
    const nameBox = document.createElement('div')
    nameBox.className = 'provider-card-name'
    const name = document.createElement('span')
    name.textContent = model.name || model.model || model.id || ''
    nameBox.appendChild(name)
    const badge = document.createElement('span')
    badge.className = 'provider-badge'
    badge.textContent = '\u81ea\u5b9a\u4e49'
    nameBox.appendChild(badge)
    const dot = document.createElement('span')
    dot.className = 'provider-status'
    nameBox.appendChild(dot)
    const actions = document.createElement('div')
    actions.className = 'provider-card-actions'
    const edit = document.createElement('button')
    edit.className = 'ghost-button'
    edit.textContent = expandedId === model.id ? '\u6536\u8d77' : '\u7f16\u8f91'
    edit.addEventListener('click', () => {
      state.expandedProviderId = expandedId === model.id ? '' : model.id
      renderProviderList()
    })
    actions.appendChild(edit)
    if (models.length > 1) {
      const remove = document.createElement('button')
      remove.className = 'danger ghost-button'
      remove.textContent = '\u5220\u9664'
      remove.addEventListener('click', () => { removeProvider(model.id).catch(noopError) })
      actions.appendChild(remove)
    }
    head.appendChild(nameBox)
    head.appendChild(actions)
    card.appendChild(head)
    if (expandedId === model.id) card.appendChild(buildProviderDetail(model))
    list.appendChild(card)
  }
}

function buildProviderDetail(model) {
  const box = document.createElement('div')
  box.className = 'provider-detail'
  function addField(label, field, value, type) {
    const wrapper = document.createElement('label')
    wrapper.className = 'settings-field'
    const title = document.createElement('span')
    title.textContent = label
    const input = document.createElement('input')
    input.type = type || 'text'
    input.value = value === undefined || value === null ? '' : String(value)
    input.addEventListener('change', () => {
      const patch = {}
      patch[field] = input.value.trim()
      updateProvider(model.id, patch).catch(noopError)
    })
    wrapper.appendChild(title)
    wrapper.appendChild(input)
    box.appendChild(wrapper)
    return input
  }
  addField('API \u5bc6\u94a5', 'apiKey', model.apiKey || '', 'password')
  addField('\u663e\u793a\u540d\u79f0', 'name', model.name || '', 'text')
  addField('API \u5730\u5740', 'baseURL', model.baseURL || '', 'text')
  const protocolLabel = document.createElement('label')
  protocolLabel.className = 'settings-field'
  protocolLabel.textContent = 'API \u534f\u8bae'
  const protocol = document.createElement('select')
  for (const value of ['openai-completions', 'openai-responses']) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = value
    protocol.appendChild(option)
  }
  protocol.value = model.protocol || 'openai-completions'
  protocol.addEventListener('change', () => {
    updateProvider(model.id, { protocol: protocol.value }).catch(noopError)
  })
  protocolLabel.appendChild(protocol)
  box.appendChild(protocolLabel)
  const thinkingRow = document.createElement('div')
  thinkingRow.className = 'settings-row provider-thinking-row'
  const thinkingLabel = document.createElement('div')
  thinkingLabel.className = 'settings-row-label'
  const thinkingTitle = document.createElement('div')
  thinkingTitle.className = 'settings-row-title'
  thinkingTitle.textContent = '\u663e\u793a\u601d\u8003\u8fc7\u7a0b'
  const thinkingDesc = document.createElement('div')
  thinkingDesc.className = 'settings-row-desc'
  thinkingDesc.textContent = '\u5f00\u542f\u540e\u4f1a\u663e\u793a\u6a21\u578b\u7684\u601d\u8003\u5185\u5bb9\uff0c\u4f46\u4f1a\u66f4\u6162'
  thinkingLabel.appendChild(thinkingTitle)
  thinkingLabel.appendChild(thinkingDesc)
  const thinkingInput = document.createElement('input')
  thinkingInput.type = 'checkbox'
  thinkingInput.checked = model.thinking === true
  thinkingInput.addEventListener('change', () => {
    updateProvider(model.id, { thinking: thinkingInput.checked }).catch(noopError)
  })
  thinkingRow.appendChild(thinkingLabel)
  thinkingRow.appendChild(thinkingInput)
  box.appendChild(thinkingRow)
  box.appendChild(buildModelDirectory(model))
  return box
}

function buildModelDirectory(model) {
  const section = document.createElement('div')
  section.className = 'model-dir-section'
  const head = document.createElement('div')
  head.className = 'model-dir-head'
  const label = document.createElement('div')
  label.className = 'settings-row-label'
  const title = document.createElement('div')
  title.className = 'settings-row-title'
  title.textContent = '\u6a21\u578b\u76ee\u5f55'
  const desc = document.createElement('div')
  desc.className = 'settings-row-desc'
  desc.textContent = '\u5df2\u81ea\u5b9a\u4e49\u6a21\u578b\u76ee\u5f55'
  label.appendChild(title)
  label.appendChild(desc)
  const actions = document.createElement('div')
  actions.className = 'model-dir-actions'
  const reset = document.createElement('button')
  reset.className = 'link-button'
  reset.textContent = '\u6062\u590d\u9ed8\u8ba4\u6a21\u578b'
  reset.addEventListener('click', () => { resetProviderModels(model.id).catch(noopError) })
  const fetchModels = document.createElement('button')
  fetchModels.className = 'link-button'
  fetchModels.textContent = '\u83b7\u53d6\u53ef\u7528\u6a21\u578b'
  fetchModels.addEventListener('click', () => { fetchProviderModels(model.id).catch(noopError) })
  actions.appendChild(reset)
  actions.appendChild(fetchModels)
  head.appendChild(label)
  head.appendChild(actions)
  section.appendChild(head)
  const list = document.createElement('div')
  list.className = 'model-list'
  const names = Array.isArray(model.modelList) ? model.modelList.slice() : []
  if (names.length === 0 && model.model) names.push(model.model)
  for (const name of names) {
    const row = document.createElement('div')
    row.className = 'model-item' + (name === model.model ? ' active' : '')
    const input = document.createElement('input')
    input.className = 'model-item-input'
    input.value = name
    input.addEventListener('change', () => { renameProviderModel(model.id, name, input.value.trim()).catch(noopError) })
    const pick = document.createElement('button')
    pick.className = 'model-item-pick'
    pick.title = name
    pick.innerHTML = window.renderIcon(name === model.model ? 'check' : 'chevron')
    pick.addEventListener('click', () => { selectProviderModel(model.id, name).catch(noopError) })
    const remove = document.createElement('button')
    remove.className = 'model-item-remove'
    remove.innerHTML = window.renderIcon('trash')
    remove.addEventListener('click', () => { removeProviderModel(model.id, name).catch(noopError) })
    row.appendChild(input)
    row.appendChild(pick)
    row.appendChild(remove)
    list.appendChild(row)
  }
  if (names.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'model-empty'
    empty.textContent = '\u6682\u65e0\u6a21\u578b'
    list.appendChild(empty)
  }
  section.appendChild(list)
  const add = document.createElement('button')
  add.className = 'link-button model-add'
  add.textContent = '+ \u6dfb\u52a0\u6a21\u578b'
  add.addEventListener('click', () => { addProviderModel(model.id).catch(noopError) })
  section.appendChild(add)
  return section
}

function providerById(id) {
  const models = (state.settings && state.settings.models) || []
  return models.find((model) => model.id === id) || null
}

function noopError(error) {
  addBubble('error', formatError(error && error.message ? error.message : String(error)))
}

async function saveProviders(models, currentId) {
  state.settings = await window.dsh.saveSettings({ models, currentModelId: currentId || state.settings.currentModelId })
  renderModelSelect()
  renderProviderList()
}

function updateProvider(id, patch) {
  const models = ((state.settings && state.settings.models) || []).map((model) => model.id === id ? Object.assign({}, model, patch) : model)
  return saveProviders(models, state.settings.currentModelId)
}

async function removeProvider(id) {
  const models = (state.settings && state.settings.models) || []
  if (models.length <= 1) {
    await alertDialog('\u81f3\u5c11\u4fdd\u7559\u4e00\u4e2a\u6a21\u578b')
    return
  }
  if (not(await confirmDialog('\u786e\u5b9a\u5220\u9664\u5f53\u524d\u6a21\u578b\uff1f'))) return
  const nextModels = models.filter((model) => model.id !== id)
  let currentId = state.settings.currentModelId
  if (currentId === id) currentId = nextModels[0].id
  if (state.expandedProviderId === id) state.expandedProviderId = currentId
  await saveProviders(nextModels, currentId)
  setStatus('model changed')
}

function embeddingProbe(provider, name) {
  if (!/11434|ollama/i.test(provider.baseURL || '') || typeof window.dsh.listModels !== 'function') return null
  return Promise.resolve().then(() => window.dsh.listModels({ baseURL: provider.baseURL, apiKey: provider.apiKey, model: name }))
    .then(details => details?.chatSupported === false, () => false)
}

let modelSelectionAttempt = 0
async function selectProviderModel(providerId, name) {
  const model = providerById(providerId)
  if (not(model)) return
  const attempt = ++modelSelectionAttempt
  const probe = embeddingProbe(model, name)
  const embedding = probe && await probe
  if (attempt !== modelSelectionAttempt || model !== providerById(providerId)) return
  if (embedding) {
    await alertDialog('「' + name + '」是向量模型，不能用于聊天。请选择支持对话的模型。')
    return
  }
  /* 点的是这家自己那个 model 名（只有单模型的供应商几乎必然命中）→ 不用改 provider 的 model 字段，
     但**显示必须照样刷新**：早返回分支以前只调了 renderProviderList，输入框上的标签原地不动，
     看起来就是「切了没生效」。 */
  if (name === model.model) {
    state.settings = await window.dsh.saveSettings({ currentModelId: providerId })
  } else {
    state.settings = await window.dsh.saveSettings({ currentModelId: providerId, model: name })
  }
  renderModelSelect()
  renderProviderList()
  setStatus('model changed')
}

async function addProviderModel(providerId) {
  const model = providerById(providerId)
  if (not(model)) return
  const list = (model.modelList || []).slice()
  let index = list.length + 1
  let name = '\u6a21\u578b ' + index
  while (list.indexOf(name) !== -1) { index += 1; name = '\u6a21\u578b ' + index }
  list.push(name)
  const models = (state.settings.models || []).map((item) => item.id === providerId ? Object.assign({}, item, { modelList: list, model: model.model || name }) : item)
  await saveProviders(models, providerId)
  setStatus('model created')
}
async function renameProviderModel(providerId, oldName, newName) {
  if (not(newName) || newName === oldName) return
  const model = providerById(providerId)
  if (not(model)) return
  const list = (model.modelList || []).map((item) => item === oldName ? newName : item)
  const current = model.model === oldName ? newName : model.model
  const models = (state.settings.models || []).map((item) => item.id === providerId ? Object.assign({}, item, { modelList: list, model: current }) : item)
  await saveProviders(models, providerId)
}

async function removeProviderModel(providerId, name) {
  const model = providerById(providerId)
  if (not(model)) return
  const list = (model.modelList || []).filter((item) => item !== name)
  const current = model.model === name ? (list.length > 0 ? list[0] : '') : model.model
  const models = (state.settings.models || []).map((item) => item.id === providerId ? Object.assign({}, item, { modelList: list, model: current }) : item)
  await saveProviders(models, providerId)
  setStatus('model changed')
}

async function resetProviderModels(providerId) {
  const model = providerById(providerId)
  if (not(model)) return
  const list = model.model ? [model.model] : []
  const models = (state.settings.models || []).map((item) => item.id === providerId ? Object.assign({}, item, { modelList: list }) : item)
  await saveProviders(models, providerId)
  setStatus('model changed')
}

async function fetchProviderModels(providerId) {
  const model = providerById(providerId)
  if (not(model)) return
  if (typeof window.dsh.listModels !== 'function') {
    setStatus('list models not supported')
    return
  }
  try {
    const result = await window.dsh.listModels({ baseURL: model.baseURL, apiKey: model.apiKey })
    const list = result && Array.isArray(result.models) ? result.models : []
    if (list.length === 0) {
      setStatus('no models')
      return
    }
    const models = (state.settings.models || []).map((item) => item.id === providerId ? Object.assign({}, item, { modelList: list }) : item)
    await saveProviders(models, providerId)
    setStatus('models loaded')
  } catch (error) {
    addBubble('error', formatError(error && error.message ? error.message : String(error)))
  }
}
function byId(id) {
  return document.getElementById(id)
}

function renderModelInfo() { /* 用量展示已移交运行时监控插件 */ }
function setStatus(text) {
  const statusLine = byId('statusLine')
  if (statusLine) {
    statusLine.textContent = text === 'ready' || text === 'idle' ? '' : translateStatus(text)
    const failed = /disconnected|连接失败|启动失败|ECONNREFUSED|error|failed/i.test(String(text))
    statusLine.setAttribute('data-connection', failed ? 'error' : 'ok')
    const retry = byId('statusRetry'); if (retry) retry.classList.toggle('hidden', not(failed))
  }
}

function messagesContent() {
  return byId('messagesInner') || byId('messages')
}

function clearMessages() {
  if (generativeUiChat) generativeUiChat.reset(state.currentSessionId)
  renderedConversation = null
  emptyClearedFor = null
  const container = messagesContent()
  const plan = byId('taskPlan')
  if (plan && plan.parentNode === container) byId('messages').insertBefore(plan, byId('runStatus'))
  Array.from(container.children).forEach((child) => {
    if (child.id !== 'messageResizeHandle') child.remove()
  })
}

let followLatestMessage = true

function updateScrollToLatest() {
  const messages = byId('messages')
  const button = byId('scrollToLatest')
  if (not(messages) || not(button)) return
  const atBottom = messages.scrollHeight - messages.clientHeight - messages.scrollTop <= 24
  button.classList.toggle('hidden', atBottom)
  button.hidden = atBottom
}

function scrollToBottom(force) {
  const messages = byId('messages')
  if (force === true) followLatestMessage = true
  if (followLatestMessage) messages.scrollTop = messages.scrollHeight
  updateScrollToLatest()
}

function setupMessageScroll() {
  const messages = byId('messages')
  const button = byId('scrollToLatest')
  if (not(messages) || not(button)) return
  messages.addEventListener('scroll', () => {
    followLatestMessage = messages.scrollHeight - messages.clientHeight - messages.scrollTop <= 24
    updateScrollToLatest()
  }, { passive: true })
  button.addEventListener('click', () => scrollToBottom(true))
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(() => {
      if (followLatestMessage) scrollToBottom()
      else updateScrollToLatest()
    })
    observer.observe(messages)
    observer.observe(byId('messagesInner'))
  }
  updateScrollToLatest()
}

/* ---- 流式 Markdown 渲染 ----
   以前 assistant:delta 只往气泡里追加文本节点（纯源码），要等 assistant:message
   才整体渲染一次。于是只要这一轮没走到收尾（报错 / 被停止 / 模型吐完不回头），
   界面上就永远停在一堆 "## " 和 "**" 的原文里；过程里也是边看边被源码刷屏。
   现在按节流窗口重渲染：首帧同步出排版，之后每 90ms 合并一次；正文超 20KB 的长文
   放宽到 280ms —— 当初不做实时渲染是怕边生成边全量 innerHTML 把主线程占满，
   节流 + 长文放宽正好把这两头都顾上。 */
const STREAM_PAINT_MS = 90
const STREAM_PAINT_MS_LONG = 280
const STREAM_PAINT_LONG_CHARS = 20000
const streamPaints = new Map()

function streamPaintWindow(length) {
  return length > STREAM_PAINT_LONG_CHARS ? STREAM_PAINT_MS_LONG : STREAM_PAINT_MS
}

/* 只在正文真的变了才重排：收尾的 setBubbleText 与兜底一次绘制不会互相覆盖。 */
function paintAssistantBody(body) {
  const value = body.dataset.raw || ''
  if (body.__paintedRaw === value) return
  body.__paintedRaw = value
  if (typeof window.renderMarkdown === 'function') body.innerHTML = window.renderMarkdown(value)
  else body.textContent = value
  attachCodeBlockActions(body, false)
}

function clearPendingPaint(body) {
  const timer = streamPaints.get(body)
  if (timer === undefined) return
  clearTimeout(timer)
  streamPaints.delete(body)
}

function scheduleStreamPaint(body) {
  if (not(body)) return
  const now = Date.now()
  const last = Number(body.dataset.paintedAt || 0)
  const wait = streamPaintWindow((body.dataset.raw || '').length)
  if (now - last >= wait) {
    body.dataset.paintedAt = String(now)
    paintAssistantBody(body)
    return
  }
  if (streamPaints.has(body)) return
  streamPaints.set(body, setTimeout(() => {
    streamPaints.delete(body)
    if (body.isConnected === false) return
    body.dataset.paintedAt = String(Date.now())
    paintAssistantBody(body)
    scrollToBottom()
  }, Math.max(16, wait - (now - last))))
}

function projectCodeTarget() {
  if (location.protocol !== 'file:' && !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) return null
  if (!window.filePanel?.runCodeInTerminal || !window.dsh?.termStart || !window.dsh?.termWrite) return null
  const session = findSessionById(state.currentSessionId)
  if (session?.scope !== 'project' || session.knowledgeBaseId || !session.projectId) return null
  const project = (state.settings?.projects || []).find(item => item.id === session.projectId)
  const cwd = project?.folders?.[0]
  const windows = /^win/i.test(navigator.platform || '')
  if (typeof cwd !== 'string' || !(windows ? /^[a-z]:[/\\]/i.test(cwd) : cwd.startsWith('/'))) return null
  if (/[\x00-\x1f\x7f-\x9f]|\p{Cf}|\p{Zl}|\p{Zp}/u.test(cwd)) return null
  return { sessionId: session.id, projectId: project.id, cwd, windows }
}

function terminalCodeCommand(language, source, windows) {
  if (source.length > 2048 || /[^\S ]|[\u0000-\u001f\u007f-\u009f]|\p{Cf}/u.test(source)) return null
  const text = source.trim()
  if (!text) return null
  if (windows) {
    const shellNames = ['cmd.exe', 'cmd']
    if (language === 'cmd' && !text.endsWith('^')) return { text, shellNames, label: 'cmd.exe' }
    if (['powershell', 'ps1'].includes(language) && !/["%!^&|<>()`]/.test(text)) {
      return { text: '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -Command "' + text + '"', shellNames, label: 'Windows PowerShell' }
    }
    return null
  }
  if (!['bash', 'sh'].includes(language) || text.endsWith('\\') || text.includes('<<')) return null
  return { text, shellNames: language === 'bash' ? ['bash'] : ['sh', 'bash', 'dash'], label: language }
}

function attachCodeBlockActions(body, complete) {
  window.agentUI?.artifacts(body, complete)
  for (const code of body.querySelectorAll('pre > code')) {
    if (code.dataset.artifactReady || code.dataset.codeActions) continue
    code.dataset.codeActions = 'true'
    const pre = code.parentElement
    const block = document.createElement('div')
    block.className = 'reply-code-block'
    const bar = document.createElement('div')
    bar.className = 'reply-code-actions'
    const makeButton = (name, text, handler) => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'code-icon-button'
      button.title = text
      button.setAttribute('aria-label', text)
      const icon = document.createElement('span')
      icon.className = 'icon'
      icon.setAttribute('aria-hidden', 'true')
      if (window.renderIcon) icon.innerHTML = window.renderIcon(name)
      button.appendChild(icon)
      button.addEventListener('click', event => handler(event, button))
      bar.appendChild(button)
    }
    const source = code.textContent || ''
    const target = complete && pre.dataset.fenceClosed ? projectCodeTarget() : null
    const command = target && terminalCodeCommand(code.dataset.lang, source, target.windows)
    if (command) makeButton('terminal', '运行', async (event, button) => {
      if (!event.isTrusted || button.disabled) return
      const stillCurrent = () => {
        const current = projectCodeTarget()
        return code.isConnected && current?.sessionId === target.sessionId && current.projectId === target.projectId && current.cwd === target.cwd
      }
      if (!stillCurrent()) return
      button.disabled = true
      try {
        const confirmed = await window.appDialogs.confirm('在新项目终端运行以下命令？\n\n目录：' + target.cwd + '\n解释器：' + command.label + '\n\n' + source)
        if (confirmed && stillCurrent()) await window.filePanel.runCodeInTerminal(target.cwd, command.text, command.shellNames, stillCurrent)
      } catch (error) {
        setStatus('运行失败：' + error.message)
      } finally {
        button.disabled = false
      }
    })
    makeButton('copy', '复制', async () => {
      const copied = await copyToClipboard(source)
      setStatus(copied ? '已复制代码' : '没有可复制的代码或复制失败')
    })
    pre.parentNode.insertBefore(block, pre)
    block.appendChild(bar)
    block.appendChild(pre)
  }
}

function setBubbleText(body, text, markdown, complete = true) {
  const value = String(text === undefined || text === null ? '' : text)
  clearPendingPaint(body)
  if (markdown && typeof window.renderMarkdown === 'function') {
    window.agentMessageView.setContent(body, value, true)
    syncAssistantImages(body)
    attachCodeBlockActions(body, complete)
    return
  }
  body.textContent = value
}

function imageNameFromUrl(value) {
  try {
    const parsed = new URL(String(value || ''), location.href)
    const name = parsed.pathname.split('/').filter(Boolean).pop() || ''
    return decodeURIComponent(name).slice(0, 100) || ('generated-' + Date.now() + '.png')
  } catch (error) {
    return 'generated-' + Date.now() + '.png'
  }
}

function blobDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(reader.error || new Error('IMAGE_READ_FAILED'))
    reader.readAsDataURL(blob)
  })
}

function syncAssistantImages(body) {
  if (not(body) || typeof body.querySelectorAll !== 'function') return
  const sessionId = state.currentSessionId
  for (const image of body.querySelectorAll('img.md-image')) {
    if (image.dataset.syncStarted === '1') continue
    image.dataset.syncStarted = '1'
    image.addEventListener('click', () => {
      if (image.src && window.dsh && typeof window.dsh.openExternal === 'function') window.dsh.openExternal(image.src)
    })
    if (not(window.dsh) || typeof window.dsh.saveAsset !== 'function') continue
    const source = image.getAttribute('src') || ''
    const syncKey = sessionId + '|' + source
    if (syncedAssistantImages.has(syncKey)) continue
    syncedAssistantImages.add(syncKey)
    Promise.resolve().then(async () => {
      let dataUrl = source
      let mime = ''
      if (source.indexOf('data:image/') !== 0) {
        const response = await fetch(source)
        if (not(response.ok)) throw new Error('IMAGE_FETCH_' + response.status)
        const blob = await response.blob()
        if (blob.size > 32 * 1024 * 1024) throw new Error('IMAGE_TOO_LARGE')
        mime = blob.type || ''
        dataUrl = await blobDataUrl(blob)
      }
      const saved = await window.dsh.saveAsset({
        dataUrl,
        mime,
        name: imageNameFromUrl(source),
        sessionId
      })
      if (saved && saved.id && typeof window.dsh.readAsset === 'function') {
        const local = await window.dsh.readAsset(saved.id)
        if (local && local.dataUrl) image.src = local.dataUrl
      }
      if (saved && saved.sessionPath && window.filePanel && typeof window.filePanel.rememberSessionFile === 'function') {
        window.filePanel.rememberSessionFile(saved.sessionPath)
      }
    }).catch(() => {
      syncedAssistantImages.delete(syncKey)
      /* 预览仍使用原地址；同步失败不打断回复 */
    })
  }
}

/* 空态占位只需要在「本次渲染的第一条气泡」时清一次。原先每条气泡都 querySelector 一遍，
   几百条消息的会话是 O(n²) 地扫同一棵越来越大的子树（切老会话时肉眼可见的顿一下）。
   用 var 而不是 let：clearMessages() 定义在上面，首屏渲染可能在声明语句执行前就调到它。 */
var emptyClearedFor = null
function addBubble(role, text, options) {
  const messages = renderHost()
  if (emptyClearedFor !== messages) {
    const empty = messages.querySelector('.chat-empty')
    if (empty) empty.remove()
    emptyClearedFor = messages
  }
  const wrapper = document.createElement('div')
  wrapper.className = 'bubble ' + role
  const label = document.createElement('div')
  label.className = 'bubble-label'
  label.textContent = roleLabel(role)
  const body = document.createElement('div')
  body.className = 'bubble-body'
  setBubbleText(body, text, options && options.markdown)
  wrapper.appendChild(label)
  wrapper.appendChild(body)
  const actionsRow = options && options.noActions ? null : attachBubbleActions(wrapper, role, body)
  /* 用户消息：气泡+按钮行包进同一个分组，hover 作用在分组上，
     消息容器的大 gap 不会再切断 hover（否则鼠标移向按钮途中按钮就隐藏了） */
  if (actionsRow && role === 'user') {
    actionsRow.classList.add('below')
    const group = document.createElement('div')
    group.className = 'bubble-group'
    group.appendChild(wrapper)
    group.appendChild(actionsRow)
    messages.appendChild(group)
  } else {
    messages.appendChild(wrapper)
  }
  /* 离屏渲染（补历史）时既不滚动也不量计划位置：fragment 还不在文档里，
     读写布局既没意义，还会把「一次性挂载」省下来的时间又还回去。 */
  if (renderTarget) return body
  if (window.agentUI && window.agentUI.positionPlan) window.agentUI.positionPlan()
  scrollToBottom()
  return body
}

/* 消息悬停操作：默认隐藏，hover 才显示（最后一条常显）。用户消息=复制+编辑；助手消息=复制+删除 */
/* 复制到剪贴板：优先走主进程原生剪贴板（2026-11-03 用户反馈「复制按钮不生效」）。
   navigator.clipboard.writeText 在 Chromium 里要求 document 有焦点，Electron 窗口不在前台、
   或刚点完别处时直接抛 NotAllowedError: Document is not focused —— 渲染层只能静默失败。
   顺序：IPC 原生 → 浏览器剪贴板 API → execCommand 兜底（网页版没有 IPC）。 */
async function copyToClipboard(value) {
  const text = String(value === undefined || value === null ? '' : value)
  if (text === '') return false
  if (window.dsh && typeof window.dsh.copyText === 'function') {
    try { await window.dsh.copyText(text); return true } catch (error) {}
  }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try { await navigator.clipboard.writeText(text); return true } catch (error) {}
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', 'readonly')
    area.style.position = 'fixed'
    area.style.top = '-1000px'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const done = document.execCommand('copy')
    area.remove()
    return done === true
  } catch (error) { return false }
}
window.copyToClipboard = copyToClipboard
function bubblePlainText(wrapper, role, body) {
  if (role === 'assistant') return body.dataset.raw || body.textContent || ''
  const textBox = wrapper.querySelector('.user-text')
  return textBox ? textBox.textContent : (body.textContent || '')
}

function attachBubbleActions(wrapper, role, body) {
  /* 只有用户消息和助手回复带操作按钮。
     这里以前写成 role !== 'user' 兜底，于是工具调用 / 工具结果 / 错误 / 提示
     这些气泡也各挂了一份"复制 + 删除"，看上去就是"每条消息下面都显示按钮"。 */
  if (role !== 'user' && role !== 'assistant') return null
  const row = document.createElement('div')
  row.className = 'bubble-actions'
  const make = (iconName, tip, handler) => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'bubble-action'
    btn.title = tip
    btn.setAttribute('aria-label', tip)
    const icon = document.createElement('span')
    icon.className = 'icon'
    icon.setAttribute('data-icon', iconName)
    if (window.renderIcon) icon.innerHTML = window.renderIcon(iconName)
    btn.appendChild(icon)
    btn.addEventListener('click', (event) => {
      event.stopPropagation()
      handler(btn)
    })
    row.appendChild(btn)
    return btn
  }
  make('copy', '\u590d\u5236', () => {
    const text = bubblePlainText(wrapper, role, body)
    if (not(text)) return
    copyToClipboard(text).then((done) => setStatus(done ? '\u5df2\u590d\u5236' : '\u590d\u5236\u5931\u8d25'))
  })
  if (role === 'user') {
    make('edit', '\u7f16\u8f91', () => {
      const text = bubblePlainText(wrapper, role, body)
      if (not(text)) return
      setInputContent(text)
      const input = byId('input')
      if (input && input.focus) input.focus()
      setStatus('\u5df2\u586b\u5165\u8f93\u5165\u6846\uff0c\u53ef\u7f16\u8f91\u540e\u91cd\u65b0\u53d1\u9001')
    })
  } else {
    if (typeof window.dsh.rewriteChat === 'function') make('refresh', '重新组织最新回答（不执行工具）', button => {
      const session = currentSession()
      if (!session || wrapper !== Array.from(messagesContent().querySelectorAll('.bubble.assistant')).filter(item => item.querySelector('.bubble-actions')).at(-1) ||
          session.messages?.at(-1)?.content !== bubblePlainText(wrapper, role, body)) {
        setStatus('请对最新一条纯文字回答执行重新组织')
        return
      }
      rewriteAnswer(session, button)
    })
    make('check', '有帮助（仅保存在本地）', () => {
      const session = currentSession(); if (!session) return
      session.feedback = (session.feedback || []).concat([{ text: bubblePlainText(wrapper, role, body), value: 'helpful', at: new Date().toISOString() }]).slice(-100)
      saveSessionStore(); setStatus('反馈已保存在本地')
    })
    make('close', '无帮助（仅保存在本地）', () => {
      const session = currentSession(); if (!session) return
      session.feedback = (session.feedback || []).concat([{ text: bubblePlainText(wrapper, role, body), value: 'unhelpful', at: new Date().toISOString() }]).slice(-100); saveSessionStore(); setStatus('反馈已保存在本地')
    })
    make('trash', '\u5220\u9664', () => {
      const session = findSessionById(state.currentSessionId)
      const text = bubblePlainText(wrapper, role, body)
      if (session && Array.isArray(session.messages)) {
        for (let index = session.messages.length - 1; index >= 0; index -= 1) {
          const message = session.messages[index]
          if (not(message) || message.role !== role) continue
          const messageText = role === 'assistant' ? (typeof message.content === 'string' ? message.content : extractUserContent(message.content).text) : extractUserContent(message.content).text
          if (messageText === text) {
            session.messages.splice(index, 1)
            for (const ref of session.workflowRuns || []) {
              if (Number.isInteger(ref.afterMessages) && ref.afterMessages > index) ref.afterMessages -= 1
            }
            break
          }
        }
        saveSessionStore()
      }
      /* 用户消息：气泡和按钮行在同一个分组里，整组移除 */
      const parentNode = wrapper.parentNode
      if (parentNode && parentNode.classList && parentNode.classList.contains('bubble-group')) {
        parentNode.remove()
      } else {
        wrapper.remove()
      }
      messagesContent().querySelector('.bubble[data-failed-turn] .turn-retry')?.remove()
      setStatus('\u6d88\u606f\u5df2\u5220\u9664')
    })
  }
  /* 无论角色，先让位：只保留最新一条消息的操作行常显。
     必须在下面那个 return 之前执行 —— 用户消息以前提前 return，
     它自己拿不到常显，也不让上一条的常显标记让位。 */
  const container = messagesContent()
  if (container) {
    const previous = container.querySelectorAll('.bubble-actions.actions-visible')
    for (const item of previous) {
      if (item !== row) item.classList.remove('actions-visible')
    }
  }
  row.classList.add('actions-visible')

  /* 用户消息的操作行由 addBubble 追加到气泡外（下方），助手消息留在气泡内 */
  if (role === 'user') return row
  wrapper.appendChild(row)
  return null
}

function extractUserContent(content) {
  const result = { text: '', images: [] }
  if (Array.isArray(content)) {
    for (const part of content) {
      if (not(part)) continue
      if (part.type === 'text' && part.text) result.text += part.text
      if (part.type === 'image_url' && part.image_url && part.image_url.url) result.images.push(part.image_url.url)
      else if (part.type === 'image' && part.assetId) result.images.push({ assetId: part.assetId, mime: part.mime || '', name: part.name || '' })
    }
    return result
  }
  result.text = String(content || '')
  return result
}

const activeUserTiming = new Map()
let userTimingTimer
function paintUserTiming() {
  for (const label of document.querySelectorAll('.bubble-elapsed[data-started-at]')) {
    const elapsed = Math.max(0, Date.now() - Number(label.dataset.startedAt))
    label.textContent = formatUserElapsed(elapsed)
  }
  if (!activeUserTiming.size) { clearInterval(userTimingTimer); userTimingTimer = undefined }
}
function formatUserElapsed(milliseconds) {
  const seconds = Math.floor(milliseconds / 1000)
  const minutes = Math.floor(seconds / 60)
  return '已处理 ' + (minutes ? minutes + ' 分 ' : '') + seconds % 60 + ' 秒'
}

function addUserBubble(content, elapsedMs, sentAt) {
  const parts = extractUserContent(content)
  const { text, files } = splitChatAttachments(parts.text)
  const body = addBubble('user', '')
  if (Number.isFinite(elapsedMs) || Number.isFinite(sentAt)) {
    const label = document.createElement('span')
    label.className = 'bubble-elapsed'
    label.textContent = formatUserElapsed(Number.isFinite(elapsedMs) ? elapsedMs : Math.max(0, Date.now() - sentAt))
    if (!Number.isFinite(elapsedMs) && Number.isFinite(sentAt)) label.dataset.startedAt = String(sentAt)
    body.parentNode.insertBefore(label, body)
  }
  if (parts.images.length > 0) {
    const imageBox = document.createElement('div')
    imageBox.className = 'user-images'
    for (const item of parts.images) {
      const image = document.createElement('img')
      image.className = 'user-image'
      image.alt = 'pasted-image'
      if (typeof item === 'string') {
        image.src = item
      } else if (item && item.assetId && typeof window.dsh.readAsset === 'function') {
        window.dsh.readAsset(item.assetId).then((asset) => {
          if (asset && asset.dataUrl) image.src = asset.dataUrl
        }).catch(() => { image.alt = 'missing-image' })
      }
      imageBox.appendChild(image)
    }
    body.appendChild(imageBox)
  }
  if (text) {
    const textBox = document.createElement('div')
    textBox.className = 'user-text'
    textBox.textContent = text
    body.appendChild(textBox)
  }
  for (const file of files) {
    const card = document.createElement('details')
    card.className = 'sent-attachment'
    const summary = document.createElement('summary')
    summary.textContent = '输入附件 · ' + file.name
    const preview = document.createElement('div')
    preview.className = 'sent-attachment-preview'
    preview.setAttribute('aria-live', 'polite')
    card.addEventListener('toggle', async () => {
      if (!card.open) return
      if (typeof window.dsh.previewChatAttachment !== 'function') {
        preview.textContent = '当前宿主不提供附件预览，请打开原件。'
        return
      }
      preview.textContent = '正在读取附件…'
      try {
        const result = await window.dsh.previewChatAttachment(file.id)
        if (!card.open || !card.isConnected) return
        preview.textContent = result.text || '当前格式没有可预览的文本，请打开或下载原件。'
        if (result.nextOffset !== null && result.nextOffset !== undefined || result.truncated) preview.textContent += '\n\n（仅显示开头内容，完整内容请查看原件。）'
      } catch (error) {
        if (!card.isConnected) return
        preview.textContent = String(error.message).includes('ATTACHMENT_NOT_FOUND')
          ? '原件已不可用，请重新添加文件。' : '暂时无法读取此附件，可尝试打开或下载原件。'
      }
    })
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'pill-button'
    button.textContent = window.dsh.isDesktop ? '打开原件' : '下载原件'
    button.addEventListener('click', async () => {
      try {
        const error = await window.dsh.openChatAttachment(file.id)
        if (error) preview.textContent = '无法打开原件：' + error
      } catch (_) { preview.textContent = '无法打开原件，请确认文件仍可用。' }
    })
    card.appendChild(summary)
    card.appendChild(preview)
    card.appendChild(button)
    body.appendChild(card)
  }
  return body.parentElement || body
}

function beginAssistant() {
  if (state.currentAssistant) return state.currentAssistant
  state.currentAssistant = addBubble('assistant', '', { markdown: true })
  return state.currentAssistant
}

// A retry starts a new model response, not a continuation of its partial bytes.
function discardAssistantDraft() {
  const body = state.currentAssistant
  if (not(body)) return
  clearPendingPaint(body)
  const wrapper = body.parentNode
  if (wrapper && typeof wrapper.remove === 'function') wrapper.remove()
  state.currentAssistant = null
}

function reconcileAssistantAttempt(requestId) {
  const body = state.currentAssistant
  if (body && requestId && body.dataset.requestId && body.dataset.requestId !== requestId) discardAssistantDraft()
}

function endAssistant(finalText, complete = true) {
  const body = beginAssistant()
  /* 收尾事件没带正文时（被停止 / 报错 / 模型只走了增量），用累积的增量自己渲染一遍，
     否则气泡会永远停在源码形态。 */
  const value = finalText === undefined || finalText === null || finalText === ''
    ? (body.dataset.raw || '')
    : String(finalText)
  setBubbleText(body, value, true, complete)
  if (!liveChatDeliveryScope?.scope?.current()) renderLiveChatDeliveries(currentSession())
  linkInlineOfficeFiles(body, liveChatDeliveryScope?.scope)
  state.currentAssistant = null
}

function addToolStart(name, args) {
  const body = addBubble('tool', '正在运行 ' + name + '\n' + JSON.stringify(args, null, 2))
  return body
}

function addToolResult(name, result) {
  addBubble('tool-result', name + '\n' + result)
}

function canRetryFailedTurn(session, execution) {
  return execution?.status === 'failed' && execution.id && execution.retry?.messageCount === session.messages.length &&
    session.messages.at(-1)?.role === 'user' && typeof window.dsh.retryChat === 'function' &&
    (sessionWorkspacePath(session) || session.knowledgeBaseId)
}

function hideStaleWorkspaceNotice() {
  if (!workspaceRejections.has(state.currentSessionId)) return
  const session = currentSession()
  if (session && workspaceRejections.get(session.id) !== sessionWorkspacePath(session)) {
    const notice = messagesContent().querySelector('.bubble[data-workspace-rejection]')
    if (!notice) return
    const focused = notice.contains(document.activeElement)
    notice.remove()
    if (focused) byId('input').focus()
  }
}

function renderWorkspaceRejection(session) {
  const workspace = workspaceRejections.get(session.id)
  if (!workspace || workspace !== sessionWorkspacePath(session)) return
  const body = addBubble('error', '工作区目录不可用，本条消息未发送：' + workspace, { noActions: true })
  body.parentNode.dataset.workspaceRejection = ''
  const reselect = document.createElement('button')
  reselect.type = 'button'
  reselect.className = 'turn-retry'
  reselect.textContent = '重选目录'
  reselect.addEventListener('click', () => reselectChatWorkspace(session, workspace))
  body.appendChild(reselect)
}

function renderFailedTurn(session) {
  const execution = session.lastExecution
  const body = addBubble('error', formatError(execution.reason || '执行失败'), { noActions: true })
  body.parentNode.dataset.failedTurn = execution.id || ''
  if (!canRetryFailedTurn(session, execution)) return
  const retry = document.createElement('button')
  retry.type = 'button'
  retry.className = 'turn-retry'
  retry.textContent = '重试此条'
  retry.addEventListener('click', () => retryFailedTurn(session, execution.id, retry))
  body.appendChild(retry)
}

async function rewriteAnswer(session, button) {
  const { id, status } = session.lastExecution || {}
  const sessionId = session.id
  const available = () => currentSession() === session && !isSessionRunning(sessionId) && session.lastExecution?.id === id
  if (!id || status !== 'completed' || !available() || pendingDispatches.has(sessionId) || state.pendingMessages.some(item => item.sessionId === sessionId)) {
    setStatus('请等当前任务和队列结束后，再重新组织最新回答。')
    return
  }
  pendingDispatches.add(sessionId)
  button.disabled = true
  try {
    const active = activeModel()
    if (!active?.model || !active.baseURL) { setStatus('请先配置聊天模型'); return }
    const probe = embeddingProbe(active, active.model)
    if (probe && await probe) { setStatus('当前是向量模型，无法重新组织回答'); return }
    if (!available() || active !== activeModel()) return
    addRun(sessionId)
    state.liveRun = true
    applyRunState()
    beginThinking('正在重新组织回答，不会执行工具。')
    await window.dsh.rewriteChat(sessionId, id, sessionWorkspacePath(session))
  } catch (error) {
    removeRun(sessionId)
    if (currentSession() === session) {
      state.liveRun = false
      renderMessages(session)
      setStatus(formatError(error.message))
    }
  } finally {
    pendingDispatches.delete(sessionId)
    button.disabled = false
    applyRunState()
    if (state.pendingMessages.length) scheduleQueueFlush()
  }
}

async function retryFailedTurn(session, turnId, button) {
  const sessionId = session.id
  const here = () => state.currentSessionId === sessionId
  if (!here() || isSessionRunning(sessionId) || pendingDispatches.has(sessionId) ||
    session.lastExecution?.id !== turnId || !canRetryFailedTurn(session, session.lastExecution)) return
  pendingDispatches.add(sessionId)
  button.disabled = true
  try {
    const uiCapabilities = generativeUiChat ? await generativeUiChat.capabilities() : null
    if (!here() || isSessionRunning(sessionId) || session.lastExecution?.id !== turnId || !canRetryFailedTurn(session, session.lastExecution)) return
    button.closest('.bubble.error').remove()
    addRun(sessionId)
    state.liveRun = true
    if (window.agentUI) window.agentUI.clearPlan()
    applyRunState()
    beginThinking('正在重试…')
    scheduleWaitingHint()
    await window.dsh.retryChat(sessionId, turnId, uiCapabilities, sessionWorkspacePath(session))
  } catch (error) {
    removeRun(sessionId)
    if (here()) {
      state.liveRun = false
      renderMessages(session)
      setStatus(formatError(error.message))
    }
  } finally {
    pendingDispatches.delete(sessionId)
    button.disabled = false
    applyRunState()
    if (state.pendingMessages.length) scheduleQueueFlush()
  }
}

function formatError(message) {
  const value = String(message || '\u672a\u77e5\u9519\u8bef')
  if (value === 'BUSY' || value.includes('BUSY')) return 'Agent \u6b63\u5728\u5904\u7406\u4e0a\u4e00\u6761\u4efb\u52a1\uff0c\u8bf7\u70b9\u51fb\u505c\u6b62\u6216\u7a0d\u540e\u91cd\u8bd5'
  if (value.includes('TURN_REWRITE_UNAVAILABLE')) return '此操作只适用于最新一条已完成的纯文字回答。'
  if (value === 'TURN_REWRITE_TEXT_REQUIRED') return '模型没有返回可用文字，未执行任何工具，原回答已保留。'
  if (value === 'TURN_RETRY_UNAVAILABLE') return '这条失败的请求已不是可重试的最新消息。'
  if (value === 'TURN_RETRY_WORKSPACE_CHANGED') return '工作区已变化，请切回原工作区后再重试。'
  if (value.startsWith('MODEL_OUTPUT_LOOP:')) return '模型陷入重复叙述、未产生有效进展，已停止。可调整任务或更换模型后重试；请以工具结果确认已完成的操作。'
  if (value.startsWith('MODEL_RECONNECT_EXHAUSTED:')) return '模型连接多次中断，自动重连已停止。已完成的工具结果已保留，请检查网络后在当前会话继续。'
  if (value.startsWith('LLM_TOOL_CALL_INCOMPLETE:')) return '模型输出达到长度限制，工具调用未完成，因此没有执行。请调整模型输出上限后在当前会话继续。'
  if (value.startsWith('LLM_TIMEOUT')) return '\u6a21\u578b\u8bf7\u6c42\u8d85\u65f6\uff0c\u8bf7\u68c0\u67e5\u670d\u52a1\u5730\u5740\u548c\u6a21\u578b\u662f\u5426\u6b63\u5e38\u52a0\u8f7d'
  if (value.startsWith('MODEL_NOT_CONFIGURED:')) return value.slice('MODEL_NOT_CONFIGURED:'.length).trim()
  if (value.startsWith('WORKSPACE_NOT_SET')) return '\u8bf7\u5148\u9009\u62e9\u6216\u65b0\u5efa\u672c\u5730\u5de5\u4f5c\u533a\u76ee\u5f55'
  if (value === 'AGENT_EVENT_DISCONNECTED' || value === 'AGENT_EVENT_CONNECT_TIMEOUT') return '消息连接未建立，请检查服务连接后重新发送'
  if (value === 'NO_NATIVE_OPENER') return '当前桌面版本无法打开工作区目录，请更新客户端'
  /* 网络层错误原文是「connect ETIMEDOUT 198.18.0.128:443」这种，用户看不懂也没法行动，
     而且 198.18.x 是代理工具的 fake-ip 池，直接曝出来只会让人以为是客户端 bug。
     统一翻成一句能落地的话。 */
  if (/ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ECONNREFUSED/i.test(value)) {
    return '连接模型服务超时，请检查网络；如果开了代理，请把模型服务域名设为直连后重试'
  }
  return value.replace(/^LLM_HTTP_(\d+): /, '\u6a21\u578b\u670d\u52a1\u8fd4\u56de $1: ')
}

function clearWaitingTimer() {
  if (state.waitingTimer) {
    clearTimeout(state.waitingTimer)
    state.waitingTimer = null
  }
}

function beginThinking(initialText) {
  if (state.currentThinking) return state.currentThinking
  /* 新起一块：此前记下的过程留在块外，交给 saveThinkingProcess 拼回前面（别让本轮把它盖掉）。 */
  const previous = findSessionById(state.currentSessionId)
  state.thinkingBase = previous && previous.processHtml ? previous.processHtml : ''
  const details = document.createElement('details')
  details.open = true
  details.className = 'thinking-block process-timeline' + (currentRunning() ? ' thinking-active' : '')
  const summary = document.createElement('summary')
  summary.textContent = currentRunning() ? '思考中…' : '思考过程'
  const content = document.createElement('div')
  content.className = 'thinking-content'
  /* 不再塞「正在思考...」占位文本：第一段真实增量进来时自己开第一步，
     占位文本只会让「折叠条里有几步」算错。 */
  if (initialText) appendProcessText(content, initialText)
  details.appendChild(summary)
  details.appendChild(content)
  renderHost().appendChild(details)
  state.currentThinking = content
  state.currentThinkingDetails = details
  refreshTimelineSummary(details, content, currentRunning())
  scrollToBottom()
  return content
}

/* 本轮思考块与之前几轮之间的分隔（同一块里顺序排下来的，只是不同轮次）。 */
const THINKING_TURN_SEP = '<div class="thinking-turn-sep"></div>'
/* 一条会话的过程会一轮一轮累积（见 saveThinkingProcess），必须有上限：
   否则长会话能把 localStorage 撑爆，而且每次保存都要序列化整份。超了就**按轮次**从头丢，
   不切半句 —— 切在中间会把 HTML 标签切成两半，渲染出来是坏的。 */
const MAX_PROCESS_HTML = 262144

function trimProcessHtml(html) {
  const text = String(html || '')
  if (text.length <= MAX_PROCESS_HTML) return text
  const parts = text.split(THINKING_TURN_SEP)
  while (parts.length > 1 && parts.join(THINKING_TURN_SEP).length > MAX_PROCESS_HTML) parts.shift()
  /* 只剩一轮还是超长：这段本身就是巨无霸，只能硬截（保留尾部，最近的更有用）。 */
  return parts.length === 1 ? parts[0].slice(-MAX_PROCESS_HTML) : parts.join(THINKING_TURN_SEP)
}

function mergeProcessHtml(base, fresh) {
  const tail = trimProcessHtml(fresh)
  const head = trimProcessHtml(base)
  if (not(head)) return tail
  if (not(tail)) return head
  return trimProcessHtml(head + THINKING_TURN_SEP + tail)
}

/* 只合并界面快照，不改变运行事实与工具执行。每个会话只保留最新容器引用，
   固定窗口触发（不随 token 续期），防止高速流把全量 storage/IPC 写入排满。 */
const pendingProcessSaves = new Map()
let processSaveTimer = null
function flushProcessSaves() {
  if (processSaveTimer !== null) clearTimeout(processSaveTimer)
  processSaveTimer = null
  const pending = Array.from(pendingProcessSaves.values())
  pendingProcessSaves.clear()
  for (const item of pending) persistProcessContent(item.session, item.content, item.base)
}
function persistProcessContent(session, content, base) {
  if (not(session) || not(content)) return
  if (Array.isArray(session.processTimeline)) {
    saveProcessTimelineContent(session, content.innerHTML)
    return
  }
  const merged = mergeProcessHtml(base || '', content.innerHTML)
  if (session.processHtml === merged) return
  session.processHtml = merged
  saveSessionStore()
}
function saveThinkingProcess(content, deferred) {
  const session = findSessionById(state.currentSessionId)
  if (not(session) || not(content)) return
  saveProcessContent(session, content, state.thinkingBase || '', deferred)
}
function saveProcessContent(session, content, base, deferred) {
  if (deferred) {
    pendingProcessSaves.set(session.id, {session, content, base})
    if (processSaveTimer === null) processSaveTimer = setTimeout(flushProcessSaves, 250)
    return
  }
  pendingProcessSaves.delete(session.id)
  persistProcessContent(session, content, base)
}

/* ---- 步骤时间线 ----
   以前一轮里的「思考」和「工具调用」全糊在同一个折叠条里，还每轮并排一个，
   用户看到的是几个一模一样的「思考过程」，既不知道每步在做什么，也判断不了卡没卡住。
   现在一轮只有一个折叠条，里面每一步一行：图标 + 标题 + 耗时，正文折在标题下面。

   状态记在 class 上（tl-running / tl-ok / tl-err）而不是 data-*：过程要存进
   session.processHtml（走 innerHTML），class 能原样回来，渲染层单测的 DOM shim 也只序列化 class。 */
const TOOL_STEP_TITLES = {
  update_plan: '更新任务计划',
  read_file: '读取文件',
  write_file: '写入文件',
  edit_file: '编辑文件',
  list_dir: '浏览目录',
  search_files: '搜索文件',
  run_command: '执行命令',
  browser_launch: '启动浏览器',
  browser_act: '操作浏览器',
  browser_close: '关闭浏览器',
  load_skill: '加载技能',
  search_skills: '查找技能',
  start_process: '启动服务',
  stop_process: '停止服务',
  wait_ready: '等待服务就绪'
}

function toolStepTitle(name, args) {
  const data = (args && typeof args === 'object') ? args : {}
  const file = typeof data.path === 'string' ? data.path : (typeof data.file === 'string' ? data.file : '')
  const base = file ? file.split(/[\\/]/).pop() : ''
  const id = String(name || '')
  if (id === 'read_file') return base ? '读取 ' + base : '读取文件'
  if (id === 'write_file') return base ? '写入 ' + base : '写入文件'
  if (id === 'edit_file') return base ? '编辑 ' + base : '编辑文件'
  if (id === 'list_dir') return typeof data.path === 'string' && data.path !== '' ? '浏览 ' + data.path : '浏览目录'
  if (id === 'search_files') return data.pattern ? '搜索 ' + data.pattern : '搜索文件'
  if (id === 'run_command') return typeof data.command === 'string' && data.command !== '' ? '执行 ' + data.command : '执行命令'
  if (id === 'load_skill') return data.id ? '加载技能 ' + data.id : '加载技能'
  /* 没登记的工具别编动作，如实显示工具名。 */
  return TOOL_STEP_TITLES[id] || id || '工具'
}

function formatDuration(ms) {
  const value = Math.max(0, Math.round(Number(ms) || 0))
  if (value < 1000) return value + 'ms'
  if (value < 60000) return (value / 1000).toFixed(1) + 's'
  return Math.floor(value / 60000) + 'm' + Math.round((value % 60000) / 1000) + 's'
}

/* 反解已写进 HTML 的耗时文案：重载之后总结行还要能算总耗时，那会儿节点上没有内存态。 */
function parseDurationText(text) {
  const value = String(text || '')
  if (value === '') return 0
  if (value.indexOf('ms') !== -1) return parseFloat(value) || 0
  if (value.indexOf('m') !== -1) {
    const parts = value.split('m')
    return (Number(parts[0]) || 0) * 60000 + (parseFloat(parts[1]) || 0) * 1000
  }
  return (parseFloat(value) || 0) * 1000
}

function timelineSteps(content) {
  if (not(content) || typeof content.querySelectorAll !== 'function') return []
  return content.querySelectorAll('.tl-step')
}

function activeTimelineStep(content) {
  const steps = timelineSteps(content)
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    if (steps[index].classList.contains('tl-running')) return steps[index]
  }
  return null
}

function stepDuration(step) {
  const dur = step.querySelector('.tl-dur')
  if (not(dur)) return 0
  return parseDurationText(dur.textContent || '')
}

function createTimelineStep(content, kind, title) {
  const step = document.createElement('details')
  step.className = 'tl-step tl-' + kind + ' tl-running'
  const head = document.createElement('summary')
  head.className = 'tl-head'
  const icon = document.createElement('span')
  icon.className = 'tl-icon'
  const label = document.createElement('span')
  label.className = 'tl-title'
  label.textContent = title
  const dur = document.createElement('span')
  dur.className = 'tl-dur'
  head.appendChild(icon)
  head.appendChild(label)
  head.appendChild(dur)
  step.appendChild(head)
  const body = document.createElement('div')
  body.className = 'tl-body'
  step.appendChild(body)
  content.appendChild(step)
  step._startAt = Date.now()
  step.setAttribute('data-started-at', String(step._startAt))
  return step
}

function closeTimelineStep(step, ok) {
  if (not(step)) return
  const started = Number(step._startAt || step.getAttribute('data-started-at')) || 0
  step.classList.remove('tl-running')
  step.classList.add(ok === 'interrupted' ? 'tl-interrupted' : ok === 'cancelled' ? 'tl-cancelled' : ok === false ? 'tl-err' : 'tl-ok')
  step.setAttribute('aria-label', ok === 'interrupted' ? '状态未确认' : ok === 'cancelled' ? '已停止' : ok === false ? '失败' : '完成')
  if (started > 0 || ok === 'interrupted') {
    const dur = step.querySelector('.tl-dur')
    if (dur) dur.textContent = ok === 'interrupted' ? '耗时未知' : formatDuration(Date.now() - started)
  }
  step._startAt = 0
  step.removeAttribute('data-started-at')
}

/* 步数与总耗时。重载 / 切会话时整段 HTML 是刚赋给 innerHTML 的，
   这会儿不能只靠查子节点 —— 查不到就退回数 HTML 串，保证摘要还是「已执行 N 步」，
   不会退回「思考过程」让用户以为没记录。 */
function timelineStepCount(content) {
  if (not(content)) return 0
  const nodes = timelineSteps(content)
  if (nodes.length > 0) return nodes.length
  const html = String(content.innerHTML || '')
  const matches = html.match(/class="tl-step/g)
  return matches ? matches.length : 0
}

function timelineTotalMs(content) {
  if (not(content)) return 0
  const nodes = timelineSteps(content)
  if (nodes.length > 0) {
    let sum = 0
    for (const step of nodes) sum += stepDuration(step)
    return sum
  }
  const html = String(content.innerHTML || '')
  const matches = html.match(/class="tl-dur">([^<]*)</g)
  if (not(matches)) return 0
  let sum = 0
  for (const item of matches) {
    sum += parseDurationText(item.slice(item.indexOf('>') + 1, item.length - 1))
  }
  return sum
}

/* 折叠条标题：跑的时候报进度，跑完报总量。 */
function timelineSummaryText(content, running) {
  const count = timelineStepCount(content)
  /* 运行中和跑完必须是两句不同的话。以前这里算了 running 分支，但
     refreshTimelineSummary 又把文案硬编码回「已执行 N 步」，等于白算：
     整轮跑下来折叠条一直写着「已执行」，加上箭头被 CSS 压成静态 ▸，
     用户完全看不出还在处理（2026-11-03 反馈）。 */
  if (running) return count === 0 ? '正在处理…' : '正在处理 · ' + count + ' 步'
  return count === 0 ? '' : '已执行 ' + count + ' 步'
}

/* 摘要行里的「标题 / 转圈 / 耗时」三个节点必须复用同一个 DOM：
   updateRunStatus 每 500ms 就 refreshTimeline 一次，以前这里每次都
   summary.textContent = '' 整个重建，等于把 .timeline-summary-spinner 的
   CSS 动画每半秒拽回 0 度 —— 12px 的圆环只剩顶上那段亮蓝可见，
   看上去就是一根钉死的斜线，而不是转圈（2026-11-03 用户反馈）。 */
function ensureTimelineSummary(summary) {
  const title = summary.querySelector('.timeline-summary-title')
  if (title) {
    return {
      chevron: summary.querySelector('.timeline-summary-chevron'),
      title,
      spinner: summary.querySelector('.timeline-summary-spinner'),
      time: summary.querySelector('.timeline-summary-time')
    }
  }
  summary.textContent = ''
  /* 折叠箭头用图标库的 chevron，不再拿 '▸/▾' 文本字符当图标：字体缺字形时会渲染成
     「方框套三角」，而且 .thinking-block.thinking-active summary::before 那条老规则
     权重更高，运行中会把箭头整个替换成转圈圆环（2026-11-03 用户反馈）。 */
  const chevron = document.createElement('span')
  chevron.className = 'timeline-summary-chevron'
  chevron.setAttribute('data-icon', 'chevron-right')
  chevron.setAttribute('aria-hidden', 'true')
  const nextTitle = document.createElement('span')
  nextTitle.className = 'timeline-summary-title'
  const spinner = document.createElement('span')
  spinner.className = 'timeline-summary-spinner'
  spinner.setAttribute('aria-hidden', 'true')
  const time = document.createElement('span')
  time.className = 'timeline-summary-time'
  summary.appendChild(chevron)
  summary.appendChild(nextTitle)
  summary.appendChild(spinner)
  summary.appendChild(time)
  /* applyIcons 不含 root 自身，所以传 summary 让子节点被扫描到。 */
  if (window.applyIcons) window.applyIcons(summary)
  return { chevron, title: nextTitle, spinner, time }
}

/* 运行中的累计耗时 = 已结束各步之和 + 当前这步还没落账的增量。
   updateRunStatus 会把进行中那步的 .tl-dur 实时写进去，写过了就别重复加。
   以前运行中这里直接留空（怕冻住的数字看着像已经结束），结果标题右边一片空白，
   用户以为耗时丢了（2026-11-03 反馈）。数字每 500ms 跟着走，就不会误判成结束。 */
function timelineLiveMs(content) {
  const step = activeTimelineStep(content)
  const ms = timelineTotalMs(content)
  if (not(step) || stepDuration(step) > 0) return ms
  const started = Number(step._startAt || step.getAttribute('data-started-at')) || 0
  return started > 0 ? ms + (Date.now() - started) : ms
}

function refreshTimelineSummary(details, content, running) {
  if (not(details) || typeof details.querySelector !== 'function') return
  const summary = details.querySelector('summary')
  if (not(summary)) return
  const text = timelineSummaryText(content, running)
  if (text === '') return
  const parts = ensureTimelineSummary(summary)
  if (parts.title.textContent !== text) parts.title.textContent = text
  if (parts.spinner) parts.spinner.classList.toggle('is-on', Boolean(running))
  const ms = running ? timelineLiveMs(content) : timelineTotalMs(content)
  /* 不足 1 秒不写：0.5s 刷新一次，冒出「0ms / 500ms」比空着更像坏掉了。 */
  const timeText = ms >= 1000 ? '步骤累计 ' + formatDuration(ms) : ''
  if (parts.time && parts.time.textContent !== timeText) parts.time.textContent = timeText
  if (window.agentUI && window.agentUI.positionPlan) window.agentUI.positionPlan()
}

function refreshTimeline(content) {
  if (not(content)) return
  const details = typeof content.closest === 'function' ? content.closest('.thinking-block') : null
  if (details) refreshTimelineSummary(details, content, currentRunning())
}

/* 往「思考过程」容器里追加内容的三个原子操作。容器既可能是当前会话挂在 DOM 上的
   活块，也可能是后台会话的游离节点（见 processRecord），所以都接元素参数。 */
function appendProcessText(target, text) {
  if (not(target)) return
  const value = String(text || '')
  if (value === '') return
  let step = activeTimelineStep(target)
  if (not(step) || not(step.classList.contains('tl-think'))) {
    /* 上一段不是思考（比如刚跑完一个工具）就另起一步，别把两件事写进同一行。 */
    if (step) closeTimelineStep(step, true)
    step = createTimelineStep(target, 'think', '思考')
  }
  const body = step.querySelector('.tl-body')
  if (body) {const last=body.lastChild;if(last&&last.nodeType===3)last.appendData(value);else body.appendChild(document.createTextNode(value))}
  refreshTimeline(target)
}

function appendProcessRetry(target, event) {
  if (not(target)) return
  const active = activeTimelineStep(target)
  if (active) closeTimelineStep(active, 'interrupted')
  const count = event.attempt && event.maxAttempts ? '（' + event.attempt + '/' + event.maxAttempts + '）' : ''
  const title = !event.reason || event.reason === 'reconnect' ? '自动重连模型' + count : '重新生成回复'
  const step = createTimelineStep(target, 'think', title)
  step.setAttribute('data-model-retry', 'true')
  const body = step.querySelector('.tl-body')
  if (body) body.textContent = event.text || ''
  refreshTimeline(target)
}

function finishProcessRetry(target) {
  const step = target && activeTimelineStep(target)
  if (step && step.getAttribute('data-model-retry') === 'true') {
    closeTimelineStep(step, true)
    refreshTimeline(target)
    return true
  }
  return false
}

function appendProcessTool(target, name, args) {
  if (not(target)) return
  const running = activeTimelineStep(target)
  if (running) closeTimelineStep(running, true)
  const step = createTimelineStep(target, 'tool', toolStepTitle(name, args))
  step._toolArgs = args || {}
  const body = step.querySelector('.tl-body')
  if (body) {
    const detail = document.createElement('pre')
    detail.className = 'tl-args'
    detail.textContent = JSON.stringify(args || {}, null, 2)
    body.appendChild(detail)
  }
  refreshTimeline(target)
}

function appendProcessToolResult(target, name, result, executionOutcome) {
  if (not(target)) return
  const steps = timelineSteps(target)
  const step = steps.length > 0 ? steps[steps.length - 1] : null
  const value = String(result === undefined || result === null ? '' : result)
  const failed = window.agentUI ? window.agentUI.outcome(value) === 'failed' : /(^|\n)\s*(error|错误|failed|失败|DENIED:|DISABLED:)/i.test(value)
  if (step && step.classList.contains('tl-tool')) {
    closeTimelineStep(step, executionOutcome === 'cancelled' ? 'cancelled' : ['error','denied','disabled'].indexOf(executionOutcome) !== -1 ? false : not(failed))
    const body = step.querySelector('.tl-body')
    if (body && value !== '') {
      body.appendChild(window.agentMessageView.toolOutput(value))
    }
    if (window.agentUI) window.agentUI.diffPreview(step, name, step._toolArgs || {}, value)
  } else {
    /* 没有配对的工具步骤（比如旧宿主没发 tool:start）也要留下痕迹，不能静默丢。 */
    appendProcessText(target, '\n' + String(name || '工具') + '：' + value + '\n')
  }
  refreshTimeline(target)
}

/* ---- 后台会话的思考过程 ----
   并发之后，一条会话完全可能整轮都在后台跑完（用户在别的会话里干活）：
   它的过程事件**不能进当前画布**（否则 A 的增量画到 B 上），但也不能像以前那样直接丢掉 ——
   丢了这条会话的 processHtml 就一直是空的，切回去整块「思考过程」都没有。
   用户 2026-09-19 报的「有的会话的思考过程没了」就是这个：只有被他盯着跑的那条才留下过程。

   做法：给每条后台会话存一个游离的 .thinking-content 节点，按事件往里面追加，
   每次追加后同步回 session.processHtml（和当前会话走同一套元素级操作，格式天然一致）。 */
function processRecord(sessionId) {
  const key = String(sessionId || '')
  if (pendingProcessSaves.has(key) && not(state.processBuffers[key])) flushProcessSaves()
  if (not(key)) return null
  if (not(state.processBuffers[key])) {
    const content = document.createElement('div')
    content.className = 'thinking-content'
    /* 续上这条会话已经记下的部分：它可能刚才是当前会话（过程活在 DOM 里，已经同步进
       processHtml），用户切走之后才轮到我们接手 —— 不续的话前半段会被整段盖掉。 */
    const session = findSessionById(key)
    if (session && Array.isArray(session.processTimeline)) {
      const last = session.processTimeline[session.processTimeline.length - 1]
      if (last && not(last.beforeText)) content.innerHTML = last.html || ''
    } else if (session && session.processHtml) content.innerHTML = session.processHtml
    state.processBuffers[key] = content
  }
  return state.processBuffers[key]
}

function commitProcessRecord(sessionId, deferred) {
  const key = String(sessionId || ''), content = state.processBuffers[key]
  const session = findSessionById(key)
  if (not(content) || not(session)) return
  saveProcessContent(session, content, '', deferred)
}

function dropProcessRecord(sessionId) {
  delete state.processBuffers[String(sessionId || '')]
}

/* 后台会话的过程事件只记进它自己的思考过程。 */
function recordBackgroundProcess(sessionId, event) {
  const key = String(sessionId || '')
  if (not(key)) return
  if (event.type === 'assistant:thinking') {
    const content = processRecord(key)
    finishProcessRetry(content)
    appendProcessText(content, event.text || '')
  } else if (event.type === 'assistant:retry') {
    appendProcessRetry(processRecord(key), event)
  } else if (event.type === 'tool:start') {
    appendProcessTool(processRecord(key), event.name, event.args || {})
  } else if (event.type === 'tool:result') {
    appendProcessToolResult(processRecord(key), event.name, event.result || '', event.outcome)
  } else if (event.type === 'notice' || event.type === 'capability:missing') {
    appendProcessText(processRecord(key), '\n' + (event.text || '') + '\n')
  } else {
    return
  }
  commitProcessRecord(key, event.type === 'assistant:thinking')
}

function recordApprovalFeedback(sessionId, text, failed = false) {
  if (sessionId === state.currentSessionId) {
    if (failed) addBubble('error', text)
    else updateThinking('\n' + text + '\n')
  } else if (sessionId) {
    appendProcessText(processRecord(sessionId), '\n' + text + '\n')
    commitProcessRecord(sessionId)
  }
}

async function handleChatApproval(sessionId, event) {
  if (event.expired === true || event.cancelled === true) {
    expireApproval(event.id)
    return
  }
  const request = event.request || {}
  const title = request.title || 'Approve action'
  const session = findSessionById(sessionId)
  const grant = approvalGrant(request, session)
  const label = sessionId === state.currentSessionId ? '' : session?.title || sessionId
  const decision = grant ? { approved: true, scope: 'once' } : await requestApproval(request, label, event.id)
  if (!decision) return
  try {
    const result = await window.dsh.approve(event.id, decision.approved)
    if (result?.ok !== true) return
  } catch (error) {
    if (error?.message === 'APPROVAL_NOT_FOUND') return
    recordApprovalFeedback(sessionId, '未能确认授权结果：' + formatError(error?.message), true)
    return
  }
  let text = (decision.approved ? '已批准：' : '已拒绝：') + title
  if (grant) text = '已按' + (grant === 'session' ? '本会话授权' : '放行清单') + '自动批准：' + title
  if (decision.approved && decision.scope !== 'once') {
    try {
      await rememberApproval(decision.scope, request, session)
      text += decision.scope === 'session' ? '（本会话内不再询问）' : '（已加入放行清单）'
    } catch (error) {
      text += '（未能保存放行规则：' + formatError(error?.message) + '）'
    }
  }
  recordApprovalFeedback(sessionId, text)
}

function updateThinking(text) {
  const body = beginThinking('')
  appendProcessText(body, text)
  saveThinkingProcess(body, true)
  updateRunStatus()
  scrollToBottom()
}

function appendThinkingToolStart(name, args) {
  const content = beginThinking('')
  appendProcessTool(content, name, args)
  saveThinkingProcess(content)
  updateRunStatus()
  scrollToBottom()
}

function appendThinkingToolResult(name, result, executionOutcome) {
  const content = beginThinking('')
  appendProcessToolResult(content, name, result, executionOutcome)
  saveThinkingProcess(content)
  updateRunStatus()
  scrollToBottom()
}

/* 把已记录的过程接进「进行中」的块：切回一条正在跑的会话时用它续上，
   不然会另起一个空的「正在思考...」，之前的过程看着像丢了。 */
function resumeThinking(seed) {
  const body = beginThinking(seed ? '' : '\u6b63\u5728\u601d\u8003...')
  if (seed) body.innerHTML = seed
  /* 续接：已有内容就在块里（seed 或空块），别再兜一次，否则保存回去会自己叠自己。 */
  state.thinkingBase = ''
  return body
}

function endThinking(label) {
  flushProcessSaves()
  clearWaitingTimer()
  /* 结束所有残留活动块，避免旧块失去引用后仍显示转圈。 */
  const blocks = Array.from(messagesContent().querySelectorAll('.thinking-active'))
  if (state.currentThinkingDetails && blocks.indexOf(state.currentThinkingDetails) === -1) blocks.push(state.currentThinkingDetails)
  for (const details of blocks) {
    details.classList.remove('thinking-active')
    const content = details.querySelector('.thinking-content')
    const step = content ? activeTimelineStep(content) : null
    /* 收尾时还在转圈的那步（比如等模型回复时）按完成结掉，耗时一并落盘。 */
    if (step) closeTimelineStep(step, label === '已停止' ? 'cancelled' : label === '执行失败' ? false : true)
    refreshTimelineSummary(details, content, false)
    const summary = details.querySelector('summary')
    const text = content ? timelineSummaryText(content, false) : ''
    /* 没有步骤的老块保持原标题，别把「思考过程」换成空的「已执行 0 步」。 */
    if (summary && text === '') summary.textContent = label || '思考过程'
    /* 本轮结束就折起，只留「已执行 N 步」这一行；用户想细看再点开。 */
    details.open = false
  }
  state.currentThinking = null
  state.currentThinkingDetails = null
  if (not(currentRunning()) || label) stopRunStatus()
}

/* ---- 运行状态行 ----
   消息区底部那一行「正在 读取 package.json…（12s）」。
   以前发出去之后界面上只有一条折叠条，用户分不清是在跑、卡住了还是已经结束。 */
const RUN_STATUS_TICK = 500

function currentStepTitle() {
  const step = state.currentThinking ? activeTimelineStep(state.currentThinking) : null
  if (not(step)) {
    const execution = currentSession() && currentSession().lastExecution
    const name = execution && execution.status === 'running' && execution.activeTool && execution.activeTool.name
    return name ? (TOOL_STEP_TITLES[name] || name) : ''
  }
  const title = step.querySelector('.tl-title')
  return title ? String(title.textContent || '') : ''
}

function updateRunStatus() {
  const box = byId('runStatus')
  if (not(box)) return
  if (not(currentRunning())) { stopRunStatus(); return }
  box.classList.remove('hidden')
  const label = byId('runStatusText')
  const title = currentStepTitle()
  const nextLabel = '正在 ' + (title || '分析任务') + '…'
  if (label && label.textContent !== nextLabel) label.textContent = nextLabel
  const active = state.currentThinking && activeTimelineStep(state.currentThinking)
  if (active) { const dur = active.querySelector('.tl-dur'); const start = Number(active._startAt || active.getAttribute('data-started-at')); if (dur && start) dur.textContent = formatDuration(Date.now() - start) }
  if (state.currentThinking) refreshTimeline(state.currentThinking)
  const time = byId('runStatusTime')
  const execution = currentSession() && currentSession().lastExecution
  const savedStart = execution && execution.status === 'running' && Date.parse(execution.startedAt)
  const start = savedStart || state.runStartedAt.get(state.currentSessionId)
  if (time) time.textContent = start ? '总等待 ' + formatDuration(Math.max(0, Date.now() - start)) : ''
}

function startRunStatus() {
  if (not(currentRunning())) return
  if (!state.runStartedAt.has(state.currentSessionId)) state.runStartedAt.set(state.currentSessionId, Date.now())
  updateRunStatus()
  if (state.runStatusTimer) return
  state.runStatusTimer = setInterval(updateRunStatus, RUN_STATUS_TICK)
}

function stopRunStatus() {
  if (state.runStatusTimer) {
    clearInterval(state.runStatusTimer)
    state.runStatusTimer = null
  }
  const box = byId('runStatus')
  if (box) box.classList.add('hidden')
}

function scheduleWaitingHint() {
  clearWaitingTimer()
  if (not(currentRunning())) return
  const sessionId = state.currentSessionId
  state.waitingTimer = setTimeout(() => {
    if (state.currentSessionId !== sessionId || not(currentRunning())) return
    /* 8 秒还没有任何增量才提示；这时时间线还是空的，补一步说明，别只留个空折叠条。 */
    const body = beginThinking('')
    if (timelineSteps(body).length === 0) {
      appendProcessText(body, '模型还没有返回，可能正在加载，请稍候…')
    }
    scrollToBottom()
  }, 8000)
}

/* 事件路由。后端是多实例池，每条事件都盖着发起它的 sessionId：
   - 当前会话（或老宿主没盖戳）的增量 → 正常画进 DOM；
   - 别的会话的事件 → 只有 finished 要处理（把权威消息写回那条会话 + 摘掉它的「在跑」），
     其余一律不碰 DOM（否则 A 的增量会画到 B 的画布上）。
   这样两条会话并行时，各自的增量各回各家。 */
function settleRun(sessionId, event) {
  const targetId = sessionId || state.currentSessionId
  if (not(targetId)) return
  liveReplies.delete(targetId)
  liveChatDeliveries.delete(targetId)
  /* finished 里带的是服务器手里的权威消息：断线期间丢掉的增量靠它一次补齐。
     注意别用空数组覆盖 —— 没有 messages 字段（比如 reset）就只摘运行标记。 */
  const timing = activeUserTiming.get(targetId)
  activeUserTiming.delete(targetId)
  if (Array.isArray(event.messages)) {
    const previous = findSessionById(targetId)?.messages?.filter(message => message.role === 'user') || []
    const userCount = event.messages.filter(message => message.role === 'user').length
    let userIndex = 0
    const messages = event.messages.map(message => {
      if (message.role !== 'user') return message
      const prior = previous[userIndex++]
      const elapsedMs = timing && userIndex === userCount ? Math.max(0, Date.now() - timing)
        : userCount === previous.length && Number.isFinite(prior?.elapsedMs) ? prior.elapsedMs : message.elapsedMs
      return Number.isFinite(elapsedMs) ? { ...message, elapsedMs } : message
    })
    updateSessionMessages(targetId, messages, event.memory,
      event.execution?.status === 'cancelled' ? event.execution.id : undefined)
  }
  if (targetId === state.currentSessionId && timing) {
    const label = document.querySelector('.bubble-elapsed[data-started-at="' + timing + '"]')
    if (label) { label.textContent = formatUserElapsed(Math.max(0, Date.now() - timing)); delete label.dataset.startedAt }
  }
  paintUserTiming()
  const completedSession = findSessionById(targetId)
  if (completedSession && event.execution) { completedSession.lastExecution = event.execution; saveSessionStore() }
  removeRun(targetId)
  /* 过程已经逐条同步进 session.processHtml 了，这里把游离累积区收掉 */
  commitProcessRecord(targetId)
  dropProcessRecord(targetId)
  const isCurrent = targetId === state.currentSessionId
  if (isCurrent) {
    const status = byId('statusLine')
    if (status && /^(模型连接中断，|正在重新连接模型服务|模型已响应，继续执行)/.test(String(status.textContent || ''))) setStatus('ready')
    const outcome = event.cancelled ? 'cancelled' : event.execution?.status
    endThinking(outcome === 'cancelled' ? '已停止' : outcome === 'failed' ? '执行失败' : '')
    clearWaitingTimer()
    // UI notifications are provisional; the finished snapshot is authoritative.
    // Rebuild only conversations that contain UI, preserving the old fast path.
    const messages = event.messages
    const needsUiReconcile = generativeUiChat && (generativeUiChat.hasLive() || (Array.isArray(messages) &&
      (messages.some(hasUiBlocks) || publishedHtmlByReply(messages).has(messages.length - 1))))
    if (state.liveRun !== true || needsUiReconcile || outcome === 'failed' || outcome === 'cancelled' || event.retryRequestId) renderMessages(completedSession)
    state.liveRun = false
    if (generativeUiChat && event.ui) generativeUiChat.interaction(event.ui)
  }
  renderWorkspaceList()
  markSessionRead(targetId)
  applyRunState()
  flushPendingMessage()
}

async function handleEvent(event) {
  if (not(event) || not(event.type) || event.rejectedRetry) return
  if (event.type.startsWith('workflows:')) {if(window.workflowUI)window.workflowUI.refresh();return}
  if (event.type.startsWith('knowledge:')) { if (window.knowledgeUI) window.knowledgeUI.refresh(true); return }
  if (event.type.startsWith('tasks:')) { if (window.scheduledTasks) window.scheduledTasks.onEvent(event); return }
  if (event.type === 'plugin:client-event') { if (window.clientPlugins) window.clientPlugins.clientEvent(event.plugin, event.payload); return }
  if (event.type === 'connection') { if (window.agentUI) window.agentUI.connection(event.connected, event.message); if (event.connected && window.workflowChat) window.workflowChat.syncRuns().catch(error => setStatus(error.message)); return }
  const eventSessionId = event.sessionId ? String(event.sessionId) : ''
  const isCurrent = eventSessionId === '' || eventSessionId === state.currentSessionId
  const targetId = eventSessionId || state.currentSessionId
  if (event.type === 'approval') return handleChatApproval(targetId, event)
  if (event.type === 'user') {
    liveChatDeliveries.delete(targetId)
    if (isCurrent) renderLiveChatDeliveries(currentSession())
    return
  }
  if (event.type === 'tool:result') recordLiveChatDelivery(event)
  if (event.type === 'user:steer-deferred') {
    queueMessage(event.text, [], null, targetId)
    return
  }
  if (event.type === 'user:steered') {
    if (isCurrent) addUserBubble(event.text)
    return
  }
  if (targetId && !isCurrent && event.type === 'assistant:delta') {
    const requestId = event.requestId || ''
    const prior = liveReplies.get(targetId)
    const text = (prior?.requestId === requestId ? prior.text : '') + (event.text || '')
    liveReplies.set(targetId, { requestId, text })
  }
  if (event.type === 'assistant:retry' || event.type === 'assistant:message' || event.type === 'tool:start' || event.type === 'error') liveReplies.delete(targetId)
  if (isCurrent && window.agentUI && event.type === 'tool:result') window.agentUI.planResult(event.result || '')
  if(window.workflowChat&&event.type==='tool:result')window.workflowChat.recordDraft(eventSessionId||state.currentSessionId,event.name,event.result)
  recordProcessTimeline(eventSessionId || state.currentSessionId, event)
  noteSessionReply(eventSessionId || state.currentSessionId, event)

  if (event.type === 'finished') {
    settleRun(eventSessionId, event)
    return
  }
  /* 别的会话的过程事件：不画进当前画布（它的最终结果由 finished 带回来），
     但**必须记进它自己的思考过程** —— 以前这里是直接 return，导致在后台跑完的会话
     切回去时「思考过程」整块是空的（用户 2026-09-19 报的 bug）。 */
  if (not(isCurrent)) {
    recordBackgroundProcess(eventSessionId, event)
    return
  }
  if (event.type === 'ui:interaction') {
    if (generativeUiChat && eventSessionId && eventSessionId === state.currentSessionId) generativeUiChat.interaction(event.snapshot)
    return
  }
  if (event.type === 'ui:surface') {
    // Require the exact session and an active run. A state poll started before
    // send() can return an older idle snapshot after the local run begins; the
    // existing live stream flag covers that window without persisting UI data.
    if (generativeUiChat && eventSessionId && eventSessionId === state.currentSessionId && (isSessionRunning(eventSessionId) || state.liveRun === true)) {
      generativeUiChat.notification(event, () => {
        const body = addBubble('assistant', '', { markdown: true, noActions: true })
        const wrapper = body.parentNode
        wrapper.classList.add('gui-chat-bubble')
        body.textContent = ''
        const host = document.createElement('div')
        host.className = 'gui-chat-slot'
        body.appendChild(host)
        return { host, wrapper }
      })
    }
    return
  }
  if (event.type === 'context:compress:start') {
    setStatus('compressing context (' + (event.count || 0) + ' messages)')
    return
  }
  if (event.type === 'context:compressed') {
    setStatus('context compressed (' + (event.compressedCount || 0) + ' messages)')
    return
  }
  if (event.type === 'assistant:retry') {
    clearWaitingTimer()
    const body = state.currentAssistant
    if (body && (!event.requestId || !body.dataset.requestId || body.dataset.requestId === event.requestId)) discardAssistantDraft()
    const content = beginThinking('')
    appendProcessRetry(content, event)
    saveThinkingProcess(content)
    updateRunStatus()
    scrollToBottom()
    setStatus(event.text || '模型连接中断，正在自动重连')
    return
  }
  if (event.type === 'assistant:thinking') {
    clearWaitingTimer()
    finishProcessRetry(state.currentThinking)
    updateThinking(event.text || '')
    return
  }
  if (event.type === 'assistant:delta') {
    clearWaitingTimer()
    if (finishProcessRetry(state.currentThinking)) saveThinkingProcess(state.currentThinking)
    reconcileAssistantAttempt(event.requestId)
    const body = beginAssistant()
    if (event.requestId) body.dataset.requestId = event.requestId
    body.dataset.raw = (body.dataset.raw || '') + (event.text || '')
    scheduleStreamPaint(body)
    scrollToBottom()
    return
  }
  if (event.type === 'assistant:message') {
    clearWaitingTimer()
    reconcileAssistantAttempt(event.requestId)
    endThinking()
    endAssistant(event.text || '')
    return
  }
  if (event.type === 'tool:start') {
    clearWaitingTimer()
    reconcileAssistantAttempt(event.requestId)
    if (state.currentAssistant) {
      state.currentAssistant = null
    }
    appendThinkingToolStart(event.name, event.args || {})
    return
  }
  if (event.type === 'tool:result') {
    appendThinkingToolResult(event.name, event.result || '', event.outcome)
    renderToolCard(event.name, event.result)
    scheduleWaitingHint()
    return
  }
  if (event.type === 'capability:missing') {
    clearWaitingTimer()
    updateThinking('\n' + (event.text || '') + '\n')
    showCapabilityModal(event.text || '')
    return
  }
  if (event.type === 'notice') {
    clearWaitingTimer()
    updateThinking('\n' + (event.text || '') + '\n')
    addBubble('notice', event.text || '')
    scrollToBottom()
    return
  }
  if (event.type === 'status') {
    setStatus(event.text)
    if (String(event.text || '').startsWith('thinking')) scheduleWaitingHint()
    return
  }
  if (event.type === 'error') {
    state.liveRun = false
    clearWaitingTimer()
    endThinking('执行失败')
    /* 半截正文也要按 markdown 收一次口，别让它留成源码。 */
    if (state.currentAssistant) {
      clearPendingPaint(state.currentAssistant)
      paintAssistantBody(state.currentAssistant)
      syncAssistantImages(state.currentAssistant)
      state.currentAssistant = null
    }
    addBubble('error', formatError(event.message || '未知错误'))
    return
  }
  /* finished 已经在 handleEvent 开头交给 settleRun 处理（它要能在「别的会话」上跑） */
  if (event.type === 'done') {
    clearWaitingTimer()
    endThinking()
    if (state.currentAssistant) endAssistant(event.text || '', false)
  }
}

function buildUserContent(text, images) {
  const hasImages = Array.isArray(images) && images.length > 0
  if (not(hasImages)) return text
  /* 只发图片：不要再塞 {"type":"text","text":""} 段 —— 有些模型服务直接判 400，
     而且这段空文本会跟着会话历史一直传下去。 */
  const head = String(text || '') === '' ? [] : [{ type: 'text', text: text }]
  return head.concat(images.map((url) => ({ type: 'image_url', image_url: { url } })))
}

/* 队列是**按会话**的：消息排在哪条会话上，就只在那条会话里被冲出去。
   不然 A 会话排队的消息会在 B 会话（或用户切走之后）被冲掉，还会把用户正打的字顶掉。 */
function queueMessage(text, images, bubble, sessionId = state.currentSessionId) {
  const item = {
    sessionId,
    text: String(text || ''),
    images: Array.isArray(images) ? images.slice() : [],
    bubble: bubble || null
  }
  if (!item.sessionId || (item.text === '' && item.images.length === 0)) return
  state.pendingMessages.push(item)
  if (sessionId === state.currentSessionId) setStatus('queued')
  updateComposerRunHint()
  scheduleQueueFlush()
}

const steeringRestarts = new Set()

function removeQueuedMessage(item) {
  const index = state.pendingMessages.indexOf(item)
  if (index < 0) return
  state.pendingMessages.splice(index, 1)
  item.bubble?.remove()
  updateComposerRunHint()
}

async function restartWithGuidance(item, queued, clearDraft = () => {}) {
  const { sessionId } = item
  if (steeringRestarts.has(sessionId) || (queued && !state.pendingMessages.includes(item))) return
  steeringRestarts.add(sessionId)
  updateComposerRunHint()
  try {
    await window.dsh.stop(sessionId)
    const deadline = Date.now() + 15000
    while (true) {
      const snapshot = await window.dsh.getState()
      const running = Array.isArray(snapshot.runningSessions)
        ? snapshot.runningSessions.includes(sessionId) : snapshot.running
      if (!running && !pendingDispatches.has(sessionId)) break
      if (Date.now() >= deadline) throw Error('当前回复尚未停止，请重试')
      await new Promise(resolve => setTimeout(resolve, 120))
    }
    const session = findSessionById(sessionId)
    if (!session) throw Error('会话已关闭')
    const conversation = await window.dsh.readConversation?.(sessionId)
    if (conversation?.messages?.length) {
      session.messages = conversation.messages
      if (conversation.memory) session.memory = conversation.memory
      saveSessionStore()
    }
    removeRun(sessionId)
    if (queued) removeQueuedMessage(item)
    clearDraft()
    await sendMessage({ queued: item, restart: true })
  } catch (error) {
    if (state.currentSessionId === sessionId) setStatus('引导失败：' + error.message)
  } finally {
    steeringRestarts.delete(sessionId)
    applyRunState()
  }
}

function queueCanResume(item) {
  return !item.held && !workspaceRejections.has(item.sessionId) && findSessionById(item.sessionId)
}

function scheduleQueueFlush() {
  if (state.queueTimer) clearTimeout(state.queueTimer)
  state.queueTimer = null
  if (!state.pendingMessages.some(queueCanResume)) return
  state.queueTimer = setTimeout(async () => {
    state.queueTimer = null
    if (!state.pendingMessages.some(queueCanResume)) return
    await syncRunningState()
    flushPendingMessage()
    scheduleQueueFlush()
  }, 2000)
}

function flushPendingMessage() {
  if (state.runLimit > 0 && runningTotal() >= state.runLimit) return
  const index = state.pendingMessages.findIndex(item =>
    queueCanResume(item) && !steeringRestarts.has(item.sessionId) && !isSessionRunning(item.sessionId) && !pendingDispatches.has(item.sessionId))
  if (index < 0) return
  const next = state.pendingMessages.splice(index, 1)[0]
  if (next.bubble && typeof next.bubble.remove === 'function') next.bubble.remove()
  sendMessage({ queued: next })
  updateComposerRunHint()
}

/* 与宿主对表，把「哪几条会话在跑」整份换成宿主说的样子。
   返回值 = 当前这条会话在不在跑（调用方最关心它）。 */
async function syncRunningState() {
  try {
    const next = await window.dsh.getState()
    if (window.agentUI) window.agentUI.connection(true)
    state.settings = next.settings || state.settings
    state.workspacePath = next.workspacePath || state.workspacePath
    hideStaleWorkspaceNotice()
    state.runLimit = Number(next.maxConcurrentRuns) > 0 ? Number(next.maxConcurrentRuns) : state.runLimit
    let redrawFailure = false
    if (next.executions) {
      let changed = false
      for (const id of Object.keys(next.executions)) {
        const session = findSessionById(id)
        if (!session) continue
        const receipt = executionReceipt(session)
        const failed = session.lastExecution?.status === 'failed'
        session.lastExecution = next.executions[id]
        if (executionReceipt(session) !== receipt) {
          changed = true
          if (id === state.currentSessionId && (failed || session.lastExecution?.status === 'failed')) redrawFailure = true
        }
      }
      if (changed) saveSessionStore()
    }
    syncSessionUnread()
    if (byId('statusLine') && byId('statusLine').getAttribute('data-connection') === 'error') setStatus('ready')
    const previousRuns = JSON.stringify(state.runs)
    applyRuns(next.runningSessions, next.running)
    if (JSON.stringify(state.runs) !== previousRuns) syncSessionBadges()
    if (redrawFailure && !currentRunning() && !pendingDispatches.has(state.currentSessionId)) renderMessages(currentSession())
    const cancelled = next.executions?.[state.currentSessionId]?.status === 'cancelled'
    applyRunState(cancelled ? '已停止' : '')
    return currentRunning()
  } catch (error) {
    if (window.agentUI) window.agentUI.connection(false, error.message)
    setStatus('服务连接失败：' + error.message)
    return currentRunning()
  }
}

/* 「正在发送」这件事唯一的时基。
   本地账本（state.runs）只靠事件/回调维护：事件流断线、切换会话时错过 finished、
   页面刷新过、await 的 send 挂在半路，都会让某条会话永远停在「在跑」—— 表现就是
   按钮停在「停止」、后续消息全被塞进队列（用户报的「切换会话之后就不能发送了」）。
   所以常驻一条 5 秒的对表：以宿主为准整份改写账本（顺带刷新设置/工作区），
   并把当前会话积压的队列冲出去。
   句柄 unref()：冒烟脚本把 app.js 跑在 vm 里，别让这条定时器拖住宿主进程。 */
function startRunPoll() {
  if (state.runPoll) return
  state.runPoll = setInterval(async () => {
    await syncRunningState()
    flushPendingMessage()
  }, 5000)
  if (state.runPoll && typeof state.runPoll.unref === 'function') state.runPoll.unref()
}

/* 池里一共几条在跑（含当前会话）—— 只有「满没满」这一个用途 */
function runningTotal() {
  let count = 0
  for (const id of Object.keys(state.runs)) {
    if (state.runs[id] === true) count += 1
  }
  return count
}

/* 输入框上方那条提示：**只在并发池满、而且本会话发得出去的时候**才出现。
   别的会话在跑但池还有空位 = 正常并发（R20 起后端就是多实例池，一条会话一台 worker），
   那种情况提示一句「可以同时发送」等于把正常能力说成异常，橙色点还容易被当成报错
   （用户 2026-09-19：既然已经支持并发了，这个是不是就多余了）。
   真正值得提前说的是**再发就会被拒**：池满时后端直接 503 POOL_BUSY、不排队（见 sendMessage），
   所以这里先说清楚，别让用户点完才撞红字。
   本会话自己也在跑时不说这句 —— 那时他按的是「停止」，Enter 也只会走 SESSION_BUSY 排队，
   「再发会被拒」不成立。
   runLimit 未知（旧宿主没回报 maxConcurrentRuns）时不猜 —— 宁可不提示，也不误报。 */
function pendingCountForCurrent() {
  let count = 0
  for (const item of state.pendingMessages) {
    if (item.sessionId === state.currentSessionId) count += 1
  }
  return count
}

function updateComposerRunHint() {
  const hint = byId('composerRunHint')
  if (not(hint)) return
  const total = runningTotal()
  const queued = pendingCountForCurrent()
  const full = state.runLimit > 0 && total >= state.runLimit && not(currentRunning())
  hint.classList.toggle('hidden', !full && !queued)
  if (queued) {
    const queuedItems = state.pendingMessages.filter(item => item.sessionId === state.currentSessionId)
    const workspaceBlocked = workspaceRejections.has(state.currentSessionId)
    const header = document.createElement('span')
    header.className = 'composer-queue-status'
    header.textContent = workspaceBlocked ? '待发送消息已暂停，请确认目录后手动发送'
      : queuedItems.some(item => item.held) ? '有未发送消息可取回' : queued + ' 条后续消息排队中，将按顺序发送'
    header.title = header.textContent
    hint.textContent = ''
    hint.appendChild(header)
    for (const item of queuedItems) {
      const held = item.held || workspaceBlocked
      const row = document.createElement('div')
      row.className = 'composer-queued-message'
      const preview = document.createElement('span')
      const draft = splitChatAttachments(item.text)
      preview.textContent = [draft.text, draft.files.length && draft.files.length + ' 个附件', item.images.length && item.images.length + ' 张图片'].filter(Boolean).join(' · ')
      preview.title = preview.textContent
      row.appendChild(preview)
      const take = () => {
        const current = composerMessage()
        if (current.text || current.images.length || chatUploads) {
          setStatus('请先处理输入框中已有的草稿，再取回这条消息')
          return
        }
        if (state.currentSessionId !== item.sessionId || !state.pendingMessages.includes(item)) return
        clearedSendDrafts.delete(item.sessionId)
        restoreComposer(item)
        removeQueuedMessage(item)
        byId('input').focus()
      }
      const primary = held ? ['取回草稿', take] : ['立即引导', () => restartWithGuidance(item, true)]
      for (const [label, action] of [primary, ['删除', () => removeQueuedMessage(item)]]) {
        const button = document.createElement('button')
        button.type = 'button'
        button.textContent = label
        button.disabled = steeringRestarts.has(item.sessionId)
        button.addEventListener('click', action)
        row.appendChild(button)
      }
      hint.appendChild(row)
    }
  } else if (full) {
    hint.textContent = '\u5e76\u53d1\u5df2\u6ee1\uff08' + total + '/' + state.runLimit +
      '\uff09\uff0c\u518d\u53d1\u4f1a\u88ab\u62d2 \u2014\u2014 \u7b49\u4e00\u6761\u8dd1\u5b8c\uff0c\u6216\u5230\u8bbe\u7f6e\u91cc\u8c03\u5927\u4e0a\u9650'
  }
}

/* 发送按钮支持后续消息，停止只作用于当前会话。 */
function applyRunState(endLabel) {
  const running = currentRunning()
  if (window.agentUI) { window.agentUI.runState(running) }
  if (not(running)) endThinking(endLabel)
  updateComposerAction()
  const input = byId('input')
  if (input) {
    input.contentEditable = 'true'
    input.classList.remove('disabled')
  }
  updateComposerRunHint()
  /* 本会话在跑就把底部状态行挂上（含 500ms 刷新耗时），不跑就收掉。 */
  if (running) startRunStatus()
  else stopRunStatus()
}

function updateComposerAction() {
  const send = byId('send')
  if (!send) return
  const hasDraft = Boolean(byId('input')?.textContent.trim() || byId('composerAttachments')?.querySelector('img, [data-chat-attachment]'))
  const running = currentRunning()
  const stopping = !hasDraft && running
  const icon = stopping ? 'stop' : 'send'
  const mark = send.querySelector('[data-icon]')
  if (mark && mark.getAttribute('data-icon') !== icon) {
    mark.setAttribute('data-icon', icon)
    if (window.renderIcon) mark.innerHTML = window.renderIcon(icon)
  }
  send.classList.toggle('stop', stopping)
  send.disabled = !hasDraft && !running
  send.title = stopping ? '停止回复' : running ? (followUpStrategy() === 'steer' ? '立即引导' : '排队发送') : '发送'
  send.setAttribute('aria-label', send.title)
}

const PERMISSION_LABELS = {
  readonly: '\u4ec5\u53ef\u67e5\u770b',
  workspace: '\u5de5\u4f5c\u533a\u5185\u4fee\u6539',
  full: '\u5b8c\u5168\u6743\u9650'
}
const PERMISSION_ICONS = { readonly: 'shield-check', workspace: 'shield-edit', full: 'shield-warn' }
const PERMISSION_HINTS = {
  readonly: '文件只读，不能写入或编辑；命令需单独授权。',
  workspace: '可修改工作区文件；命令和浏览器操作会询问确认，可选择仅一次或本会话授权。',
  full: '允许普通命令和文件写入；删除等危险操作仍需确认。'
}

function permissionInfo(mode) {
  const key = PERMISSION_LABELS[mode] ? mode : 'workspace'
  return { mode: key, label: PERMISSION_LABELS[key], icon: PERMISSION_ICONS[key] }
}

function closePermissionMenus(except) {
  const dropdowns = document.querySelectorAll('[data-permission-dropdown]')
  for (const root of dropdowns) {
    if (except && root === except) continue
    const menu = root.querySelector('.dropdown-menu')
    const trigger = root.querySelector('.dropdown-trigger')
    if (menu) menu.classList.add('hidden')
    if (trigger) trigger.setAttribute('aria-expanded', 'false')
    root.classList.remove('open')
  }
}

function renderPermission() {
  const mode = state.settings && state.settings.permissionMode ? state.settings.permissionMode : 'workspace'
  const info = permissionInfo(mode)
  const dropdowns = document.querySelectorAll('[data-permission-dropdown]')
  for (const root of dropdowns) {
    root.setAttribute('data-permission-mode', info.mode)
    const trigger = root.querySelector('.dropdown-trigger')
    const name = '权限模式：' + info.label
    trigger.title = name + '。' + PERMISSION_HINTS[info.mode]
    trigger.setAttribute('aria-label', name)
    const label = root.querySelector('[data-permission-label]')
    if (label) label.textContent = info.label
    const icon = root.querySelector('[data-permission-icon]')
    if (icon) { icon.setAttribute('data-icon', info.icon); if (window.renderIcon) icon.innerHTML = window.renderIcon(info.icon) }
    const items = root.querySelectorAll('[data-permission-option]')
    for (const item of items) {
      const active = item.getAttribute('data-permission-option') === info.mode
      item.classList.toggle('active', active)
      item.setAttribute('aria-pressed', String(active))
      const check = item.querySelector('.dropdown-check')
      if (check) check.classList.toggle('hidden', not(active))
    }
    const menu = root.querySelector('.dropdown-menu')
    if (menu) {
      let hint = menu.querySelector('.dropdown-hint')
      if (not(hint)) {
        hint = document.createElement('div')
        hint.className = 'dropdown-hint'
        menu.appendChild(hint)
      }
      hint.textContent = PERMISSION_HINTS[info.mode] || ''
    }
  }
}

async function setPermissionMode(mode) {
  const info = permissionInfo(mode)
  state.settings = await window.dsh.saveSettings({ permissionMode: info.mode })
  renderPermission()
  setStatus('permission ' + info.mode)
}

function setupPermissionDropdowns() {
  const dropdowns = document.querySelectorAll('[data-permission-dropdown]')
  for (const root of dropdowns) {
    const trigger = root.querySelector('.dropdown-trigger')
    const menu = root.querySelector('.dropdown-menu')
    if (not(trigger) || not(menu)) continue
    const items = Array.from(menu.querySelectorAll('[data-permission-option]'))
    const open = () => {
      closePermissionMenus(root)
      if (root.closest('.composer-toolbar')) closeComposerModelMenu()
      menu.classList.remove('hidden')
      root.classList.add('open')
      trigger.setAttribute('aria-expanded', 'true')
      const selected = items.find(item => item.classList.contains('active')) || items[0]
      selected.focus({ preventScroll: true })
    }
    trigger.addEventListener('click', (event) => {
      event.stopPropagation()
      if (menu.classList.contains('hidden')) open()
      else closePermissionMenus()
    })
    for (const item of items) {
      item.addEventListener('click', (event) => {
        event.stopPropagation()
        const nextMode = item.getAttribute('data-permission-option')
        setPermissionMode(nextMode).catch((error) => addBubble('error', formatError(error && error.message ? error.message : String(error))))
        closePermissionMenus()
        trigger.focus({ preventScroll: true })
      })
    }
    root.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape' && !menu.classList.contains('hidden')) {
        event.preventDefault()
        event.stopPropagation()
        closePermissionMenus()
        trigger.focus({ preventScroll: true })
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        if (event.target === trigger) open()
        else {
          const index = items.indexOf(document.activeElement)
          items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus()
        }
      }
    })
  }
  document.addEventListener('click', () => closePermissionMenus())
  document.addEventListener('focusin', (event) => closePermissionMenus(event.target.closest('[data-permission-dropdown]')))
}
/* 内置插件的展示信息：标题 / 图标 / 说明 */
const PLUGIN_META = {
  'builtin/browser-tools': { title: '浏览器工具', icon: 'plugin', description: '浏览器操作、页面检查与自动化测试' },
  'builtin/self-validate': { title: '运行验证', icon: 'plugin', description: '管理后台进程、等待服务就绪并记录验证结果' },
  'core/plans': { title: '任务计划', icon: 'plugin', description: '通过工具结果记录计划与实际进度，不代替执行状态' },
  'core/mcp': { title: 'MCP 连接器', icon: 'plugin', description: '连接外部 MCP 服务并注册其工具' },
  'core/contracts': { title: '协议契约', icon: 'plugin', description: '服务接口与事件校验' },
  'core/state': { title: '会话状态', icon: 'plugin', description: '会话状态与合法迁移' },
  'core/flow': { title: '流程策略', icon: 'plugin', description: 'Agent 执行策略' },
  'core/config': { title: '运行配置', icon: 'plugin', description: 'Agent 运行配置' },
  'core/permissions': { title: '权限管理', icon: 'plugin', description: '工具操作权限与审批' },
  'core/tools': { title: '工具注册', icon: 'plugin', description: '工具校验与调度' },
  'core/prompts': { title: '提示词管理', icon: 'plugin', description: '组装模型提示词' },
  'core/context': { title: '上下文管理', icon: 'plugin', description: '处理模型上下文' },
  'core/skills': { title: '技能管理', icon: 'plugin', description: '技能内容处理' },
  'core/llm': { title: '模型服务', icon: 'plugin', description: '模型请求与响应校验' },
  'core/sessions': { title: '会话存储', icon: 'plugin', description: '事件日志、快照与恢复' },
  'core/memory': { title: '记忆管理', icon: 'plugin', description: '会话记忆与上下文压缩' },
  'core/agent-loop': { title: '执行循环', icon: 'plugin', description: 'Agent 执行、超时与取消' },
  'core/agents': { title: '智能体管理', icon: 'plugin', description: 'Agent 实例生命周期' },
  'builtin/fs-tools': { title: '\u6587\u4ef6\u8bfb\u5199', icon: 'folder', description: '\u6d4f\u89c8\u3001\u8bfb\u53d6\u3001\u521b\u5efa\u3001\u7f16\u8f91\u5de5\u4f5c\u533a\u5185\u7684\u6587\u4ef6\uff08list_dir / read_file / write_file / edit_file\uff09' },
  'builtin/search-tools': { title: '\u5185\u5bb9\u641c\u7d22', icon: 'model', description: '\u6309\u5173\u952e\u8bcd\u641c\u7d22\u5de5\u4f5c\u533a\u6587\u4ef6\u5185\u5bb9\uff08search_files\uff09' },
  'builtin/shell-tools': { title: '\u547d\u4ee4\u6267\u884c', icon: 'send', description: '\u5728\u5de5\u4f5c\u533a\u91cc\u6267\u884c\u672c\u5730\u547d\u4ee4\uff0c\u53d7\u6743\u9650\u6863\u4f4d\u7ea6\u675f\uff08run_command\uff09' },
  'builtin/skill-tools': { title: '\u5185\u7f6e\u6280\u80fd', icon: 'plugin', description: '\u968f\u5305\u5185\u7f6e\u7684 Markdown \u6280\u80fd\u5e93\uff08SKILL.md\uff09\uff1a\u6309\u4efb\u52a1\u53d6\u7528\u73b0\u6210\u64cd\u4f5c\u6307\u5357\uff08load_skill / search_skills\uff09' }
}

function pluginDisabledList() {
  const settings = state.settings || {}
  return Array.isArray(settings.disabledPlugins) ? settings.disabledPlugins : []
}

function isPluginEnabled(name) {
  return pluginDisabledList().indexOf(String(name || '')) === -1
}

function updateShortcutMeta() {
  const enabled = cachedPluginList.filter((name) => isPluginEnabled(name)).length
  const meta = byId('customizeCount')
  if (meta) {
    const skills = typeof systemSkillList === 'undefined' ? [] : systemSkillList
    const total = enabled + skills.filter((item) => !(state.settings.disabledSkills || []).includes(item.id)).length
    meta.textContent = String(total)
    meta.title = '已启用的技能与插件数量'
  }
  const library = byId('libraryCount')
  if (library) {
    library.title = '知识库数量'
  }
}

async function togglePlugin(name) {
  const target = String(name || '')
  if (target === '') return
  const disabled = pluginDisabledList().slice()
  const index = disabled.indexOf(target)
  if (index === -1) disabled.push(target)
  else disabled.splice(index, 1)
  state.settings = await window.dsh.saveSettings({ disabledPlugins: disabled })
  renderPlugins()
  setStatus(isPluginEnabled(target) ? '\u63d2\u4ef6\u5df2\u542f\u7528\uff1a' + target : '\u63d2\u4ef6\u5df2\u505c\u7528\uff1a' + target)
}

let cachedPluginList = []
let cachedToolList = []

function renderPlugins(plugins, tools) {
  const element = byId('pluginList')
  /* 缓存最近一次列表：togglePlugin 等只有 settings 变化的重渲染直接复用 */
  if (Array.isArray(plugins)) cachedPluginList = plugins
  updateShortcutMeta()
  if (not(element)) return
  if (Array.isArray(tools)) cachedToolList = tools
  element.textContent = ''
  const pluginNames = cachedPluginList.filter(name => !window.extensionUI || !window.extensionUI.isManagedPlugin(name))
  const toolItems = cachedToolList
  if (byId('capTabPlugins')) byId('capTabPlugins').textContent = '插件 ' + (pluginNames.length + (window.extensionUI ? window.extensionUI.packageCount('plugin') : 0))
  if (pluginNames.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'muted'
    empty.textContent = '\u672a\u52a0\u8f7d\u63d2\u4ef6'
    element.appendChild(empty)
    return
  }
  for (const name of pluginNames) {
    const meta = PLUGIN_META[name] || { title: '扩展插件', icon: 'plugin', description: '' }
    const pluginTools = toolItems.filter((tool) => tool && tool.plugin === name)
    const enabled = isPluginEnabled(name)

    const card = document.createElement('div')
    card.className = 'plugin-card' + (enabled ? '' : ' plugin-off')

    const head = document.createElement('div')
    head.className = 'plugin-card-head'
    const icon = document.createElement('span')
    icon.className = 'icon plugin-card-icon'
    icon.setAttribute('data-icon', meta.icon)
    if (window.renderIcon) icon.innerHTML = window.renderIcon(meta.icon)
    const title = document.createElement('span')
    title.className = 'plugin-card-title'
    title.textContent = meta.title
    const sub = document.createElement('span')
    sub.className = 'plugin-card-sub'
    sub.textContent = name
    const spacer = document.createElement('span')
    spacer.className = 'plugin-card-spacer'

    const toggle = document.createElement('button')
    toggle.className = 'plugin-switch' + (enabled ? ' on' : '')
    toggle.setAttribute('role', 'switch')
    toggle.setAttribute('aria-checked', String(enabled))
    toggle.setAttribute('aria-label', meta.title)
    toggle.title = enabled ? '\u70b9\u51fb\u505c\u7528' : '\u70b9\u51fb\u542f\u7528'
    const knob = document.createElement('span')
    knob.className = 'plugin-switch-knob'
    toggle.appendChild(knob)
    toggle.addEventListener('click', (event) => {
      event.stopPropagation()
      toggle.disabled = true
      togglePlugin(name).catch((error) => {
        byId('capabilityNotice').textContent = formatError(error && error.message ? error.message : String(error))
        toggle.disabled = false
      })
    })

    head.appendChild(icon)
    head.appendChild(title)
    head.appendChild(sub)
    head.appendChild(spacer)
    head.appendChild(toggle)

    const desc = document.createElement('div')
    desc.className = 'plugin-card-desc'
    desc.textContent = meta.description || (pluginTools.map((tool) => tool.name).join(' / '))

    const chips = document.createElement('div')
    chips.className = 'plugin-card-tools'
    if (pluginTools.length === 0) {
      const none = document.createElement('span')
      none.className = 'plugin-tool-chip'
      none.textContent = '\u65e0\u5de5\u5177'
      chips.appendChild(none)
    }
    for (const tool of pluginTools) {
      const chip = document.createElement('span')
      chip.className = 'plugin-tool-chip'
      chip.textContent = tool.name
      chip.title = (tool.exposedName || tool.name) + (tool.description ? '\n' + tool.description : '')
      chips.appendChild(chip)
    }

    card.appendChild(head)
    card.appendChild(desc)
    card.appendChild(chips)
    element.appendChild(card)
  }
}

function renderWorkspace() {
  const element = byId('workspacePath')
  if (element) {
    element.textContent = state.workspacePath || '未选择工作区'
    element.title = state.workspacePath || ''
  }
  renderWorkspaceList()
}

function readReplyLanguage() {
  const root = document.querySelector('[data-reply-dropdown]')
  if (not(root)) return 'zh'
  const active = root.querySelector('[data-reply-option].active')
  return active && active.getAttribute('data-reply-option') === 'en' ? 'en' : 'zh'
}

function setReplyLanguageUI(lang) {
  const target = lang === 'en' ? 'en' : 'zh'
  const root = document.querySelector('[data-reply-dropdown]')
  if (not(root)) return
  const label = root.querySelector('[data-reply-label]')
  if (label) label.textContent = target === 'en' ? 'English' : '\u4e2d\u6587'
  const items = root.querySelectorAll('[data-reply-option]')
  for (const item of items) {
    const active = item.getAttribute('data-reply-option') === target
    item.classList.toggle('active', active)
    const check = item.querySelector('.dropdown-check')
    if (check) check.classList.toggle('hidden', not(active))
  }
}

function closeReplyMenus(except) {
  const dropdowns = document.querySelectorAll('[data-reply-dropdown]')
  for (const root of dropdowns) {
    if (except && root === except) continue
    const menu = root.querySelector('.dropdown-menu')
    if (menu) menu.classList.add('hidden')
    root.classList.remove('open')
  }
}

function setupReplyLanguageDropdown() {
  const dropdowns = document.querySelectorAll('[data-reply-dropdown]')
  for (const root of dropdowns) {
    const trigger = root.querySelector('.dropdown-trigger')
    const menu = root.querySelector('.dropdown-menu')
    if (not(trigger) || not(menu)) continue
    trigger.addEventListener('click', (event) => {
      event.stopPropagation()
      const willOpen = menu.classList.contains('hidden')
      closeReplyMenus(root)
      menu.classList.toggle('hidden', not(willOpen))
      root.classList.toggle('open', willOpen)
    })
    const items = root.querySelectorAll('[data-reply-option]')
    for (const item of items) {
      item.addEventListener('click', (event) => {
        event.stopPropagation()
        setReplyLanguageUI(item.getAttribute('data-reply-option'))
        scheduleSettingsSave()
        closeReplyMenus()
      })
    }
  }
  document.addEventListener('click', () => closeReplyMenus())
}

function readSettingsForm() {
  return {
    maxIterations: Math.max(1, Math.min(500, Number(byId('maxIterations').value) || 100)),
    /* 并发会话上限：后端按会话起 worker，这里就是「同时能跑几条」 */
    maxConcurrentRuns: Math.max(1, Math.min(64, Number(byId('maxConcurrentRuns').value) || 8)),
    maxTokens: Number(byId('maxTokens').value) || 0,
    contextWindowTokens: Number(byId('contextWindowTokens').value) || 0,
    contextAutoCompress: byId('contextAutoCompress').checked,
    keepRecentMessages: Math.max(2, Math.min(500, Number(byId('keepRecentMessages').value) || 50)),
    requestTimeoutMs: Math.max(5000, Math.min(3600000, (Number(byId('requestTimeoutSeconds').value) || 1800) * 1000)),
    replyLanguage: readReplyLanguage()
  }
}

function shortenPath(value, max) {
  const text = String(value || '')
  const limit = max || 46
  if (text.length <= limit) return text
  const keep = Math.floor((limit - 3) / 2)
  return text.slice(0, keep) + '...' + text.slice(text.length - keep)
}

function renderDefaultWorkspace() {
  const element = byId('defaultWorkspacePath')
  if (not(element)) return
  const actual = (state.settings && state.settings.recentWorkspacePath) || ''
  element.textContent = actual || '未设置'
  element.title = actual
  const copy = byId('copyDefaultWorkspace')
  if (copy) copy.disabled = !actual
}

async function saveDefaultWorkspace(chosen) {
  if (not(chosen)) return
  const button = byId('chooseDefaultWorkspace')
  button.disabled = true
  try {
    state.settings = await window.dsh.saveSettings({ recentWorkspacePath: chosen })
    hideStaleWorkspaceNotice()
    renderDefaultWorkspace()
    const normalize = (value) => {
      const text = String(value).replace(/\\/g, '/').replace(/\/+$/, '')
      return /^[a-z]:/i.test(text) ? text.toLowerCase() : text
    }
    if (normalize(state.settings.recentWorkspacePath) !== normalize(chosen)) setStatus('所选目录不可用，已改用默认目录')
    else setStatus('已保存，下次发送生效')
  } catch (error) {
    await alertDialog(formatError(error && error.message ? error.message : String(error)))
  } finally {
    button.disabled = false
  }
}

async function resetDefaultWorkspace() {
  const button = byId('resetDefaultWorkspace')
  button.disabled = true
  try {
    state.settings = await window.dsh.saveSettings({ recentWorkspacePath: '' })
    renderDefaultWorkspace()
    setStatus('已恢复默认目录')
  } catch (error) {
    await alertDialog(formatError(error && error.message ? error.message : String(error)))
  } finally {
    button.disabled = false
  }
}

async function pickChatFolder(startPath, onSelect) {
  if (window.dsh.isDesktop) {
    const path = await window.dsh.pickFolder()
    if (path) await onSelect(path)
    return
  }
  if (typeof window.dsh.pickNativeFolder === 'function') {
    let result
    try { result = await window.dsh.pickNativeFolder() } catch (error) { /* 使用服务端目录浏览器回退。 */ }
    if (result?.canceled) return
    if (result?.path) { await onSelect(result.path); return }
  }
  await openDirBrowser(startPath, onSelect)
}

async function chooseDefaultWorkspace(onSelect = saveDefaultWorkspace) {
  const button = byId('chooseDefaultWorkspace')
  button.disabled = true
  try {
    await pickChatFolder(recentWorkspaceFor(), onSelect)
  } catch (error) {
    await alertDialog(formatError(error && error.message ? error.message : String(error)))
  } finally {
    button.disabled = false
  }
}

function fillSettingsForm() {
  const settings = state.settings || {}
  renderDefaultWorkspace()
  byId('maxIterations').value = settings.maxIterations || 100
  byId('maxConcurrentRuns').value = settings.maxConcurrentRuns || 8
  byId('maxTokens').value = settings.maxTokens === undefined ? 32768 : settings.maxTokens
  byId('contextWindowTokens').value = settings.contextWindowTokens === undefined ? 131072 : settings.contextWindowTokens
  byId('contextAutoCompress').checked = settings.contextAutoCompress !== false
  byId('keepRecentMessages').value = settings.keepRecentMessages || 50
  byId('requestTimeoutSeconds').value = Math.round((settings.requestTimeoutMs || 1800000) / 1000)
  setReplyLanguageUI(settings.replyLanguage === 'en' ? 'en' : 'zh')
  renderProviderList()
  renderPermission()
}

function showSettingsTab(name) {
  const active = name || 'general'
  const tabs = document.querySelectorAll('[data-settings-tab]')
  for (const tab of tabs) tab.classList.toggle('active', tab.getAttribute('data-settings-tab') === active)
  const panels = document.querySelectorAll('[data-settings-panel]')
  for (const panel of panels) panel.classList.toggle('hidden', panel.getAttribute('data-settings-panel') !== active)
}

function openSettings() {
  fillSettingsForm()
  showSettingsTab('general')
  byId('settingsModal').classList.remove('hidden')
  refreshAgentService()
}

function closeSettings() {
  byId('settingsModal').classList.add('hidden')
}

/* Agent Service 随桌面启动。界面只显示状态。 */
async function refreshAgentService(showError) {
  if (!window.dsh?.serviceRequest || !byId('agentServiceState')) return
  try {
    const status = await window.dsh.serviceRequest('status')
    byId('agentServiceState').textContent = status.running ? '服务运行中 · 本机自动连接' :
      status.error ? '服务启动失败：' + status.error : '正在等待 Agent Service 启动'
  } catch (error) {
    if (showError) byId('agentServiceState').textContent = '无法读取 Agent Service 状态'
  }
}

let settingsSaveTimer = null
async function saveSettingsNow() {
  if (not(state.settings)) return
  state.settings = await window.dsh.saveSettings(readSettingsForm())
  renderModelSelect()
  renderModelInfo()
  renderPermission()
  renderWorkspace()
  setStatus('settings saved')
}

function scheduleSettingsSave() {
  if (settingsSaveTimer) clearTimeout(settingsSaveTimer)
  settingsSaveTimer = setTimeout(() => {
    saveSettingsNow().catch((error) => addBubble('error', formatError(error && error.message ? error.message : String(error))))
  }, 350)
}

function addComposerAttachment(dataUrl) {
  const box = byId('composerAttachments')
  if (not(box) || not(dataUrl)) return
  const item = document.createElement('div')
  item.className = 'composer-attachment'
  const image = document.createElement('img')
  image.src = dataUrl
  image.alt = 'pasted-image'
  const remove = document.createElement('button')
  remove.className = 'composer-attachment-remove'
  remove.textContent = '\u00d7'
  remove.addEventListener('click', () => {
    item.remove()
    autoResizeComposer()
  })
  item.appendChild(image)
  item.appendChild(remove)
  box.appendChild(item)
  autoResizeComposer()
}

function clearComposerAttachments() {
  const box = byId('composerAttachments')
  if (box) box.textContent = ''
}

function addComposerFile(file) {
  const item = document.createElement('div')
  item.dataset.chatAttachment = JSON.stringify(file)
  const name = document.createElement('span')
  name.textContent = file.name
  const remove = document.createElement('button')
  remove.type = 'button'
  remove.className = 'pill-button'
  remove.setAttribute('aria-label', '移除 ' + file.name)
  remove.textContent = '×'
  remove.addEventListener('click', () => { item.remove(); autoResizeComposer() })
  item.append(name, remove)
  byId('composerAttachments')?.appendChild(item)
  autoResizeComposer()
}

async function addComposerFiles(files) {
  if (chatUploads || !files.length) return
  const owner = state.currentSessionId
  clearedSendDrafts.delete(owner)
  chatUploads += 1
  const pending = document.createElement('span')
  pending.setAttribute('role', 'status')
  pending.textContent = '正在加载文件…'
  byId('composerAttachments')?.appendChild(pending)
  try {
    for (const file of files) {
      if (owner !== state.currentSessionId) break
      if (byId('composerAttachments')?.querySelectorAll('[data-chat-attachment]').length >= 8) {
        addBubble('error', '每条消息最多添加 8 个文件')
        break
      }
      try {
        if (file.size > 24 * 1024 * 1024) throw Error('单个文件不能超过 24 MB')
        if (/^image\/(png|jpeg|webp|gif)$/.test(file.type) && file.size <= 8 * 1024 * 1024) {
          const dataUrl = await new Promise((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () => resolve(reader.result)
            reader.onerror = () => reject(reader.error)
            reader.readAsDataURL(file)
          })
          if (owner === state.currentSessionId) addComposerAttachment(dataUrl)
          continue
        }
        const uploaded = await window.dsh.uploadChatAttachment(file.name, await file.arrayBuffer())
        if (owner === state.currentSessionId) addComposerFile(uploaded)
      } catch (error) {
        if (owner === state.currentSessionId) addBubble('error', file.name + '：' + error.message)
      }
    }
  } finally {
    pending.remove()
    chatUploads -= 1
    autoResizeComposer()
  }
}

function autoResizeComposer() {
  const input = byId('input')
  if (not(input)) return
  updateComposerAction()
  /* 空输入框直接把内联高度撤掉、回落到 CSS（min-height 52）——
     任何路径留下的脏内联高度（发完消息/编辑填入/恢复会话）到这里一律归零。
     用户两次报「重启后输入框又变高了」，与其追每条路径不如空了就归位。 */
  const content = String(input.innerText || '')
  const hasAttachment = input.querySelector && input.querySelector('img')
  if (content.trim() === '' && !content.includes('\n') && not(hasAttachment)) {
    input.style.height = ''
    input.classList.remove('needs-scroll')
    return
  }
  const scrollTop = input.scrollTop
  input.style.height = 'auto'
  input.style.height = input.scrollHeight + 'px'
  input.classList.toggle('needs-scroll', input.scrollHeight > input.clientHeight)
  input.scrollTop = scrollTop
}

function resizeComposerAtCaret() {
  autoResizeComposer()
  const input = byId('input')
  if (document.activeElement !== input || !input.classList.contains('needs-scroll')) return
  const selection = window.getSelection()
  const node = selection?.focusNode
  if (!node || !input.contains(node)) return
  const offset = selection.focusOffset
  const caret = document.createRange()
  caret.setStart(node, offset)
  caret.collapse(true)
  let rect = caret.getBoundingClientRect()
  if (!rect.height) {
    // Chromium may return an empty range for the trailing line added by insertLineBreak.
    if (node.nodeType === 3 && node.parentNode === input && /^\n*$/.test(node.nodeValue.slice(offset))) {
      let next = node.nextSibling
      while (next && (next.nodeName === 'BR' || next.nodeType === 3 && /^\n*$/.test(next.nodeValue))) next = next.nextSibling
      if (!next) {
        input.scrollTop = input.scrollHeight
        return
      }
    }
    const line = node === input ? node.childNodes[offset] || node.childNodes[offset - 1] : node
    if (line?.nodeType !== 1) return
    rect = line.getBoundingClientRect()
  }
  if (!rect.height) return
  const top = input.getBoundingClientRect().top + input.clientTop
  const bottom = top + input.clientHeight
  if (rect.bottom > bottom - 4) input.scrollTop += rect.bottom - bottom + 4
  else if (rect.top < top + 4) input.scrollTop += rect.top - top - 4
}

function recentWorkspaceFor() {
  return String((state.settings && state.settings.recentWorkspacePath) || '')
}
function sessionWorkspacePath(session) {
  if (session && session.knowledgeBaseId) return ''
  if (session ? session.scope === 'recent' : !state.activeProjectId) return recentWorkspaceFor()
  const projectId = session ? session.projectId : state.activeProjectId
  const project = ((state.settings && state.settings.projects) || []).find(item => item.id === projectId)
  return (project && project.folders && project.folders[0]) || (session && session.workspacePath) || state.workspacePath || ''
}
function followUpStrategy() {
  const control = byId('followUpStrategy')
  return control?.value === 'steer' ? 'steer' : 'queue'
}

async function sendMessage(options = {}) {
  const queued = options.queued
  if (chatUploads && !queued) return
  const targetId = queued?.sessionId || state.currentSessionId
  const { text, images } = queued || composerMessage()
  const clearSentDraft = (owner = targetId) => {
    if (queued) return false
    const here = state.currentSessionId === owner
    const draft = here ? composerMessage() : composerDrafts.get(owner)
    if (draft?.text !== text || JSON.stringify(draft.images) !== JSON.stringify(images)) return false
    if (here) restoreComposer(null)
    else composerDrafts.delete(owner)
    return true
  }
  if (text === '' && images.length === 0) return
  /* 本地账本只是记忆，可能是遗留的假状态（事件流断线 / 错过 finished）。
     直接排队会让用户看到「已加入队列，等待上一条完成」却永远等不到 —— 先跟宿主对一次表，
     宿主说这条会话没在跑就往下走正常发送。
     注意只关心**当前这条会话**：别的会话在跑完全不影响这里（多实例池）。 */
  if (!options.restart && steeringRestarts.has(targetId)) return
  if (!queued && isSessionRunning(targetId)) {
    await syncRunningState()
  }
  if (!options.restart && steeringRestarts.has(targetId)) return
  if (isSessionRunning(targetId) || pendingDispatches.has(targetId)) {
    const selected = followUpStrategy()
    const strategy = options.reverse ? (selected === 'queue' ? 'steer' : 'queue') : selected
    if (!queued && strategy === 'steer') {
      return restartWithGuidance({ sessionId: targetId, text, images }, false, clearSentDraft)
    }
    queueMessage(text, images, null, targetId)
    clearSentDraft()
    return
  }
  let session = targetId ? findSessionById(targetId) : currentSession()
  if (targetId && !session) return
  const workspace = sessionWorkspacePath(session)
  if (!workspace && !session?.knowledgeBaseId) {
    if (queued) {
      workspaceRejections.set(targetId, '')
      state.pendingMessages.unshift({ ...queued, held: true, bubble: null })
      updateComposerRunHint()
    }
    if (state.currentSessionId === targetId) addBubble('error', '\u8bf7\u5148\u9009\u62e9\u6216\u65b0\u5efa\u672c\u5730\u5de5\u4f5c\u533a\u76ee\u5f55')
    return
  }
  const active = activeModel() || {}
  if (not(active.baseURL) || not(active.model)) {
    addBubble('error', '\u8bf7\u5148\u914d\u7f6e\u6a21\u578b\uff1a\u670d\u52a1\u5730\u5740\u548c\u6a21\u578b\u540d\u4e0d\u80fd\u4e3a\u7a7a')
    openSettings()
    showSettingsTab('model')
    return
  }
  if (not(session)) {
    /* 首页直接发送与「新建会话」一样生成最近会话；选中空项目后发送，
       则归入该项目。独立工作区不一定已经建项目，也必须有自己的会话 id。 */
    const projectId = state.activeProjectId || ''
    const scope = projectId ? 'project' : 'recent'
    session = createSession(projectId || (state.settings && state.settings.currentProjectId), undefined, scope)
    state.currentSessionId = session.id
    if (generativeUiChat) generativeUiChat.reset(session.id)
    state.activeProjectId = scope === 'project' ? session.projectId : ''
    if (scope === 'project') state.expandedProjects[session.projectId] = true
    saveCurrentSessionId(session.id)
    renderWorkspaceList()
  }
  const sessionId = session ? session.id : ''
  pendingDispatches.add(sessionId)
  try {
  const probe = embeddingProbe(active, active.model)
  const embedding = probe && await probe
  const selected = activeModel()
  const modelChanged = selected?.id !== active.id || selected?.model !== active.model || selected?.baseURL !== active.baseURL || selected?.apiKey !== active.apiKey
  if (embedding || modelChanged) {
    if (queued) {
      state.pendingMessages.unshift({ ...queued, held: true, bubble: null })
      updateComposerRunHint()
    }
    if (state.currentSessionId === sessionId) addBubble('error', modelChanged
      ? '聊天模型已更改，本条消息未发送，请确认模型后重新发送。'
      : '当前是向量模型，不能用于聊天。本条消息未发送，请选择支持对话的模型。')
    return
  }
  const history = session && Array.isArray(session.messages) ? session.messages.slice() : []
  const memory = session && session.memory ? session.memory : undefined
  let workflowText=text
  try{if(window.workflowChat)workflowText=await window.workflowChat.textFor(session,text)}catch(error){if(state.currentSessionId===sessionId)addBubble('error','流程引用读取失败：'+error.message);return}
  if (options.restart) workflowText = '上一轮已被用户中断。请结合会话上下文，按本次引导重新考虑当前问题和未完成事项。\n\n' + workflowText
  const chatPayload = JSON.stringify({ text:workflowText, history, images, memory })
  const chatBytes = typeof Blob === 'function' ? new Blob([chatPayload]).size : chatPayload.length
  if (chatBytes > 32 * 1024 * 1024) {
    addBubble('error', '本次消息与附件过大，请减少附件或新建会话；草稿已保留。'); return
  }
  const userContent = buildUserContent(text, images)
  const sentAt = Date.now()
  const optimisticUser = { role: 'user', content: userContent, sentAt }
  if (state.currentSessionId === sessionId) endThinking()
  session.messages = session.messages.concat([optimisticUser])
  const recordSentMessage = () => {
    if (session !== findSessionById(sessionId)) return
    maybeAutoTitle(session, splitChatAttachments(text).text || (images.length > 0 ? '\u56fe\u7247' : ''))
    rememberSentMessage(splitChatAttachments(text).text)
    session.updatedAt = new Date().toISOString()
    saveSessionStore()
    renderWorkspaceList()
  }
  const here = () => state.currentSessionId === sessionId
  if (!queued || options.restart) {
    attachmentRejections.delete(session)
    if (here()) messagesContent().querySelector('.bubble[data-attachment-rejection]')?.remove()
  }
  if (here()) {
    messagesContent().querySelector('.bubble[data-failed-turn]')?.remove()
    messagesContent().querySelector('.bubble[data-workspace-rejection]')?.remove()
  }
  activeUserTiming.set(sessionId, sentAt)
  if (!userTimingTimer) userTimingTimer = setInterval(paintUserTiming, 250)
  const userBubble = here() ? addUserBubble(userContent, undefined, sentAt) : null
  if (clearSentDraft(sessionId)) clearedSendDrafts.add(sessionId)
  if (here() && window.agentUI) window.agentUI.clearPlan()
  addRun(sessionId)
  if (here()) state.liveRun = true
  applyRunState()
  if (here()) {
    beginThinking('\u6b63\u5728\u601d\u8003...')
    scheduleWaitingHint()
  }
  /* SESSION_BUSY：这条会话自己还在跑 → 排队等它（原有行为）。
     POOL_BUSY：整个池满了（设置里的并发上限）→ 不排队，排队也等不到，
     直接告诉用户把上限调大或稍后再发。 */
  let isBusy = false
  let rejectedBeforeRun = false
  try {
    const uiCapabilities = generativeUiChat ? await generativeUiChat.capabilities() : null
    await window.dsh.send(workflowText, history, images, memory, sessionId, uiCapabilities, workspace)
    workspaceRejections.delete(sessionId)
    recordSentMessage()
  } catch (error) {
    activeUserTiming.delete(sessionId)
    const elapsed = Math.max(0, Date.now() - sentAt)
    const label = userBubble?.parentNode.querySelector('.bubble-elapsed')
    if (label) { label.textContent = formatUserElapsed(elapsed); delete label.dataset.startedAt }
    const last = session?.messages?.[session.messages.length - 1]
    if (last?.sentAt === sentAt) { delete last.sentAt; last.elapsedMs = elapsed; saveSessionStore() }
    paintUserTiming()
    if (state.currentSessionId === sessionId) state.liveRun = false
    const message = error && error.message ? String(error.message) : String(error)
    const ipcError = window.dsh.isDesktop && error?.status === undefined ? message : ''
    const rejectedWorkspace = (error?.status === 400 && message === 'WORKSPACE_INVALID') ||
      ipcError === "Error invoking remote method 'chat:send': Error: WORKSPACE_INVALID"
    const rejectedAttachment = (error?.status === 404 && message === 'ATTACHMENT_NOT_FOUND') ||
      (error?.status === 500 && message === 'ATTACHMENT_READ_FAILED') ||
      ipcError === "Error invoking remote method 'chat:send': Error: ATTACHMENT_NOT_FOUND"
    rejectedBeforeRun = rejectedWorkspace || rejectedAttachment
    if (here()) endThinking()
    if (rejectedBeforeRun) {
      if (session !== findSessionById(sessionId)) return
      if (session.messages.includes(optimisticUser)) {
        session.messages = session.messages.filter(message => message !== optimisticUser)
        saveSessionStore()
      }
      if (rejectedWorkspace) workspaceRejections.set(sessionId, workspace)
      else attachmentRejections.add(session)
      const current = here() ? composerMessage() : composerDrafts.get(sessionId)
      const draft = { text, images }
      if (!queued && clearedSendDrafts.has(sessionId) && !current?.text && !current?.images.length) {
        if (here()) restoreComposer(draft)
        else composerDrafts.set(sessionId, draft)
      } else if (queued || current?.text !== text || JSON.stringify(current?.images) !== JSON.stringify(images)) {
        state.pendingMessages.unshift({ ...draft, sessionId, held: true, bubble: null })
      }
      return
    }
    const isPoolBusy = message.indexOf('POOL_BUSY') !== -1
    isBusy = not(isPoolBusy) && message.indexOf('BUSY') !== -1
    if (isBusy || isPoolBusy) {
      /* 这条没跑起来：把乐观写进去的用户消息回滚，避免历史里留下重复的一条 */
      if (session) {
        session.messages = history.slice()
        session.updatedAt = new Date().toISOString()
        saveSessionStore()
        renderWorkspaceList()
      }
      if (userBubble && typeof userBubble.remove === 'function') userBubble.remove()
    }
    if (isBusy || (isPoolBusy && queued)) {
      if (queued) state.pendingMessages.unshift(queued)
      else queueMessage(text, images, null, sessionId)
    } else if (isPoolBusy) {
      addBubble('error', '\u5e76\u53d1\u4f1a\u8bdd\u5df2\u8fbe\u4e0a\u9650\uff08' +
        (state.runLimit > 0 ? state.runLimit : '设置里配置的') +
        ' \u6761\uff09\uff0c\u8bf7\u7b49\u4e00\u6761\u8dd1\u5b8c\uff0c\u6216\u5230\u8bbe\u7f6e\u91cc\u8c03\u5927\u4e0a\u9650')
    } else {
      recordSentMessage()
      if (here()) addBubble('error', formatError(message))
    }
  } finally {
    /* 还排着队（SESSION_BUSY）就保持「在跑」的显示；否则摘掉本会话的运行标记 */
    if (not(isBusy)) removeRun(sessionId)
    else addRun(sessionId)
    if (rejectedBeforeRun && here() && session === findSessionById(sessionId)) renderMessages(session)
    applyRunState()
  }
  } finally {
    clearedSendDrafts.delete(sessionId)
    pendingDispatches.delete(sessionId)
    if (state.pendingMessages.length) scheduleQueueFlush()
  }
}

let textPromptQueue = Promise.resolve()
function promptText(title, defaultValue, options = {}) {
  const result = textPromptQueue.then(() => openTextPrompt(title, defaultValue, options))
  textPromptQueue = result.catch(() => {})
  return result
}
function openTextPrompt(title, defaultValue, options) {
  if (options.signal && options.signal.aborted) return Promise.resolve(null)
  const prior = document.activeElement
  return new Promise(resolve => {
    const modal = byId('textPromptModal'), input = byId('textPromptInput')
    const ok = byId('textPromptOk'), cancel = byId('textPromptCancel')
    byId('textPromptTitle').textContent = title
    input.type = options.type === 'password' ? 'password' : 'text'
    input.autocomplete = 'off'; input.maxLength = options.maxLength || 524288
    input.setAttribute('aria-labelledby', 'textPromptTitle')
    input.value = defaultValue || ''; modal.classList.remove('hidden'); input.focus()
    const cleanup = () => {
      modal.classList.add('hidden'); input.value = ''; input.type = 'text'
      ok.removeEventListener('click', onOk); cancel.removeEventListener('click', onCancel)
      input.removeEventListener('keydown', onKey)
      if (options.signal) options.signal.removeEventListener('abort', onCancel)
      setTimeout(() => { if (!document.querySelector('.modal:not(.hidden),.task-dialog:not(.hidden)') && prior && prior.isConnected) prior.focus() }, 0)
    }
    const onOk = () => { const value = options.type === 'password' ? input.value : input.value.trim(); cleanup(); resolve(value) }
    const onCancel = () => { cleanup(); resolve(null) }
    const onKey = event => {
      if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); onOk() }
      if (event.key === 'Escape') { event.preventDefault(); onCancel() }
    }
    ok.addEventListener('click', onOk); cancel.addEventListener('click', onCancel); input.addEventListener('keydown', onKey)
    if (options.signal) options.signal.addEventListener('abort', onCancel, { once: true })
  })
}

async function pickWorkspaceAction() {
  try {
    if (window.dsh.isDesktop) {
      await window.dsh.pickWorkspace()
    } else {
      const value = await promptText('\u9009\u62e9\u672c\u5730\u5de5\u4f5c\u533a\u8def\u5f84', state.workspacePath || '')
      if (not(value)) return
      await window.dsh.setWorkspace(value)
    }
    await refreshState()
  } catch (error) {
    addBubble('error', formatError(error && error.message ? error.message : String(error)))
  }
}

async function createWorkspaceAction() {
  try {
    if (window.dsh.isDesktop) {
      await window.dsh.createWorkspace()
    } else {
      const value = await promptText('\u65b0\u5efa\u5de5\u4f5c\u533a\u8def\u5f84', state.workspacePath || '')
      if (not(value)) return
      await window.dsh.setWorkspace(value)
    }
    await refreshState()
  } catch (error) {
    addBubble('error', formatError(error && error.message ? error.message : String(error)))
  }
}

async function openFolderAction(folder, copiedMessage) {
  if (not(folder)) return
  if (window.dsh.isDesktop) {
    const result = await window.dsh.openPath(folder)
    if (result) throw new Error(String(result))
    return
  }
  const done = await copyToClipboard(folder)
  setStatus(done ? copiedMessage : folder)
}

async function openWorkspaceAction() {
  try {
    await openFolderAction(state.workspacePath, '\u5de5\u4f5c\u533a\u8def\u5f84\u5df2\u590d\u5236')
  } catch (error) {
    addBubble('error', formatError(error && error.message ? error.message : String(error)))
  }
}

async function openProjectFolder(folder) {
  try {
    await openFolderAction(folder, '\u9879\u76ee\u76ee\u5f55\u8def\u5f84\u5df2\u590d\u5236')
  } catch (error) {
    addBubble('error', formatError(error && error.message ? error.message : String(error)))
  }
}

function renderProjectFolders() {
  const list = byId('projectFolderList')
  list.textContent = ''
  state.projectFolders.forEach((folder, index) => {
    const row = document.createElement('div')
    row.className = 'folder-item'
    const name = document.createElement('span')
    name.className = 'folder-name'
    name.textContent = workspaceLabel(folder)
    name.title = folder
    row.appendChild(name)
    if (index === 0) {
      const badge = document.createElement('span')
      badge.className = 'folder-badge'
      badge.textContent = '\u4e3b\u8981'
      row.appendChild(badge)
    }
    const open = document.createElement('button')
    open.type = 'button'
    open.className = 'folder-open'
    open.textContent = '\u6253\u5f00'
    open.title = '\u5728\u7cfb\u7edf\u6587\u4ef6\u7ba1\u7406\u5668\u4e2d\u6253\u5f00'
    open.setAttribute('aria-label', '\u6253\u5f00\u76ee\u5f55\uff1a' + folder)
    open.addEventListener('click', () => openProjectFolder(folder))
    row.appendChild(open)
    if (!replaceProjectRoot) {
      const remove = document.createElement('button')
      remove.className = 'folder-remove'
      remove.textContent = 'x'
      remove.addEventListener('click', () => removeProjectFolder(index))
      row.appendChild(remove)
    }
    list.appendChild(row)
  })
}

let projectPriorFocus = null
let replaceProjectRoot = false

function openProjectModal(project, replaceRoot = false) {
  const editing = project && project.id ? project : null
  projectPriorFocus = document.activeElement
  replaceProjectRoot = replaceRoot
  byId('projectAddFolder').textContent = replaceRoot ? '重选主目录' : '+ 添加工作目录'
  byId('projectCreate').disabled = replaceRoot
  state.editingProjectId = editing ? editing.id : ''
  state.projectFolders = editing ? (editing.folders || []).slice() : []
  byId('projectModalTitle').textContent = editing ? '\u7f16\u8f91\u5de5\u4f5c\u533a' : '\u65b0\u5efa\u5de5\u4f5c\u533a'
  byId('projectName').value = editing ? (editing.name || '') : ''
  renderProjectFolders()
  byId('projectModal').classList.remove('hidden')
  byId('projectName').focus()
}

function closeProjectModal() {
  state.editingProjectId = ''
  state.projectFolders = []
  replaceProjectRoot = false
  byId('projectModal').classList.add('hidden')
  projectPriorFocus?.focus()
  projectPriorFocus = null
}

async function addProjectFolder() {
  const folders = state.projectFolders
  try {
    await pickChatFolder((replaceProjectRoot && folders[0]) || state.workspacePath || '', path => {
      if (!modalVisible('projectModal') || state.projectFolders !== folders) return
      if (replaceProjectRoot) {
        folders[0] = path
        byId('projectCreate').disabled = false
      } else folders.push(path)
      renderProjectFolders()
    })
  } catch (error) {
    await alertDialog(formatError(error.message))
  }
}

async function reselectChatWorkspace(session, workspace) {
  if (session.id !== state.currentSessionId || workspace !== sessionWorkspacePath(session)) return
  if (session.scope === 'recent') {
    await chooseDefaultWorkspace(async path => {
      if (workspace !== recentWorkspaceFor()) return
      await saveDefaultWorkspace(path)
      const chosen = recentWorkspaceFor()
      if (chosen && chosen !== workspace) await switchProjectContext({ id: '', folders: [chosen] }, session.id)
    })
    return
  }
  const project = state.settings?.projects?.find(item => item.id === session.projectId)
  if (project?.folders?.[0] !== workspace) {
    setStatus('未找到该会话的项目主目录，请在工作区列表中检查项目设置')
    return
  }
  openProjectModal(project, true)
  await addProjectFolder()
}

function removeProjectFolder(index) {
  state.projectFolders.splice(index, 1)
  renderProjectFolders()
}

async function saveProjectFromModal() {
  const folders = state.projectFolders.slice()
  if (folders.length === 0) {
    await alertDialog('\u8bf7\u5148\u6dfb\u52a0\u81f3\u5c11\u4e00\u4e2a\u6587\u4ef6\u5939')
    return
  }
  const name = byId('projectName').value.trim() || workspaceLabel(folders[0])
  const editingId = state.editingProjectId
  if (editingId) {
    const projects = (state.settings.projects || []).map((item) => {
      if (item.id !== editingId) return item
      return Object.assign({}, item, { name, folders })
    })
    const patch = { projects }
    if (state.settings.currentProjectId === editingId) patch.workspacePath = folders[0]
    state.settings = await window.dsh.saveSettings(patch)
    closeProjectModal()
    await refreshState()
    setStatus('\u5de5\u4f5c\u533a\u5df2\u66f4\u65b0')
    return
  }
  const project = {
    id: 'project_' + Date.now().toString(36),
    name,
    folders
  }
  const projects = (state.settings.projects || []).concat(project)
  state.settings = await window.dsh.saveSettings({
    projects,
    currentProjectId: project.id,
    workspacePath: folders[0]
  })
  closeProjectModal()
  state.expandedProjects[project.id] = true
  state.activeProjectId = project.id
  const session = createSession(project.id)
  await refreshState()
  if (session) selectSession(session.id)
  setStatus('\u5de5\u4f5c\u533a\u5df2\u521b\u5efa')
}

let dirBrowserLoad = 0
let dirPriorFocus = null

async function openDirBrowser(startPath, onSelect) {
  if (!modalVisible('dirBrowserModal')) dirPriorFocus = document.activeElement
  state.dirSelectCallback = onSelect
  const notice = byId('dirBrowserNotice')
  notice.hidden = true
  notice.textContent = ''
  byId('dirBrowserModal').classList.remove('hidden')
  await loadDirBrowser(startPath, true)
}

function closeDirBrowser() {
  dirBrowserLoad += 1
  state.dirSelectCallback = null
  state.currentDirData = null
  byId('dirBrowserModal').classList.add('hidden')
  dirPriorFocus?.focus()
  dirPriorFocus = null
}

async function loadDirBrowser(target, allowParent = false) {
  const load = ++dirBrowserLoad
  state.currentDirData = null
  renderDirBrowser(null)
  byId('dirBrowserCancel').focus()
  try {
    const data = await window.dsh.listServerDir(target, allowParent)
    if (load !== dirBrowserLoad || !modalVisible('dirBrowserModal')) return
    state.currentDirData = data
    if (data.unavailablePath) {
      const notice = byId('dirBrowserNotice')
      notice.textContent = '原目录不可用：' + data.unavailablePath + '。已打开可用的上级目录。'
      notice.hidden = false
    }
    renderDirBrowser(data)
  } catch (error) {
    if (load !== dirBrowserLoad || !modalVisible('dirBrowserModal')) return
    await alertDialog(formatError(error && error.message ? error.message : String(error)))
  }
}

function renderDirBrowser(data) {
  byId('dirBrowserPath').textContent = data?.path || ''
  byId('dirBrowserUp').disabled = !data?.parent
  byId('dirBrowserNew').disabled = !data?.path
  byId('dirBrowserSelect').disabled = !data?.path
  const list = byId('dirBrowserList')
  list.textContent = ''
  const dirs = Array.isArray(data?.dirs) ? data.dirs : []
  for (const dir of dirs) {
    const button = document.createElement('button')
    button.className = 'dir-item'
    button.textContent = dir.name
    button.addEventListener('click', () => loadDirBrowser(dir.path))
    list.appendChild(button)
  }
}

async function selectProject(project) {
  if (not(project) || not(Array.isArray(project.folders)) || project.folders.length === 0) return
  /* 先把「展开 + 当前项目」落到本地并把列表画出来，再走 IPC。
     原来这一段排在 saveSettings / refreshState 之后：点一下要等一次 HTTP 往返 + 状态回读
     才看到会话列表展开（实测 200ms 上下，网络或主进程忙时更久），手一按就像卡住了。
     saveSettings 的返回值仍然覆盖 state.settings，状态最终以服务端为准。 */
  state.expandedProjects[project.id] = true
  state.activeProjectId = project.id
  const node = findProjectNode(project.id)
  if (node) {
    if (not(node.querySelector('.project-session-list'))) syncProjectNode(node, project, true)
  } else {
    renderProjectList()
  }
  renderWindowTitle()
  state.settings = await window.dsh.saveSettings({
    currentProjectId: project.id,
    workspacePath: project.folders[0]
  })
  const session = ensureProjectSession(project.id)
  await refreshState()
  if (session) {
    selectSession(session.id)
  } else {
    state.currentSessionId = ''
    renderMessages(null)
    renderWorkspaceList()
  }
  setStatus('\u5de5\u4f5c\u533a\u5df2\u5207\u6362')
}

function modalVisible(id) {
  const element = byId(id)
  return element && not(element.classList.contains('hidden'))
}

function handleGlobalKeydown(event) {
  if (event.isComposing || event.keyCode === 229) return
  const active = document.activeElement
  const activeTag = active ? active.tagName : ''
  const folderModal = modalVisible('dirBrowserModal') ? byId('dirBrowserModal') : modalVisible('projectModal') ? byId('projectModal') : null
  if (event.key === 'Tab' && folderModal && !['approvalModal', 'confirmModal', 'textPromptModal'].some(modalVisible)) {
    const controls = Array.from(folderModal.querySelectorAll('button, input')).filter(el => !el.disabled && el.tabIndex >= 0 && el.offsetParent !== null)
    const index = controls.indexOf(active)
    if (controls.length && (index < 0 || (event.shiftKey ? index === 0 : index === controls.length - 1))) {
      event.preventDefault()
      controls[event.shiftKey ? controls.length - 1 : 0].focus()
    }
    return
  }
  if (event.key === 'Escape') {
    if (modalVisible('approvalModal')) {
      event.preventDefault()
      approvalDenyScope()
      return
    }
    if (modalVisible('confirmModal')) {
      event.preventDefault()
      resolveConfirm(false)
      return
    }
    if (modalVisible('textPromptModal')) {
      event.preventDefault()
      byId('textPromptCancel').click()
      return
    }
    if (modalVisible('dirBrowserModal')) {
      event.preventDefault()
      closeDirBrowser()
      return
    }
    if (modalVisible('projectModal')) {
      event.preventDefault()
      closeProjectModal()
      return
    }
    if (modalVisible('settingsModal')) {
      event.preventDefault()
      byId('settingsModal').classList.add('hidden')
      return
    }
    if (modalVisible('capabilityModal')) {
      event.preventDefault()
      hideCapabilityModal()
      return
    }
    if (modalVisible('mcpDetailModal')) {
      event.preventDefault()
      closeMcpDetail()
      return
    }
    return
  }
  if (event.key !== 'Enter' || event.isComposing) return
  if (event.target === byId('input')) return
  if (activeTag === 'BUTTON' && active) {
    return
  }
  if (modalVisible('confirmModal')) {
    event.preventDefault()
    resolveConfirm(true)
    return
  }
  if (modalVisible('textPromptModal')) {
    event.preventDefault()
    byId('textPromptOk').click()
    return
  }
  if (folderModal === byId('dirBrowserModal')) {
    event.preventDefault()
    return
  }
  if (modalVisible('projectModal')) {
    event.preventDefault()
    if (!byId('projectCreate').disabled) saveProjectFromModal()
    return
  }
  if (modalVisible('settingsModal')) {
    event.preventDefault()
    closeSettings()
  }
}

function setupSidebarToggle() {
  const app = byId('app')
  const button = byId('sidebarToggle')
  if (not(app) || not(button)) return
  const setCollapsed = (collapsed, persist) => {
    app.classList.toggle('sidebar-collapsed', collapsed)
    button.title = collapsed ? '\u5c55\u5f00\u4fa7\u8fb9\u680f' : '\u6298\u53e0\u4fa7\u8fb9\u680f'
    button.setAttribute('aria-label', button.title)
    button.setAttribute('aria-expanded', collapsed ? 'false' : 'true')
    if (persist) {
      localStorage.setItem('dsh-sidebar-collapsed', collapsed ? '1' : '0')
      scheduleUiStorePush()
    }
  }
  /* 启动只应用布局。此时会话还没加载，写回会把服务端记录覆盖为空，
     并将本地时间戳顶成最新，使后续读取误认为空的本地数据更新。 */
  setCollapsed(localStorage.getItem('dsh-sidebar-collapsed') === '1')
  const toggle = () => setCollapsed(not(app.classList.contains('sidebar-collapsed')), true)
  button.addEventListener('click', toggle)
  document.addEventListener('app:toggle-sidebar', toggle)
}

function setupTitlebar() {
  const app = byId('app')
  const restore = byId('restoreChat')
  if (restore) {
    restore.addEventListener('click', () => {
      const button = byId('panelVscode')
      if (button) button.click()
      const sidebar = byId('sidebarToggle')
      if (sidebar) sidebar.focus()
    })
  }
  const sync = () => {
    const sidebar = byId('sidebarToggle')
    const panel = byId('panelToggle')
    if (app && sidebar) {
      const expanded = not(app.classList.contains('sidebar-collapsed'))
      sidebar.setAttribute('aria-label', expanded ? '折叠侧边栏' : '展开侧边栏')
      sidebar.setAttribute('aria-expanded', expanded ? 'true' : 'false')
    }
    if (app && panel) {
      const expanded = app.classList.contains('panel-open')
      panel.setAttribute('aria-label', expanded ? '收起文件面板' : '展开文件面板')
      panel.setAttribute('aria-expanded', expanded ? 'true' : 'false')
    }
    renderWindowTitle()
  }
  sync()
  const observer = new MutationObserver(sync)
  if (app) observer.observe(app, { attributes: true, attributeFilter: ['class'] })
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
  const panelTitle = byId('panelTitle')
  if (panelTitle) observer.observe(panelTitle, { childList: true, characterData: true, subtree: true })
}

function setupMessageResize() {
  const left = byId('contentResizeLeft')
  const right = byId('contentResizeRight')
  const frame = byId('contentFrame')
  const messages = byId('messages')
  const content = byId('messagesInner')
  if (not(left) || not(right) || not(frame) || not(messages) || not(content)) return
  const widthStyle = document.documentElement.style
  const saved = Number(localStorage.getItem('dsh-message-width'))
  if (saved >= 480) widthStyle.setProperty('--message-width', saved + 'px')
  const gap = 8, handleWidth = 8, handleHeight = 96
  let drag = null, hover = null
  const placeHandles = event => {
    const rect = frame.getBoundingClientRect()
    const bounds = content.getBoundingClientRect()
    const viewLeft = messages.getBoundingClientRect().left + messages.clientLeft
    const viewRight = viewLeft + messages.clientWidth
    const leftEnd = bounds.left - gap
    const rightStart = bounds.right + gap
    const y = event ? event.clientY - rect.top : 0
    const top = Math.max(0, Math.min(rect.height - handleHeight, y - handleHeight / 2))
    const place = (handle, start, end) => {
      const width = Math.max(0, end - start)
      handle.style.left = start - rect.left + 'px'
      handle.style.width = width + 'px'
      handle.style.top = top + 'px'
      const hovered = event && !event.buttons && y >= 0 && y < rect.height && event.clientX >= start && event.clientX < end
      handle.classList.toggle('visible', width >= 1 && (drag ? drag.handle === handle : !!hovered))
    }
    place(left, Math.max(viewLeft, leftEnd - handleWidth), leftEnd)
    place(right, rightStart, Math.min(viewRight, rightStart + handleWidth))
  }
  frame.addEventListener('pointermove', event => {
    if (drag && event.pointerId !== drag.pointerId) return
    if (drag) {
      const delta = (event.clientX - drag.x) * (drag.handle === right ? 2 : -2)
      const maxWidth = Math.min(frame.getBoundingClientRect().width - 36, 1400)
      const width = Math.max(Math.min(480, maxWidth), Math.min(maxWidth, drag.width + delta))
      widthStyle.setProperty('--message-width', width + 'px')
    } else hover = event
    placeHandles(event)
  })
  frame.addEventListener('pointerleave', () => {
    hover = null
    if (!drag) placeHandles()
  })
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(() => { if (!drag) placeHandles(hover) })
    observer.observe(messages)
    observer.observe(content)
  }
  placeHandles()
  for (const handle of [left, right]) {
    handle.addEventListener('pointerdown', event => {
      if (drag || event.button !== 0 || !handle.classList.contains('visible')) return
      event.preventDefault()
      handle.setPointerCapture(event.pointerId)
      drag = { handle, pointerId: event.pointerId, x: event.clientX, width: content.getBoundingClientRect().width,
        previous: widthStyle.getPropertyValue('--message-width') }
      document.body.classList.add('resizing')
      placeHandles(event)
    })
    const finish = event => {
      if (!drag || event.pointerId !== drag.pointerId) return
      if (event.type === 'pointerup') {
        const width = Math.round(content.getBoundingClientRect().width)
        localStorage.setItem('dsh-message-width', String(width))
        scheduleUiStorePush()
      } else widthStyle.setProperty('--message-width', drag.previous)
      drag = null
      hover = event.type === 'pointerup' ? event : null
      document.body.classList.remove('resizing')
      placeHandles(hover)
    }
    handle.addEventListener('pointerup', finish)
    handle.addEventListener('pointercancel', finish)
    handle.addEventListener('lostpointercapture', finish)
  }
}

/** 品牌行后面的系统徽章（用户：不同系统搞一个不同的标签，如 WIN7 / MAC / LINUX）。
 *  contextIsolation 下渲染层拿不到 process.platform，从 userAgent 认：
 *  Win7 = Windows NT 6.1；Win10/11 都是 NT 10.0 分不出来，统一显示 WIN；
 *  徽章样式 .brand-badge 早已在 style.css（灰底小圆角、uppercase）。
 *  DOM shim 里没有 navigator.userAgent 之外的直接平台位，mac/Win 由真机验。 */
function applyPlatformBadge() {
  const badge = byId('brandBadge')
  if (not(badge)) return
  const ua = String(navigator.userAgent || '')
  const nt = /Windows NT ([\d.]+)/.exec(ua)
  let label = 'Linux'
  if (nt) {
    label = nt[1].indexOf('6.1') === 0 ? 'Win7' : 'Win'
  } else if (/Mac OS X|Macintosh/.test(ua)) {
    label = 'Mac'
  }
  badge.textContent = label
  badge.title = '当前系统：' + label
}

/** 输入框的事件绑定。⚠️ 必须在 init 里、任何 await 之前就挂上：
    init 中途一旦抛异常（getState 失败、会话恢复出错……），后面的绑定全体缺席，
    输入框就「死」了 —— 自动高度 / 粘贴图片全都失灵（真机冒烟踩过）。 */
function setupComposer() {
  const input = byId('input')
  if (not(input)) return
  input.addEventListener('input', () => {
    clearedSendDrafts.delete(state.currentSessionId)
    resizeComposerAtCaret()
  })
  const fileDrag = event => Array.from(event.dataTransfer?.types || []).includes('Files')
  const composer = input.closest('.composer-card')
  window.addEventListener('resize', resizeComposerAtCaret)
  const highlightDrop = active => composer?.classList.toggle('is-file-dragover', active)
  document.addEventListener('dragover', event => {
    if (!fileDrag(event)) return
    event.preventDefault()
    highlightDrop(true)
  })
  document.addEventListener('dragleave', event => {
    if (!event.relatedTarget) highlightDrop(false)
  })
  document.addEventListener('drop', event => {
    highlightDrop(false)
    if (!fileDrag(event) || event.defaultPrevented) return
    event.preventDefault()
    void addComposerFiles(Array.from(event.dataTransfer.files || []))
  })
  /* 启动先归一化一次：不管上一次退出前高度停在哪，进来就是干净的 52px */
  autoResizeComposer()
  /* 兜底自愈：内容被任何途径改掉（撤销 / 拖字进来自动高度没跟上 / 脚本清空）
     不一定都发 input 事件 —— 用户见过「发完长消息输入框莫名其妙停在半屏高」。
     MutationObserver 只盯 childList/characterData，不盯 style，不会自己触发自己；
     只写 DOM 不发事件的路径全被它兜住。 */
  if (composerObserver) composerObserver.disconnect()
  composerObserver = new MutationObserver(autoResizeComposer)
  composerObserver.observe(input, {
    childList: true,
    characterData: true,
    subtree: true
  })
  input.addEventListener('paste', (event) => {
    const items = event.clipboardData ? event.clipboardData.items : null
    if (not(items)) return
    for (const item of items) {
      if (item.type.indexOf('image/') === 0) {
        event.preventDefault()
        const file = item.getAsFile()
        if (not(file)) continue
        clearedSendDrafts.delete(state.currentSessionId)
        const reader = new FileReader()
        reader.onload = () => addComposerAttachment(reader.result)
        reader.readAsDataURL(file)
      }
    }
  })
}

async function init() {
  if (window.applyIcons) window.applyIcons(document)
  setupMessageResize()
  setupMessageScroll()
  bindHistoryAutoLoad()
  setupSidebarToggle()
  setupTitlebar()
  autoResizeComposer()
  applyPlatformBadge()
  setupComposer()
  if (window.agentUI) window.agentUI.init({
    status: setStatus, setInput: setInputContent, input: () => byId('input').textContent || '',
    referencePath: () => {
      const session = currentSession()
      return (session ? session.scope === 'project' : state.activeProjectId) ? null : sessionWorkspacePath(session)
    },
    previewShare: window.dsh.previewShare,
    attachFiles: addComposerFiles, association: openSessionAssociation, workspace: () => byId('createWorkspace').click(), retry: reloadPage,
    closeComposerDropdowns: () => { closeComposerModelMenu(); closePermissionMenus() },
    logs: async () => { try { const info = await window.dsh.getState(); addBubble('notice', JSON.stringify({ runtime: info.runtime, executions: info.executions }, null, 2)) } catch (error) { addBubble('error', error.message) } }
  })
  const initial = await window.dsh.getState()
  if (window.agentUI) window.agentUI.connection(true)
  state.settings = initial.settings
  state.workspacePath = initial.workspacePath
  /* 会话存储：服务端优先（跟端口无关），拿完顺手把界面偏好校正一次。
     GET 失败会在 loadSessionStore 内部回落 localStorage，不会卡 init。 */
  await loadSessionStore()
  applyUiPrefsFromServer()
  loadSectionCollapsed()
  loadSentHistory()
  applySectionCollapse()
  const savedSessionId = readSavedCurrentSessionId()
  const savedSession = savedSessionId ? findSessionById(savedSessionId) : null
  if (savedSession) {
    state.currentSessionId = savedSession.id
    state.activeProjectId = savedSession.scope === 'recent' ? '' : savedSession.projectId
    if (savedSession.scope === 'recent' && !savedSession.knowledgeBaseId) {
      const workspacePath = recentWorkspaceFor()
      state.workspacePath = workspacePath
      if (workspacePath && (state.settings.currentProjectId || state.settings.workspacePath !== workspacePath)) {
        state.settings = await window.dsh.saveSettings({ workspacePath, currentProjectId: '' })
      }
    }
    if (savedSession.scope !== 'recent') state.expandedProjects[savedSession.projectId] = true
  } else {
    const initialProjectId = state.settings.currentProjectId
    if (initialProjectId) {
      state.expandedProjects[initialProjectId] = true
      const initialSession = ensureProjectSession(initialProjectId)
      state.currentSessionId = initialSession ? initialSession.id : ''
      state.activeProjectId = initialSession ? initialProjectId : ''
    }
  }
  saveCurrentSessionId(state.currentSessionId)
  renderSkills(initial.skills)
  renderPlugins(initial.plugins, initial.tools)
  renderMcp(initial.mcp)
  renderModelSelect()
  renderWorkspace()
  /* 宿主可能已经在跑几条会话（页面刚刷新过）：**先把账本铺上再画消息区** ——
     renderMessages 要靠 currentRunning() 判断「这条会话是不是正在跑」，
     顺序反了会画出一个静态过程块、紧接着又起一个空块（重复）。 */
  if (initial.executions) for (const id of Object.keys(initial.executions)) { const session = findSessionById(id); if (session) session.lastExecution = initial.executions[id] }
  for (const sessions of Object.values(sessionStore)) for (const session of Array.isArray(sessions) ? sessions : []) {
    if (session.readExecution === undefined) session.readExecution = executionReceipt(session)
  }
  applyRuns(initial.runningSessions, initial.running)
  state.runLimit = Number(initial.maxConcurrentRuns) > 0 ? Number(initial.maxConcurrentRuns) : state.runLimit
  renderMessages(currentSession())
  renderModelInfo()
  applyTheme(state.settings.theme)
  setStatus('ready')
  applyRunState()
  if (currentRunning() && currentSession()) {
    /* 过程块在 renderMessages 里已经接上了（正在跑 → 直接用已有内容起「进行中」的块）。
       这里只在它还没接上时兜底，别再 beginThinking 一次 —— 那会多出一块空的。 */
    if (not(state.currentThinking)) resumeThinking(currentSession().processHtml || '')
    scheduleWaitingHint()
    setStatus('running')
  }
  fillSettingsForm()
  renderPermission()
  window.dsh.onEvent(handleEvent)
  if (window.knowledgeUI) window.knowledgeUI.refresh(true)
  if (window.workflowChat) window.workflowChat.syncRuns().catch(error => setStatus('流程会话同步失败：' + error.message))
  const readVisibleSession = () => markSessionRead(state.currentSessionId)
  window.addEventListener('focus', readVisibleSession)
  window.addEventListener('conversation:visible', readVisibleSession)
  document.addEventListener('visibilitychange', readVisibleSession)
  readVisibleSession()
  /* 关窗前把还没推上服务端的会话/偏好补一刀（fire-and-forget：桌面壳走 IPC 一般来得及；
     就算没赶上，localStorage 那份同 origin 还在，最多丢最后一次不到一秒的变更） */
  window.addEventListener('beforeunload', () => {
    flushUiStorePush()
    beaconUiStore()
  })
  /* 常驻对表（顺带刷新设置/工作区，并把积压队列冲出去）。
     以前这里只 sync 不冲队列 —— 错过一次 finished，队列就永远堵着。 */
  startRunPoll()

  byId('createWorkspace').addEventListener('click', (event) => {
    event.stopPropagation()
    openProjectModal()
  })
  /* 点标题或箭头都能折叠：head 整体接管点击（箭头按钮不再单独绑定，冒泡上来只翻一次） */
  byId('headProjects').addEventListener('click', () => toggleSectionCollapse('projects'))
  byId('headRecent').addEventListener('click', () => toggleSectionCollapse('recent'))
  byId('projectAddFolder').addEventListener('click', addProjectFolder)
  byId('projectCancel').addEventListener('click', closeProjectModal)
  byId('projectCreate').addEventListener('click', saveProjectFromModal)
  byId('dirBrowserUp').addEventListener('click', () => {
    const data = state.currentDirData
    if (data && data.parent) loadDirBrowser(data.parent)
  })
  byId('dirBrowserNew').addEventListener('click', async () => {
    const data = state.currentDirData
    if (not(data)) return
    const load = dirBrowserLoad
    const name = await promptText('\u65b0\u5efa\u6587\u4ef6\u5939\u540d\u79f0', '')
    if (not(name) || load !== dirBrowserLoad) return
    try {
      await window.dsh.mkdirServerDir(data.path, name)
      if (load === dirBrowserLoad) await loadDirBrowser(data.path)
    } catch (error) {
      if (load === dirBrowserLoad) await alertDialog(formatError(error && error.message ? error.message : String(error)))
    }
  })
  byId('dirBrowserSelect').addEventListener('click', async () => {
    const data = state.currentDirData
    const select = state.dirSelectCallback
    if (!data?.path || !select || !modalVisible('dirBrowserModal')) return
    closeDirBrowser()
    try { await select(data.path) } catch (error) { await alertDialog(formatError(error.message)) }
  })
  byId('dirBrowserCancel').addEventListener('click', closeDirBrowser)
  byId('sessionMenuRename').addEventListener('click', () => {
    const session = state.menuSession
    closeSessionMenu()
    if (session) renameSession(session)
  })
  byId('sessionMenuArchive').addEventListener('click', () => {
    archiveSession(state.menuSession)
  })
  byId('projectMenuRename').addEventListener('click', () => {
    const project = state.menuProject
    closeAllMenus()
    if (project) renameProject(project)
  })
  byId('projectMenuEdit').addEventListener('click', () => {
    const project = state.menuProject
    closeAllMenus()
    if (project) openProjectModal(project)
  })
  byId('projectMenuDelete').addEventListener('click', () => {
    const project = state.menuProject
    closeAllMenus()
    if (project) deleteProject(project)
  })
  byId('confirmCancel').addEventListener('click', () => resolveConfirm(false))
  byId('confirmOk').addEventListener('click', () => resolveConfirm(true))
  byId('approvalDeny').addEventListener('click', approvalDenyScope)
  byId('approvalOnce').addEventListener('click', () => resolveApproval(true, 'once'))
  byId('approvalSession').addEventListener('click', () => resolveApproval(true, 'session'))
  byId('approvalAlways').addEventListener('click', () => resolveApproval(true, 'always'))
  byId('clearApprovalAllow').addEventListener('click', clearApprovalAllow)
  document.addEventListener('click', () => closeAllMenus())
  byId('capabilityOk').addEventListener('click', hideCapabilityModal)
  bindMcpDetailModal()
  byId('capabilitySettings').addEventListener('click', () => {
    hideCapabilityModal()
    openCapabilities('plugins')
  })
  /* 消息里的链接：拦截默认跳转，交给默认浏览器（Electron 壳内跳转会弹安全策略） */
  document.addEventListener('click', (event) => {
    const node = event.target
    const anchor = node && typeof node.closest === 'function' ? node.closest('a[href]') : null
    if (not(anchor)) return
    const href = anchor.getAttribute('href') || ''
    if (not(openExternalLink(href))) return
    event.preventDefault()
  })
  /* 当前已经在一条没有任何聊天记录的空会话里（且没有运行中/排队消息）时，
     再点「新建会话」不另建新会话 —— 反复点击不再堆积一排「新会话」。 */
  const newSessionAction = () => {
    const current = currentSession()
    if (current && current.scope === 'recent' && !current.knowledgeBaseId && !(window.workflowChat && window.workflowChat.hasRuns(current)) && !current.workflowReference && Array.isArray(current.messages) && current.messages.length === 0 && !currentRunning() && !state.liveRun && (state.pendingMessages || []).length === 0) {
      selectSession(current.id)
      setStatus('已是空会话，未新建')
      return
    }
    const session = createSession('', '新会话', 'recent')
    selectSession(session.id)
    setStatus('新会话')
  }
  byId('newSession').addEventListener('click', newSessionAction)
  if(byId('newSessionAssociation'))byId('newSessionAssociation').addEventListener('click',()=>openSessionAssociation())
  if (window.desktopWindow && window.desktopWindow.onCommand) {
    const unsubscribe = window.desktopWindow.onCommand((id) => {
      if (id === 'new-session') newSessionAction()
      if (id === 'add-project') openProjectModal()
      if (id === 'settings') openSettings()
      if (id === 'sidebar') document.dispatchEvent(new Event('app:toggle-sidebar'))
      const panel = window.filePanel
      if (panel && id === 'panel') panel.toggle()
      if (panel && id === 'markdown') panel.toggleMarkdownPreview()
      if (panel && id === 'close-file') panel.closeActive().catch((error) => setStatus(error.message))
    })
    let previous = ''
    const publish = () => {
      const value = window.filePanel ? window.filePanel.menuState() : {}
      value.sidebar = !byId('app').classList.contains('sidebar-collapsed')
      const serialized = JSON.stringify(value)
      if (serialized !== previous && window.desktopWindow.menuState) {
        previous = serialized
        window.desktopWindow.menuState(value)
      }
    }
    const observer = new MutationObserver(publish)
    observer.observe(document.getElementById('app'), { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] })
    publish()
    window.addEventListener('beforeunload', () => { unsubscribe(); observer.disconnect() }, { once: true })
  }

  if (byId('railNewSession')) byId('railNewSession').addEventListener('click', () => byId('newSession').click())
  if (byId('railCreateWorkspace')) byId('railCreateWorkspace').addEventListener('click', () => byId('createWorkspace').click())
  setupComposerModelDropdown()
  if (!window.agentUI) byId('composerMore').addEventListener('click', openSettings)
  setupPermissionDropdowns()
  setupReplyLanguageDropdown()
  byId('addModel').addEventListener('click', () => addModel())
  byId('addOllamaModel')?.addEventListener('click', () => addModel('ollama'))
  byId('themeToggle').addEventListener('click', async () => {
    const nextTheme = state.settings.theme === 'light' ? 'dark' : 'light'
    state.settings = await window.dsh.saveSettings({ theme: nextTheme })
    applyTheme(nextTheme)
    setStatus('theme changed')
  })
  const followUp = byId('followUpStrategy')
  if (followUp) {
    followUp.value = localStorage.getItem('dsh-follow-up-strategy') === 'steer' ? 'steer' : 'queue'
    if (window.agentSelect) window.agentSelect.refresh(followUp)
    followUp.addEventListener('change', () => {
      localStorage.setItem('dsh-follow-up-strategy', followUpStrategy())
      applyRunState()
    })
  }
  /* 顶栏那两枚页面操作：刷新整页 / 转发（复制链接 + 用系统默认浏览器打开） */
  byId('pageRefresh').addEventListener('click', reloadPage)
  byId('pageShare').addEventListener('click', sharePageLink)
  /* 停止只停**当前这条会话**：别的并行会话不该被一起掀掉 */
  byId('send').addEventListener('click', async () => {
    const draft = composerMessage()
    if (draft.text || draft.images.length) return sendMessage()
    if (!currentRunning() || steeringRestarts.has(state.currentSessionId)) return
    const sessionId = state.currentSessionId
    try {
      await window.dsh.stop(sessionId)
    } catch (error) {
      addBubble('error', error && error.message ? error.message : String(error))
      return
    }
    await syncRunningState()
    if (state.currentSessionId === sessionId && !currentRunning()) setStatus('stopped by user')
    flushPendingMessage()
  })
  const approvalCard = byId('approvalModal')
  const composer = document.querySelector('.composer')
  if (approvalCard && composer && composer.parentNode) composer.parentNode.insertBefore(approvalCard, composer)
  if (byId('sessionMenuDelete')) byId('sessionMenuDelete').addEventListener('click', () => { const session = state.menuSession; closeAllMenus(); deleteSession(session) })
  if (byId('sessionMenuPin')) byId('sessionMenuPin').addEventListener('click', () => {
    const session = state.menuSession; if (session) { session.pinned = !session.pinned; saveSessionStore(); renderWorkspaceList() }; closeAllMenus()
  })
  setupTitleAlignment()
  setupCapabilityCenter()
  refreshAgentService(true)
  byId('openSettings').addEventListener('click', openSettings)
  byId('closeSettings').addEventListener('click', closeSettings)
  byId('chooseDefaultWorkspace').addEventListener('click', () => chooseDefaultWorkspace())
  byId('copyDefaultWorkspace')?.addEventListener('click', async () => {
    const copied = await copyToClipboard(state.settings?.recentWorkspacePath)
    setStatus(copied ? '聊天文件夹路径已复制' : '未能复制路径，可选中路径手动复制。')
  })
  byId('resetDefaultWorkspace').addEventListener('click', resetDefaultWorkspace)
  const settingsAutoSaveIds = ['maxIterations', 'maxConcurrentRuns', 'maxTokens', 'contextWindowTokens', 'keepRecentMessages', 'requestTimeoutSeconds', 'contextAutoCompress']
  for (const id of settingsAutoSaveIds) {
    const element = byId(id)
    if (not(element)) continue
    element.addEventListener('change', scheduleSettingsSave)
    if (element.type === 'text' || element.type === 'password' || element.type === 'number') element.addEventListener('input', scheduleSettingsSave)
  }
  const settingsTabs = document.querySelectorAll('[data-settings-tab]')
  for (const tab of settingsTabs) {
    tab.addEventListener('click', () => showSettingsTab(tab.getAttribute('data-settings-tab')))
  }
  byId('settingsModal').addEventListener('click', (event) => {
    if (event.target === byId('settingsModal')) closeSettings()
  })
  byId('input').addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      /* 空输入按上 = 翻历史；翻历史中上下都可；有草稿时先存草稿，翻回底部恢复 */
      const navigating = sentHistoryIndex !== -1
      if ((event.key === 'ArrowUp' && byId('input').textContent.trim() === '') || navigating) {
        if (not(event.shiftKey) && not(event.ctrlKey) && not(event.altKey) && not(event.metaKey)) {
          event.preventDefault()
          navigateSentHistory(event.key === 'ArrowUp' ? 'up' : 'down')
        }
      }
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      /* Enter 发送；Ctrl/⌘/Shift + Enter 另起一行，且不带上面继承下来的样式 */
      if (!event.shiftKey && (event.ctrlKey || event.metaKey) && currentRunning()) sendMessage({ reverse: true })
      else if (event.shiftKey || event.ctrlKey || event.metaKey) insertPlainLineBreak()
      else sendMessage()
    }
  })
  /* 输入框的 input / paste / MutationObserver 绑定已提前到 setupComposer()
     （init 开头、任何 await 之前）—— 这里不再重复挂，见 setupComposer 的注释。 */
}

window.addEventListener('DOMContentLoaded', () => {
  window.addEventListener('keydown', handleGlobalKeydown)
  /* Telemetry UI：纯展示层，只读现有会话与设置，不持有会话状态。
     挂载失败不影响聊天主流程（composer 没就绪就什么都不做）。 */
  try { if (window.clientPlugins && window.clientPlugins.setSessionProvider) window.clientPlugins.setSessionProvider(telemetrySessionSnapshot) } catch (error) { /* 展示层异常不外溢 */ }
  init().catch((error) => { if (window.agentUI) window.agentUI.connection(false, error.message); addBubble('error', formatError(error.message)) })
})

window.addEventListener('beforeunload', () => {
  flushProcessSaves()
  flushSessionStore()
  beaconUiStore()
  if (composerObserver) composerObserver.disconnect()
  composerObserver = null
  stopRunStatus()
  if (state.runPoll) clearInterval(state.runPoll)
  if (state.queueTimer) clearTimeout(state.queueTimer)
  if (state.waitingTimer) clearTimeout(state.waitingTimer)
  if (settingsSaveTimer) clearTimeout(settingsSaveTimer)
  if (uiStorePush.retryTimer) clearTimeout(uiStorePush.retryTimer)
  state.runPoll = null
  state.queueTimer = null
  state.waitingTimer = null
  settingsSaveTimer = null
  uiStorePush.retryTimer = null
})


let systemSkillList = []
let skillSavePending = false
function renderSkills(items) {
  if (Array.isArray(items)) systemSkillList = items
  const list = byId('skillLibraryList')
  if (!list) return
  const query = (byId('skillSearch').value || '').trim().toLowerCase()
  list.textContent = ''
  for (const item of systemSkillList.filter((item) => !item.packageId).filter((item) => (item.name + ' ' + item.id + ' ' + item.description).toLowerCase().includes(query))) {
    const row = document.createElement('div')
    row.className = 'capability-row'
    const icon = document.createElement('span')
    icon.className = 'capability-skill-icon'
    icon.setAttribute('aria-hidden', 'true')
    icon.innerHTML = window.renderIcon('customize')
    const info = document.createElement('div')
    const title = document.createElement('strong'); title.textContent = item.name
    const desc = document.createElement('p'); desc.textContent = item.description || item.id; desc.className = 'muted'; desc.title = desc.textContent
    info.append(title, desc)
    const scope = document.createElement('span'); scope.textContent = '全局'; scope.className = 'capability-scope'
    const toggle = document.createElement('button')
    const enabled = !(state.settings.disabledSkills || []).includes(item.id)
    toggle.className = 'plugin-switch' + (enabled ? ' on' : '')
    toggle.disabled = skillSavePending
    toggle.dataset.skillId = item.id
    toggle.setAttribute('role', 'switch'); toggle.setAttribute('aria-checked', String(enabled)); toggle.setAttribute('aria-label', item.name)
    const knob = document.createElement('span'); knob.className = 'plugin-switch-knob'; toggle.appendChild(knob)
    toggle.addEventListener('click', async () => {
      if (skillSavePending) return
      skillSavePending = true
      list.querySelectorAll('button').forEach((button) => { button.disabled = true })
      try {
        const disabled = new Set(state.settings.disabledSkills || [])
        if (enabled) disabled.add(item.id); else disabled.delete(item.id)
        state.settings = await window.dsh.saveSettings({ disabledSkills: Array.from(disabled) })
        byId('capabilityNotice').textContent = (enabled ? '已关闭：' : '已启用：') + item.name
      } catch (error) { byId('capabilityNotice').textContent = formatError(error.message) }
      finally {
        skillSavePending = false
        renderSkills()
        const target = Array.from(list.querySelectorAll('[data-skill-id]')).find((button) => button.dataset.skillId === item.id)
        if (target) target.focus()
      }
    })
    row.append(icon, info, scope, toggle); list.appendChild(row)
  }
  if (!list.children.length) { const empty = document.createElement('p'); empty.className = 'muted'; empty.textContent = '没有匹配的技能'; list.appendChild(empty) }
  byId('capTabSkills').textContent = '技能 ' + (systemSkillList.filter(item => !item.packageId).length + (window.extensionUI ? window.extensionUI.packageCount('skill') : 0))
  updateShortcutMeta()
}

/* ---------------- MCP 连接器（能力中心） ----------------
   MCP 服务配置是全局设置；保存后宿主会重连服务并重新注册工具。
   UI 只负责编辑/测试，不直接 spawn 进程或发 JSON-RPC。 */
let mcpServerState = { servers: [], connected: 0, tools: 0 }
let mcpEditingConfig = null
let mcpTransport = 'stdio'
let mcpSavePending = false
let mcpPriorFocus = null

function mcpConfigList() {
  const list = state.settings && Array.isArray(state.settings.mcpServers) ? state.settings.mcpServers : []
  return list.map((item) => Object.assign({}, item))
}

function renderMcp(data) {
  if (data && typeof data === 'object') mcpServerState = data
  const list = byId('mcpList')
  if (not(list)) return
  list.textContent = ''
  const tab = byId('capTabConnectors')
  if (tab) tab.textContent = '连接器 ' + (mcpServerState.servers?.length || 0)
  if (mcpServerState.error) {
    const error = document.createElement('p')
    error.className = 'mcp-error'
    error.textContent = formatError(mcpServerState.error)
    list.appendChild(error)
  }
  if (not(mcpServerState.servers) || mcpServerState.servers.length === 0) {
    const empty = document.createElement('p')
    empty.className = 'capability-empty'
    empty.textContent = '还没有 MCP 服务。添加本地 stdio 或内网 HTTP 服务后，工具会自动出现在模型工具列表里。'
    list.appendChild(empty)
    return
  }
  for (const server of mcpServerState.servers) {
    if (server.packageId) continue
    const card = document.createElement('div')
    card.className = 'mcp-server' + ((server.status === 'connected' || server.status === 'available') ? '' : ' mcp-server-off')
    const head = document.createElement('div')
    head.className = 'mcp-server-head'
    const dot = document.createElement('span')
    dot.className = 'mcp-dot ' + ((server.status === 'connected' || server.status === 'available') ? 'on' : server.status === 'error' ? 'error' : 'off')
    dot.setAttribute('aria-hidden', 'true')
    const info = document.createElement('div')
    info.className = 'mcp-server-info'
    const title = document.createElement('strong')
    title.textContent = server.name || server.id
    const meta = document.createElement('span')
    meta.className = 'mcp-server-meta'
    meta.textContent = (server.builtin ? '内置' : server.transport === 'http' ? 'HTTP' : 'stdio') + ' · ' + ((server.status === 'connected' || server.status === 'available') ? (server.builtin ? '离线可用' : '已连接') : server.status === 'partial' ? '部分服务已连接' : server.status === 'error' ? '连接失败' : server.status === 'disabled' ? '已停用' : '未连接') + ' · ' + server.tools.length + ' 个工具'
    info.append(title, meta)
    const spacer = document.createElement('span')
    spacer.className = 'mcp-spacer'
    const edit = document.createElement('button')
    edit.type = 'button'; edit.className = 'mcp-icon-button'; edit.textContent = '编辑'
    edit.addEventListener('click', () => openMcpEditor(server))
    const remove = document.createElement('button')
    remove.type = 'button'; remove.className = 'mcp-icon-button danger'; remove.textContent = '删除'
    remove.addEventListener('click', async () => {
      if (not(await confirmDialog('确定删除 MCP 服务「' + (server.name || server.id) + '」吗？'))) return
      const next = mcpConfigList().filter((item) => item.id !== server.id)
      await saveMcpConfigs(next, '已删除 MCP 服务：' + (server.name || server.id))
    })
    const toggle = document.createElement('button')
    const enabled = server.enabled !== false
    toggle.className = 'plugin-switch' + (enabled ? ' on' : '')
    toggle.setAttribute('role', 'switch')
    toggle.setAttribute('aria-checked', String(enabled))
    toggle.setAttribute('aria-label', '启用 MCP 服务 ' + (server.name || server.id))
    const knob = document.createElement('span'); knob.className = 'plugin-switch-knob'; toggle.appendChild(knob)
    toggle.addEventListener('click', async () => {
      toggle.disabled = true
      try {
        if (server.builtin) {
          const disabled = new Set(state.settings.disabledBuiltinMcp || [])
          if (enabled) disabled.add(server.id); else disabled.delete(server.id)
          state.settings = await window.dsh.saveSettings({ disabledBuiltinMcp: Array.from(disabled) })
          await refreshMcp()
          return
        }
        const next = mcpConfigList().map((item) => item.id === server.id ? Object.assign({}, item, { enabled: not(enabled) }) : item)
        await saveMcpConfigs(next, (enabled ? '已停用：' : '已启用：') + (server.name || server.id))
      } finally { toggle.disabled = false }
    })
    head.append(dot, info, spacer)
    if (!server.builtin && !server.managed) head.append(edit, remove)
    if (!server.managed) head.appendChild(toggle)
    card.appendChild(head)
    /* 整张卡片就是详情入口：点卡片任意空白处打开弹窗；卡内的编辑/删除/开关各管各的点击。 */
    card.tabIndex = 0
    card.setAttribute('role', 'button')
    card.setAttribute('aria-haspopup', 'dialog')
    card.setAttribute('aria-label', '查看连接器详情 ' + (server.name || server.id))
    card.addEventListener('click', (event) => {
      const target = event.target
      if (target && typeof target.closest === 'function' && target.closest('button, a, input, select, textarea')) return
      openMcpDetail(server, card)
    })
    card.addEventListener('keydown', (event) => {
      if (event.target !== card || (event.key !== 'Enter' && event.key !== ' ')) return
      event.preventDefault()
      openMcpDetail(server, card)
    })
    if (server.error) {
      const error = document.createElement('p'); error.className = 'mcp-error'; error.textContent = formatError(server.error); card.appendChild(error)
    }
    list.appendChild(card)
  }
}

/* 连接器详情弹窗：卡片只放概要，工具清单与配置放进弹窗。
   列表内联展开会把固定高度的卡片撑破（chips 溢出到卡片外），所以统一走弹窗。 */
const MCP_BUILTIN_TOOL_TITLES = { docx_read: '读取 Word', docx_create: '新建 Word', docx_edit: '编辑 Word', xlsx_read: '读取 Excel', xlsx_create: '新建 Excel', xlsx_edit: '编辑 Excel' }
let mcpDetailPriorFocus = null

function openMcpDetail(server, trigger) {
  const modal = byId('mcpDetailModal'), body = byId('mcpDetailBody')
  if (not(modal) || not(body) || not(server)) return
  const tools = Array.isArray(server.tools) ? server.tools : []
  byId('mcpDetailTitle').textContent = server.name || server.id || '连接器详情'
  body.textContent = ''
  const online = server.status === 'connected' || server.status === 'available'
  const statusText = online ? (server.builtin ? '离线可用' : '已连接') : server.status === 'partial' ? '部分服务已连接' : server.status === 'error' ? '连接失败' : server.status === 'disabled' ? '已停用' : '未连接'
  const rows = [
    ['类型', server.builtin ? '内置服务' : server.transport === 'http' ? 'HTTP 服务' : 'stdio 服务'],
    ['状态', statusText],
    ['工具', tools.length + ' 个'],
    ['标识', String(server.id || '')]
  ]
  const info = server.serverInfo ? [server.serverInfo.name, server.serverInfo.version].filter(Boolean).join(' ') : ''
  if (info) rows.push(['服务端', info])
  if (server.packageId) rows.push(['扩展包', [server.packageId, server.packageVersion].filter(Boolean).join(' · ')])
  if (server.permission) rows.push(['工具权限', server.permission === 'read' ? '只读' : server.permission])
  const config = server.config || {}
  if (!server.builtin) {
    if (server.managed) {
      for (const service of server.services || []) rows.push([service.name, service.url + ' · ' + (service.status === 'connected' ? '已连接' : '未连接')])
    } else if (server.transport === 'http') rows.push(['地址', String(config.url || '') || '未填写'])
    else rows.push(['命令', [config.command].concat(Array.isArray(config.args) ? config.args : []).filter(Boolean).join(' ') || '未填写'])
    const keys = Object.keys(config.env || {}).concat(Object.keys(config.headers || {}))
    if (keys.length) rows.push(['凭据', keys.length + ' 项（不在界面显示明文）'])
  }
  const meta = document.createElement('dl')
  meta.className = 'mcp-detail-meta'
  for (const [label, value] of rows) {
    const dt = document.createElement('dt'); dt.textContent = label
    const dd = document.createElement('dd'); dd.textContent = value
    meta.append(dt, dd)
  }
  body.appendChild(meta)
  if (server.error) {
    const error = document.createElement('p'); error.className = 'mcp-error'; error.textContent = formatError(server.error); body.appendChild(error)
  }
  const heading = document.createElement('p')
  heading.className = 'mcp-detail-section'
  heading.textContent = tools.length ? '可用工具 · ' + tools.length : '可用工具'
  body.appendChild(heading)
  if (not(tools.length)) {
    const empty = document.createElement('p'); empty.className = 'muted'
    empty.textContent = '当前没有暴露工具，先确认连接状态或重新连接后再看。'
    body.appendChild(empty)
  } else {
    const grid = document.createElement('div'); grid.className = 'mcp-detail-tools'
    for (const tool of tools) {
      const item = document.createElement('div'); item.className = 'mcp-detail-tool'
      const line = document.createElement('div'); line.className = 'mcp-detail-tool-head'
      const label = document.createElement('strong')
      label.textContent = (server.builtin && MCP_BUILTIN_TOOL_TITLES[tool.name] ? MCP_BUILTIN_TOOL_TITLES[tool.name] + ' · ' : '') + tool.name
      const code = document.createElement('code'); code.textContent = tool.exposedName || tool.name
      line.append(label, code); item.appendChild(line)
      const desc = document.createElement('p'); desc.textContent = tool.description || '未提供说明'
      item.appendChild(desc)
      if (tool.inputSchema) {
        const details = document.createElement('details')
        const summary = document.createElement('summary'); summary.textContent = '输入参数定义'
        const schema = document.createElement('pre'); schema.textContent = JSON.stringify(tool.inputSchema, null, 2)
        schema.style.whiteSpace = 'pre-wrap'; schema.style.overflowWrap = 'anywhere'
        details.append(summary, schema); item.appendChild(details)
      }
      grid.appendChild(item)
    }
    body.appendChild(grid)
  }
  mcpDetailPriorFocus = trigger || document.activeElement
  modal.classList.remove('hidden')
  body.scrollTop = 0
  const ok = byId('mcpDetailOk'); if (ok && typeof ok.focus === 'function') ok.focus()
}

function closeMcpDetail() {
  const modal = byId('mcpDetailModal')
  if (not(modal) || modal.classList.contains('hidden')) return
  modal.classList.add('hidden')
  const prior = mcpDetailPriorFocus
  mcpDetailPriorFocus = null
  if (prior && prior.isConnected && typeof prior.focus === 'function') prior.focus()
}

function bindMcpDetailModal() {
  const modal = byId('mcpDetailModal')
  if (not(modal)) return
  byId('mcpDetailOk').addEventListener('click', closeMcpDetail)
  byId('mcpDetailClose').addEventListener('click', closeMcpDetail)
  modal.addEventListener('mousedown', (event) => { if (event.target === modal) closeMcpDetail() })
}

// Repeatable rows keep argv values literal; no whitespace splitting or shell parsing.
const MCP_ROW_TYPES = { mcpArgs: false, mcpEnv: true, mcpEnvPass: false, mcpHeaders: true, mcpHeaderEnv: true }
function addMcpRow(id, values, focus) {
  const box = byId(id), row = document.createElement('div'); row.className = 'mcp-config-row'
  const pair = MCP_ROW_TYPES[id], labels = pair ? ['键', id === 'mcpHeaderEnv' ? '环境变量名' : '值'] : [id === 'mcpEnvPass' ? '环境变量名' : '参数']
  for (let index = 0; index < labels.length; index++) {
    const input = document.createElement('input'); input.value = (values && values[index]) || ''; input.placeholder = labels[index]
    input.setAttribute('aria-label', box.getAttribute('aria-label') + ' ' + labels[index]); input.maxLength = 8192
    row.appendChild(input)
  }
  const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'mcp-remove-row'; remove.textContent = '×'; remove.setAttribute('aria-label', '删除此行')
  remove.addEventListener('click', () => { const next = row.nextElementSibling || row.previousElementSibling; row.remove(); if (next) next.querySelector('input').focus(); else document.querySelector('[data-mcp-add="' + id + '"]').focus() })
  row.appendChild(remove); box.appendChild(row); if (focus) row.querySelector('input').focus()
}
function fillMcpRows(id, value) {
  byId(id).textContent = ''
  const rows = MCP_ROW_TYPES[id] ? Object.entries(value || {}) : (value || []).map(v => [v])
  for (const values of rows.length ? rows : [[]]) addMcpRow(id, values)
}
function readMcpRows(id) {
  const rows = Array.from(byId(id).children).map(row => Array.from(row.querySelectorAll('input')).map(input => input.value))
  if (!MCP_ROW_TYPES[id]) return rows.map(row => row[0]).filter(value => value !== '')
  const out = {}, seen = new Set()
  for (const [rawKey, value] of rows) {
    const key = rawKey.trim(); if (!key && !value) continue
    if (!key) throw new Error('请填写' + byId(id).getAttribute('aria-label') + '的键')
    const comparable = id === 'mcpHeaders' || id === 'mcpHeaderEnv' ? key.toLowerCase() : key
    if (seen.has(comparable) || ['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('配置键重复或无效：' + key)
    seen.add(comparable); out[key] = value
  }
  return out
}

function setMcpTransport(value) {
  mcpTransport = value === 'http' ? 'http' : 'stdio'
  for (const button of document.querySelectorAll('[data-mcp-transport]')) {
    const active = button.getAttribute('data-mcp-transport') === mcpTransport
    button.setAttribute('aria-checked', String(active))
    button.classList.toggle('is-on', active)
    button.tabIndex = active ? 0 : -1
  }
  byId('mcpStdioFields').classList.toggle('hidden', mcpTransport !== 'stdio')
  byId('mcpHttpFields').classList.toggle('hidden', mcpTransport !== 'http')
  for (const [id, active] of [['mcpStdioFields', mcpTransport === 'stdio'], ['mcpHttpFields', mcpTransport === 'http']]) {
    byId(id).hidden = !active
    for (const input of byId(id).querySelectorAll('input,textarea')) input.disabled = !active
  }
}

function openMcpEditor(server) {
  mcpPriorFocus = document.activeElement
  mcpEditingConfig = server && server.config ? Object.assign({}, server.config) : null
  const config = mcpEditingConfig || { transport: 'stdio', permission: 'write', enabled: true }
  byId('mcpId').value = config.id || ''
  byId('mcpName').value = config.name || ''
  byId('mcpCommand').value = config.command || ''
  fillMcpRows('mcpArgs', config.args)
  fillMcpRows('mcpEnv', config.env)
  fillMcpRows('mcpEnvPass', config.envPass)
  byId('mcpCwd').value = config.cwd || ''
  byId('mcpUrl').value = config.url || ''
  fillMcpRows('mcpHeaders', config.headers)
  fillMcpRows('mcpHeaderEnv', config.headerEnv)
  byId('mcpBearerEnv').value = config.bearerTokenEnv || ''
  for (const details of byId('mcpForm').querySelectorAll('.mcp-optional')) details.open = false
  byId('mcpPermission').value = config.permission || 'write'
  if (window.agentSelect) window.agentSelect.refresh(byId('mcpPermission'))
  byId('mcpEnabled').checked = config.enabled !== false
  byId('mcpTestResult').textContent = ''
  byId('mcpEditorTitle').textContent = server ? '编辑 MCP 服务' : '添加 MCP 服务'
  setMcpTransport(config.transport || 'stdio')
  byId('mcpDialog').classList.remove('hidden')
  byId('app').inert = true
  byId('mcpName').focus()
}

function closeMcpEditor() {
  if (mcpSavePending) return
  if (window.agentSelect) window.agentSelect.close(false)
  byId('app').inert = false
  byId('mcpDialog').classList.add('hidden')
  mcpEditingConfig = null
  if (mcpPriorFocus && mcpPriorFocus.isConnected) mcpPriorFocus.focus()
}

function readMcpForm() {
  const base = mcpEditingConfig || {}
  const config = Object.assign({}, base, {
    id: byId('mcpId').value || base.id || '',
    name: byId('mcpName').value.trim(),
    transport: mcpTransport,
    permission: byId('mcpPermission').value,
    enabled: byId('mcpEnabled').checked
  })
  if (config.name === '') throw new Error('请填写 MCP 服务名称')
  if (mcpTransport === 'stdio') {
    config.command = byId('mcpCommand').value.trim()
    config.args = readMcpRows('mcpArgs')
    config.env = readMcpRows('mcpEnv')
    config.envPass = readMcpRows('mcpEnvPass').map(name => name.trim())
    config.cwd = byId('mcpCwd').value.trim()
    if (config.command === '') throw new Error('请填写 MCP 启动命令')
  } else {
    config.url = byId('mcpUrl').value.trim()
    if (config.url === '') throw new Error('请填写 MCP endpoint')
    config.headers = readMcpRows('mcpHeaders')
    config.headerEnv = readMcpRows('mcpHeaderEnv')
    config.bearerTokenEnv = byId('mcpBearerEnv').value.trim()
  }
  return config
}

let mcpRefreshPending = false
async function refreshMcp() {
  if (mcpRefreshPending || not(window.dsh) || typeof window.dsh.mcpRequest !== 'function') return
  mcpRefreshPending = true
  try {
    const data = await window.dsh.mcpRequest('list')
    renderMcp(data)
    if (window.extensionUI) await window.extensionUI.refresh()
  } catch (error) {
    byId('mcpNotice').textContent = formatError(error && error.message ? error.message : String(error))
  } finally { mcpRefreshPending = false }
}

async function saveMcpConfigs(list, message) {
  mcpSavePending = true
  byId('mcpNotice').textContent = '正在保存并重新连接…'
  try {
    state.settings = await window.dsh.saveSettings({ mcpServers: list })
    await refreshMcp()
    byId('mcpNotice').textContent = message || 'MCP 配置已保存'
  } finally { mcpSavePending = false }
}

async function testMcpForm() {
  if (mcpSavePending) return
  const output = byId('mcpTestResult')
  let config
  try { config = readMcpForm() } catch (error) { output.textContent = formatError(error.message); return }
  output.textContent = '正在连接并读取工具列表…'
  try {
    const result = await window.dsh.mcpRequest('test', config)
    const tools = Array.isArray(result.tools) ? result.tools : []
    output.textContent = '连接成功，发现 ' + tools.length + ' 个工具' + (tools.length ? '：' + tools.slice(0, 6).map((tool) => tool.name).join(' / ') : '')
  } catch (error) {
    output.textContent = formatError(error && error.message ? error.message : String(error))
  }
}

function setupMcp() {
  if (not(byId('mcpAdd'))) return
  const statusTimer = setInterval(() => {
    if (!document.hidden && !byId('capabilityCenter').classList.contains('hidden') && !byId('capConnectors').classList.contains('hidden')) refreshMcp()
  }, 5000)
  window.addEventListener('beforeunload', () => clearInterval(statusTimer), { once: true })
  document.body.appendChild(byId('mcpDialog'))
  for (const button of document.querySelectorAll('[data-mcp-add]')) button.addEventListener('click', () => addMcpRow(button.dataset.mcpAdd, [], true))
  byId('mcpAdd').addEventListener('click', () => openMcpEditor(null))
  byId('mcpCloseEditor').addEventListener('click', closeMcpEditor)
  byId('mcpCancel').addEventListener('click', closeMcpEditor)
  byId('mcpTest').addEventListener('click', () => testMcpForm())
  for (const button of document.querySelectorAll('[data-mcp-transport]')) {
    button.addEventListener('click', () => setMcpTransport(button.getAttribute('data-mcp-transport')))
    button.addEventListener('keydown', event => {
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
        event.preventDefault()
        setMcpTransport(event.key === 'Home' ? 'stdio' : event.key === 'End' ? 'http' : mcpTransport === 'stdio' ? 'http' : 'stdio')
        document.querySelector('[data-mcp-transport="' + mcpTransport + '"]').focus()
      }
    })
  }
  byId('mcpForm').addEventListener('submit', async (event) => {
    event.preventDefault()
    if (mcpSavePending) return
    let config
    try { config = readMcpForm() } catch (error) { byId('mcpTestResult').textContent = formatError(error.message); return }
    const list = mcpConfigList()
    const existing = list.findIndex((item) => item.id === config.id)
    if (config.id && existing >= 0) list[existing] = config
    else list.push(config)
    try {
      await saveMcpConfigs(list, '已保存 MCP 服务：' + config.name)
      closeMcpEditor()
    } catch (error) { byId('mcpTestResult').textContent = formatError(error && error.message ? error.message : String(error)) }
  })
  byId('mcpDialog').addEventListener('click', event => { if (event.target === byId('mcpDialog')) closeMcpEditor() })
  byId('mcpDialog').addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMcpEditor() }
    if (event.key === 'Tab') {
      const controls = Array.from(byId('mcpDialog').querySelectorAll('button,input,select,textarea,summary')).filter(n => !n.disabled && n.tabIndex >= 0 && n.offsetParent !== null)
      const first = controls[0], last = controls[controls.length - 1]
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
    }
  })
  refreshMcp()
}

function openCapabilities(section) {
  if(window.workflowUI)window.workflowUI.hide()
  const center = byId('capabilityCenter')
  center.classList.remove('hidden')
  byId('contentFrame').classList.add('hidden')
  byId('app').classList.add('capabilities-open')
  byId('openCustomize').setAttribute('aria-current', 'page')
  if (section) {
    for (const tab of center.querySelectorAll('[data-cap-tab]')) {
      const active = tab.dataset.capTab === section
      tab.setAttribute('aria-selected', String(active)); tab.tabIndex = active ? 0 : -1
      byId(tab.getAttribute('aria-controls')).classList.toggle('hidden', !active)
    }
  }
  const selected = center.querySelector('[role="tab"][aria-selected="true"]')
  if (selected) selected.focus()
}
// Restore task tool rows from durable conversation facts when no browser observed the run.
// No per-step timestamps exist in these messages: never manufacture elapsed times.
function scheduledProcessEntries(messages) {
  const entries = []
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls) || !message.tool_calls.length) continue
    const content = document.createElement('div')
    content.className = 'thinking-content'
    for (const call of message.tool_calls) {
      let args = {}; try { args = JSON.parse(call.function.arguments || '{}') } catch (_) {}
      appendProcessTool(content, call.function.name, args)
      const step = activeTimelineStep(content)
      if (step) { step._startAt = 0; step.removeAttribute('data-started-at') }
      const result = messages.slice(index + 1).find(item => item.role === 'tool' && item.tool_call_id === call.id)
      if (result) appendProcessToolResult(content, call.function.name, result.content)
      else if (step) closeTimelineStep(step, 'interrupted')
    }
    const nextReply = messages.slice(index + 1).find(item => item.role === 'assistant' && typeof item.content === 'string' && item.content)
    entries.push({ html: content.innerHTML, beforeText: nextReply ? nextReply.content : '', afterMessage: index + 1 })
  }
  return entries
}

function setupCapabilityCenter() {
  if (window.scheduledTasks) window.scheduledTasks.init({ settings: () => state.settings || {}, confirm: confirmDialog, sync: (data) => {
    let changed = false
    for (const run of data.runs.slice(0,20)) {
      if (!run.sessionId) continue
      let session = findSessionById(run.sessionId)
      if (!session) { session = createSession('', run.task.name, 'recent'); session.id = run.sessionId; session.workspacePath = run.task.workspaceRoot; session.taskRunId = run.id; changed = true }
      const status = run.status === 'needs_attention' ? 'blocked' : run.status === 'pending' ? 'idle' : run.status
      if (!session.lastExecution || session.lastExecution.status !== status) { session.lastExecution = {status,startedAt:new Date(run.startedAt||run.createdAt).toISOString()}; changed = true }
    }
    if (changed) { saveSessionStore(); renderWorkspaceList() }
  }, open: async (data) => {
    let session = findSessionById(data.run.sessionId)
    if (!session) { session = createSession('', data.run.task.name, 'recent'); session.id = data.run.sessionId; session.workspacePath = data.run.task.workspaceRoot }
    session.lastExecution = data.session.execution
    if (!session.processTimeline || !session.processTimeline.length) {
      session.processTimeline = scheduledProcessEntries(data.session.messages || [])
      session.legacyMessageCount = 0
      session.legacyProcessHtml = ''
      session.processHtml = session.processTimeline.map(entry => entry.html).join(THINKING_TURN_SEP)
    }
    updateSessionMessages(session.id, data.session.messages || [], data.session.memory)
    byId('capabilityCenter').classList.add('hidden'); byId('contentFrame').classList.remove('hidden'); byId('app').classList.remove('capabilities-open'); byId('openCustomize').removeAttribute('aria-current')
    await selectSession(session.id)
  } })
  const center = byId('capabilityCenter')
  const open = (visible) => {
    if (window.knowledgeUI) window.knowledgeUI.hide()
    if (visible && window.workflowUI) window.workflowUI.hide()
    center.classList.toggle('hidden', !visible)
    byId('contentFrame').classList.toggle('hidden', visible)
    byId('app').classList.toggle('capabilities-open', visible)
    if (visible) openCapabilities(); else {
      byId('openCustomize').removeAttribute('aria-current')
      byId('openCustomize').focus()
    }
  }
  byId('openCustomize').addEventListener('click', () => open(true))
  byId('closeCapabilities').addEventListener('click', () => open(false))
  byId('skillSearch').addEventListener('input', () => renderSkills())
  setupMcp()
  const liveTabs = () => Array.from(center.querySelectorAll('[data-cap-tab]'))
  center.querySelector('.capability-tabs').addEventListener('click', event => {
    const tab = event.target.closest('[data-cap-tab]')
    if (!tab) return
    for (const other of liveTabs()) {
      const active = other === tab
      other.setAttribute('aria-selected', String(active)); other.tabIndex = active ? 0 : -1
      byId(other.getAttribute('aria-controls')).classList.toggle('hidden', !active)
    }
    if (tab.dataset.capTab === 'connectors') refreshMcp()
  })
  center.querySelector('.capability-tabs').addEventListener('keydown', event => {
    const tab = event.target.closest('[data-cap-tab]')
    if (!tab || event.isComposing || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const tabs = liveTabs(), index = tabs.indexOf(tab)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
    tabs[next].click(); tabs[next].focus()
  })
  center.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.preventDefault(); open(false) } })
}
