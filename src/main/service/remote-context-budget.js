'use strict'

const { request, isPrivateHost } = require('../agent/network-proxy')
const { estimateMessagesTokens, estimateTextTokens } = require('../agent/context-compressor')

const windows = new Map()
const DEFAULT_WINDOW = 8192
const INPUT_LIMIT = 12000

function positive(value) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

function readMetadata(endpoint, apiKey) {
  return new Promise(resolve => {
    let connection
    const finish = value => { clearTimeout(timeout); resolve(value) }
    const timeout = setTimeout(() => { connection?.destroy(); finish() }, 750)
    try {
      const headers = { accept: 'application/json' }
      if (apiKey) headers.authorization = 'Bearer ' + apiKey
      connection = request(endpoint, {
        protocol: endpoint.protocol, hostname: endpoint.hostname, port: endpoint.port,
        path: endpoint.pathname, method: 'GET', timeout: 750, headers
      }, response => {
        if (response.statusCode !== 200) { response.resume(); finish(); return }
        let body = ''
        response.setEncoding('utf8')
        response.on('data', chunk => {
          body += chunk
          if (body.length > 65536) { connection.destroy(); finish() }
        })
        response.on('error', () => finish())
        response.on('end', () => {
          try { finish(JSON.parse(body)) } catch (_) { finish() }
        })
      })
      connection.on('error', () => finish())
      connection.end()
    } catch (_) { finish() }
  })
}

async function discoverWindow(endpoint, settings) {
  const data = await readMetadata(endpoint, settings.apiKey)
  if (data && (!data.model || data.model === settings.model)) {
    const window = positive(data.slot_ctx) || positive(data.default_generation_settings?.n_ctx) || positive(data.context)
    if (window) return window
  }
  if (!isPrivateHost(endpoint.hostname)) return undefined
  const [ollama, llama] = await Promise.all([
    readMetadata(new URL('/api/ps', endpoint), settings.apiKey),
    readMetadata(new URL('/props', endpoint), settings.apiKey)
  ])
  const active = Array.isArray(ollama?.models) && ollama.models.find(item => item.name === settings.model || item.model === settings.model)
  return positive(active?.context_length) || positive(llama?.default_generation_settings?.n_ctx)
}

function readWindow(settings) {
  let endpoint
  try { endpoint = new URL('/health', settings.baseURL) } catch (_) { return Promise.resolve() }
  const key = JSON.stringify([endpoint.href, settings.model])
  const cached = windows.get(key)
  if (cached && cached.expires > Date.now()) return cached.promise
  const promise = discoverWindow(endpoint, settings)
  if (windows.size >= 32) windows.delete(windows.keys().next().value)
  windows.set(key, { promise, expires: Date.now() + 60000 })
  return promise
}

async function windowFor(settings) {
  const configured = positive(settings.contextWindowTokens)
  const live = await readWindow(settings)
  // A missing health endpoint is not a report of a small context window.
  // The soft input limit still bounds ordinary requests.
  return live ? Math.min(configured || Infinity, live) : (configured || DEFAULT_WINDOW)
}

function hostSummary(context) {
  if (!context || typeof context !== 'object') return {}
  const summary = {}
  for (const name of ['projectId', 'sceneId', 'conversationOriginalProjectId', 'projectNotice']) {
    if (typeof context[name] === 'string') summary[name] = context[name].slice(0, 256)
  }
  if (context.page && typeof context.page === 'object') {
    summary.page = { kind: String(context.page.kind || '').slice(0, 64), ready: context.page.ready === true }
  }
  if (context.target && typeof context.target === 'object') {
    summary.target = {}
    for (const name of ['sessionId', 'hostInstanceId', 'projectId', 'sceneId', 'sceneEpoch', 'contextGeneration']) {
      const value = context.target[name]
      if (value === null || Number.isSafeInteger(value)) summary.target[name] = value
      else if (typeof value === 'string') summary.target[name] = value.slice(0, 128)
    }
  }
  if (Array.isArray(context.capabilities)) summary.capabilityCount = context.capabilities.length
  return summary
}

function fitRequest(messages, tools, settings, window, tighten = false, historyEnd = messages.length) {
  const maxTokens = Math.min(positive(settings.maxTokens) || 2048, 2048, Math.floor(window / 4))
  const hardLimit = window - maxTokens - 128
  const softLimit = Math.min(hardLimit, tighten ? 3500 : INPUT_LIMIT)
  const toolTokens = estimateTextTokens(JSON.stringify(tools))
  const estimate = items => Math.ceil((estimateMessagesTokens(items) + toolTokens) * 1.2)
  const modelSettings = { ...settings, maxTokens }
  if (estimate(messages) <= softLimit) return { messages, settings: modelSettings }
  const firstUser = messages.findIndex(item => item.role === 'user')
  const pinnedSystem = messages.slice(0, firstUser).filter(item => item.role === 'system')
  const userStarts = []
  for (let i = Math.max(0, firstUser); i < historyEnd; i++) {
    if (messages[i].role === 'user') userStarts.push(i)
  }
  const last = userStarts.pop()
  const keep = last === undefined ? [...messages] : pinnedSystem.concat(messages.slice(last))
  if (estimate(keep) > softLimit) {
    for (let index = 0; index < keep.length; index++) {
      const item = keep[index]
      if (item.role === 'tool' && typeof item.content === 'string' && item.content.length > 768) {
        keep[index] = { ...item, content: item.content.slice(0, 768) + '\n[工具结果已压缩，请按需分页读取]' }
      }
    }
  }
  if (estimate(keep) > hardLimit || maxTokens <= 0) {
    throw Error('MODEL_CONTEXT_BUDGET: 当前模型窗口无法容纳本次输入与工具定义，请缩短输入或使用更大窗口。')
  }
  let start = last
  let tokens = estimateMessagesTokens(keep) + toolTokens
  for (let index = userStarts.length - 1; index >= 0; index--) {
    const block = estimateMessagesTokens(messages.slice(userStarts[index], start)) - 3
    if (Math.ceil((tokens + block) * 1.2) > softLimit) break
    tokens += block
    start = userStarts[index]
  }
  return {
    messages: start === last ? keep : pinnedSystem.concat(messages.slice(start, last), keep.slice(pinnedSystem.length)),
    settings: modelSettings
  }
}

module.exports = { windowFor, hostSummary, fitRequest }
