'use strict'

const generativeUI = require('../contracts/generative-ui')

const not = (value) => value ? false : true
const CJK_RE = /[\u2E80-\u9FFF\u3000-\u303F\uFF00-\uFFEF\uAC00-\uD7AF]/
const IMAGE_TOKENS = 1000
const DEFAULT_SUMMARY_CHARS = 12000
const DEFAULT_PER_MESSAGE_CHARS = 2400

function estimateTextTokens(text) {
  const value = String(text == null ? '' : text)
  if (value.length === 0) return 0
  let cjk = 0
  let ascii = 0
  let other = 0
  for (const ch of value) {
    if (CJK_RE.test(ch)) cjk += 1
    else if (ch.charCodeAt(0) < 128) ascii += 1
    else other += 1
  }
  return Math.ceil(cjk + ascii / 4 + other / 2)
}

function estimateContentTokens(content) {
  if (content == null) return 0
  if (typeof content === 'string') return estimateTextTokens(content)
  if (Array.isArray(content)) {
    let total = 0
    for (const part of content) {
      if (not(part) || typeof part !== 'object') {
        total += estimateTextTokens(String(part))
        continue
      }
      if (part.type === 'text' || part.type === 'input_text') total += estimateTextTokens(part.text)
      else if (part.type === 'image' || part.type === 'image_url' || part.type === 'input_image') total += IMAGE_TOKENS
      else if (part.type === 'ui') total += estimateTextTokens(generativeUI.summary(part.surface))
      else total += estimateTextTokens(JSON.stringify(part))
    }
    return total
  }
  return estimateTextTokens(JSON.stringify(content))
}

function estimateMessageTokens(message) {
  if (not(message) || typeof message !== 'object') return 0
  let total = 4 + estimateContentTokens(message.content)
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      const fn = call && call.function ? call.function : {}
      total += 8 + estimateTextTokens(fn.name) + estimateTextTokens(fn.arguments)
    }
  }
  return total
}

function estimateMessagesTokens(messages) {
  let total = 3
  for (const message of (Array.isArray(messages) ? messages : [])) total += estimateMessageTokens(message)
  return total
}

function resolveBudget(settings) {
  const data = settings || {}
  return {
    contextWindow: Math.max(0, Number(data.contextWindowTokens) || 0),
    maxTokens: Math.max(0, Number(data.maxTokens) || 0),
    threshold: Math.min(0.98, Math.max(0.3, Number(data.contextCompressThreshold) || 0.8)),
    keepRecentMessages: Math.max(2, Math.min(500, Number(data.keepRecentMessages) || 50)),
    summaryMaxTokens: Math.max(128, Math.min(8192, Number(data.summaryMaxTokens) || 1024))
  }
}

function clip(text, max) {
  const value = String(text == null ? '' : text)
  const limit = Math.max(0, Number(max) || 0)
  if (limit === 0 || value.length <= limit) return value
  return value.slice(0, limit) + String.fromCharCode(10) + String.fromCharCode(0x5df2,0x622a,0x65ad)
}

function contentToText(content, imagePlaceholder) {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts = []
    for (const part of content) {
      if (not(part)) continue
      if (part.type === 'text' || part.type === 'input_text') parts.push(part.text || '')
      else if (part.type === 'image' || part.type === 'image_url' || part.type === 'input_image') parts.push(imagePlaceholder || '[' + String.fromCharCode(0x56fe,0x7247) + ']')
      else if (part.type === 'ui') parts.push(generativeUI.summary(part.surface))
      else parts.push(JSON.stringify(part))
    }
    return parts.join('\n')
  }
  return JSON.stringify(content)
}

function groupMessages(messages) {
  const groups = []
  for (let index = 1; index < messages.length; index += 1) {
    const message = messages[index]
    if (message && message.role === 'tool' && groups.length > 0) {
      groups[groups.length - 1].end = index + 1
      continue
    }
    groups.push({ start: index, end: index + 1 })
  }
  return groups
}

function findCompactionBoundary(messages, options) {
  const list = Array.isArray(messages) ? messages : []
  const groups = groupMessages(list)
  if (groups.length === 0) return list.length
  const wanted = Math.max(1, Math.min(groups.length, Number(options && options.keepRecentMessages) || 1))
  let keep = wanted
  const budget = Math.max(0, Number(options && options.keepTokens) || 0)
  if (budget > 0) {
    while (keep > 1 && estimateMessagesTokens(list.slice(groups[groups.length - keep].start)) > budget) {
      keep -= 1
    }
  }
  return groups[groups.length - keep].start
}

function serializeMessages(messages, options) {
  const maxChars = Math.max(1000, Number(options && options.maxChars) || DEFAULT_SUMMARY_CHARS)
  const perMessage = Math.max(200, Number(options && options.perMessageChars) || DEFAULT_PER_MESSAGE_CHARS)
  const blocks = []
  for (const message of (Array.isArray(messages) ? messages : [])) {
    if (not(message)) continue
    const role = message.role || 'unknown'
    const pieces = [contentToText(message.content, '[\u56fe\u7247]')]
    if (role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        const fn = call && call.function ? call.function : {}
        pieces.push('\u8c03\u7528\u5de5\u5177 ' + (fn.name || '?') + ' \u53c2\u6570 ' + clip(fn.arguments || '{}', 600))
      }
    }
    let text = pieces.join(String.fromCharCode(10))
    if (role === 'tool') text = '\u5de5\u5177\u7ed3\u679c ' + text
    blocks.push('[' + role + '] ' + clip(text, perMessage))
  }
  const joined = blocks.join(String.fromCharCode(10))
  if (joined.length <= maxChars) return joined
  return joined.slice(0, maxChars) + String.fromCharCode(10) + '[history truncated]'
}

function batchMessages(messages, maxChars) {
  const limit = Math.max(1000, Number(maxChars) || DEFAULT_SUMMARY_CHARS)
  const batches = []
  let current = []
  let size = 0
  for (const message of (Array.isArray(messages) ? messages : [])) {
    const cost = JSON.stringify(message).length
    if (current.length > 0 && size + cost > limit) {
      batches.push(current)
      current = []
      size = 0
    }
    current.push(message)
    size += cost
  }
  if (current.length > 0) batches.push(current)
  return batches
}

function safeParse(text) {
  try {
    return JSON.parse(text)
  } catch (error) {
    return null
  }
}

function buildLocalMemory(previousText, messages) {
  const parts = []
  if (previousText) parts.push('Previous memory:\n' + clip(previousText, 2000))
  const userLines = []
  const assistantLines = []
  const tools = new Set()
  const refs = new Set()
  for (const message of (Array.isArray(messages) ? messages : [])) {
    if (not(message)) continue
    if (message.role === 'user') {
      const text = contentToText(message.content, '[\u56fe\u7247]').trim()
      if (text) userLines.push(clip(text, 200))
    }
    if (message.role === 'assistant' && typeof message.content === 'string' && message.content.trim()) {
      assistantLines.push(clip(message.content.trim(), 300))
    }
    if (Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        const fn = call && call.function ? call.function : {}
        if (fn.name) tools.add(fn.name)
        const parsed = safeParse(fn.arguments)
        if (parsed && typeof parsed === 'object') {
          for (const key of ['path', 'file', 'target', 'pattern', 'command']) {
            if (typeof parsed[key] === 'string') refs.add(key + '=' + clip(parsed[key], 120))
          }
        }
      }
    }
  }
  parts.push('User requests:\n' + userLines.slice(-10).join(String.fromCharCode(10)))
  parts.push('Recent conclusions:\n' + assistantLines.slice(-5).join(String.fromCharCode(10)))
  if (tools.size > 0) parts.push('Tools used: ' + Array.from(tools).join(', '))
  if (refs.size > 0) parts.push('Files and commands:\n' + Array.from(refs).slice(-20).join(String.fromCharCode(10)))
  parts.push('[local rule-based compression, may be incomplete]')
  return parts.join(String.fromCharCode(10) + String.fromCharCode(10))
}

function buildContextView(systemContent, messages, memory) {
  const list = Array.isArray(messages) ? messages : []
  const rawThrough = memory && Number.isFinite(Number(memory.through)) ? Number(memory.through) : 1
  const through = Math.max(1, Math.min(list.length, rawThrough))
  const marker = String.fromCharCode(10) + String.fromCharCode(10) + '[Compressed conversation memory]' + String.fromCharCode(10)
  const memoryBlock = memory && memory.text ? marker + memory.text : ''
  const view = [{ role: 'system', content: String(systemContent || '') + memoryBlock }]
  for (const message of list.slice(through)) view.push(message)
  return view
}

async function resolveMessage(message, options) {
  const limit = Math.max(2000, Number(options && options.limit) || 60000)
  const next = Object.assign({}, message)
  if (message.content === null || message.content === undefined) next.content = ''
  if (Array.isArray(message.content)) {
    const parts = []
    for (const part of message.content) {
      if (not(part) || typeof part !== 'object') {
        parts.push(part)
        continue
      }
      if (part.type === 'ui') {
        parts.push({ type: 'text', text: generativeUI.summary(part.surface) })
        continue
      }
      if (part.type === 'image' || part.type === 'input_image') {
        let url = ''
        // 面板历史里的图片只有内联 dataUrl（没有 assetId），直接复用，保证多轮对话仍能看到历史图片。
        if (typeof part.dataUrl === 'string' && part.dataUrl.indexOf('data:image/') === 0) url = part.dataUrl
        else {
          try {
            if (typeof options.resolveImage === 'function') url = await options.resolveImage(part)
          } catch (error) {
            url = ''
          }
        }
        if (url) parts.push({ type: 'image_url', image_url: { url } })
        else parts.push({ type: 'text', text: '[image omitted]' })
        continue
      }
      if ((part.type === 'text' || part.type === 'input_text') && typeof part.text === 'string' && part.text.length > limit) {
        parts.push(Object.assign({}, part, { text: clip(part.text, limit) }))
        continue
      }
      parts.push(part)
    }
    // Some compatible providers only accept a string for assistant content.
    // UI blocks are internal facts and must never appear in a provider payload.
    const hadUi = message.content.some(part => part && part.type === 'ui')
    next.content = message.role === 'assistant' && hadUi && parts.every(part => part && part.type === 'text')
      ? parts.map(part => part.text || '').join('\n') : parts
    return next
  }
  if (typeof message.content === 'string' && message.content.length > limit) {
    next.content = clip(message.content, limit)
  }
  return next
}

async function buildPayloadMessages(options) {
  const view = buildContextView(options && options.systemContent, options && options.messages, options && options.memory)
  const limit = Math.max(2000, Number(options && options.toolResultChars) || 60000)
  const resolveImage = options && options.resolveImage
  const result = []
  for (const message of view) result.push(await resolveMessage(message, { resolveImage, limit }))
  return result
}

function isContextLengthError(error) {
  const text = String((error && error.message) || error || '')
  return /(maximum context length|context length|context_length|too many tokens|reduce the length|maximum context|context window|context overflow)/i.test(text)
}

function isPromptRejection(error) {
  const text = String((error && error.message) || error || '')
  return /LLM_HTTP_400/.test(text) && /engine rejected this request/i.test(text) && /prompt fits the context/i.test(text)
}

function contextFailureMessage(error) {
  return isContextLengthError(error) || isPromptRejection(error)
    ? '当前进度已保留，模型服务暂时无法继续处理，本次任务尚未完成。'
    : ''
}

function summarizeToolReceipt(content) {
  const value = safeParse(typeof content === 'string' && content.startsWith('[执行清单摘要，历史消息 ')
    ? content.slice(content.indexOf('\n') + 1) : content)
  if (!value || typeof value !== 'object') return ''
  function fields(record) {
    const result = {}
    for (const key of ['operationId', 'capabilityId', 'status', 'planId', 'id', 'revision', 'updatedAt',
      'animationRevision', 'projectId', 'sceneId', 'entityId', 'resourceId', 'trackId', 'clipId', 'name', 'title', 'kind',
      'total', 'equipmentCount', 'hasMore', 'nextCursor', 'nextOffset', 'saved', 'persisted', 'navigated',
      'navigationContextReady', 'operationCount', 'trackCount', 'clipCount', 'issue']) {
      if (typeof record?.[key] === 'string' || Number.isSafeInteger(record?.[key])) result[key] = record[key]
      else if (typeof record?.[key] === 'boolean' || record?.[key] === null) result[key] = record[key]
    }
    if (typeof record?.error?.code === 'string') result.error = { code: record.error.code }
    if (record?.entity && typeof record.entity === 'object') result.entity = fields(record.entity)
    if (record?.result && typeof record.result === 'object') result.result = Array.isArray(record.result)
      ? record.result.map(item => item && typeof item === 'object' ? fields(item) : item) : fields(record.result)
    if (Array.isArray(record?.items)) result.items = record.items.map(item => typeof item === 'object' && item ? fields(item) : item)
    return result
  }
  if (Array.isArray(value)) return JSON.stringify({ items: value.map(item => typeof item === 'object' && item ? fields(item) : item) })
  const summary = fields(value)
  if (value.result && typeof value.result === 'object') {
    if (Array.isArray(value.result)) summary.result = value.result.map(item => typeof item === 'object' && item ? fields(item) : item)
    else summary.result = fields(value.result)
  }
  if (Array.isArray(value.results)) summary.results = value.results.map(fields)
  if (Array.isArray(value.notStarted)) summary.notStarted = value.notStarted
  return Object.keys(summary).length ? JSON.stringify(summary) : ''
}

// Shrink only the model's view. Message positions and original receipts remain available to history_read.
function compactDirectTools(messages, originalOffset, savingsNeeded = Infinity, options = {}) {
  const latestTool = messages.map(message => message.role === 'tool').lastIndexOf(true)
  const names = new Map(messages.flatMap(message => (message.tool_calls || []).map(call => [call.id, call.function?.name])))
  const candidates = messages.flatMap((message, index) => {
    if (message.role !== 'tool' || typeof message.content !== 'string' || message.content.startsWith('[工具结果摘要，历史消息 ')) return []
    if (options.plansOnly) {
      if (!['host__hesyn__hesyn_plan', 'host__hesyn__hesyn_batch'].includes(names.get(message.tool_call_id))) return []
      const value = safeParse(message.content)
      if (!Array.isArray(value?.results)) return []
      let finalObservations
      const results = value.results.map(record => {
        if (!record || typeof record !== 'object' || !Array.isArray(record.observations)) return record
        finalObservations = record.observations
        const { observations, ...receipt } = record
        void observations
        return receipt
      })
      if (!finalObservations) return []
      const content = '[执行清单摘要，历史消息 ' + (originalOffset + index) +
        '，仅合并重复全局观察；逐项业务结果和回执完整，原文可用 history_read 回查]\n' +
        JSON.stringify({ ...value, results, finalObservations })
      const saving = estimateContentTokens(message.content) - estimateContentTokens(content)
      return saving > 0 ? [{ index, content, saving, latest: index === latestTool }] : []
    }
    const details = summarizeToolReceipt(message.content)
    const errors = message.content.split(/\r?\n/).flatMap((line, offset) =>
      /error|exception|failed|失败|错误|冲突/i.test(line) ? ['第 ' + (offset + 1) + ' 行：' + clip(line.trim(), 320)] : [])
    const content = '[工具结果摘要，历史消息 ' + (originalOffset + index) + '，完整原文用 history_read 回查]\n' +
      (details || '原文共 ' + message.content.split(/\r?\n/).length + ' 行。') +
      (errors.length ? '\n关键报错\n' + errors.slice(-6).join('\n') : '')
    const saving = estimateContentTokens(message.content) - estimateContentTokens(content)
    return saving > 0 ? [{ index, content, saving, latest: index === latestTool }] : []
  }).sort((left, right) => Number(left.latest) - Number(right.latest) || right.saving - left.saving)
  if (!candidates.length) return null
  const reduced = messages.slice()
  let savedTokens = 0, count = 0
  for (const { index, content, saving } of candidates) {
    reduced[index] = { ...messages[index], content }
    savedTokens += saving
    count++
    if (savedTokens >= savingsNeeded) break
  }
  return { messages: reduced, savedTokens, count }
}

function directTaskCard(history) {
  const goals = [], progress = [], errors = [], next = []
  const constraints = new Map()
  for (const [index, message] of history.entries()) {
    const lines = contentToText(message.content).split(/\r?\n/)
    const reference = line => '〔历史消息 ' + (index + 1) + '，第 ' + line + ' 行〕'
    if (message.role === 'tool') {
      const receipt = summarizeToolReceipt(message.content)
      if (receipt) progress.push(reference(1) + ' ' + clip(receipt, 800))
      if (!receipt || lines.length > 1)
        for (const [line, text] of lines.entries()) {
          if (/\berror\b|\bfatal\b|\bfailed\b|\bexception\b|报错|失败/i.test(text))
            errors.push(reference(line + 1) + ' ' + clip(text.trim(), 320))
        }
      continue
    }
    if (message.role !== 'user' && message.role !== 'assistant') continue
    const first = lines.findIndex(line => line.trim())
    if (message.role === 'user' && first >= 0 && !/^(?:继续|好的|收到|确认|ok|continue)[。！!\s]*$/i.test(lines[first].trim()))
      goals.push(reference(first + 1) + ' ' + clip(lines[first].trim(), 280))
    for (const [line, value] of lines.entries()) {
      const text = value.trim()
      if (!text) continue
      const isConstraint = message.role === 'user' &&
        /必须|禁止|不要|仅限|只能|约束|保留|\bmust\b|\bnever\b|\bonly\b/i.test(text)
      const isProgress = message.role === 'assistant' &&
        /已完成|已保存|已执行|已修复|已通过|验证通过|未完成|失败|\bcompleted\b|\bfailed\b/i.test(text)
      const isNext = /下一步|接下来|剩余|待处理|\bnext steps?\b|\bTODO\b/i.test(text)
      if (isConstraint) constraints.set(text, reference(line + 1) + ' ' + text)
      if (isProgress || isNext) {
        const entry = reference(line + 1) + ' ' + clip(text, 280)
        if (isProgress) progress.push(entry)
        if (isNext) next.push(entry)
      }
    }
  }
  const section = (title, lines, count) =>
    title + '\n' + (lines.length ? (count ? lines.slice(-count) : lines).map(line => '- ' + line).join('\n') : '- 旧记录未明确写明。')
  return [
    '任务进度卡（整理自较早对话，仅供参考）',
    section('要做什么', goals, 4),
    section('有哪些限制', [...constraints.values()]),
    section('做到哪了', progress, 8),
    ...(errors.length ? [section('关键报错', errors, 6)] : []),
    section('下一步', next, 4),
    '原始记录可用 history_read 按历史消息编号和行号读取。按本轮用户意图继续，已完成或结果未明的操作先核对回执。'
  ].join('\n\n')
}

function compactDirectHistory(history, keepRecentTurns = 3) {
  let through = history.length
  if (keepRecentTurns > 0) {
    let remaining = keepRecentTurns
    while (through > 0) {
      if (history[--through].role === 'user' && --remaining === 0) break
    }
  }
  if (!through) return null
  const messages = [{ role: 'user', content: directTaskCard(history.slice(0, through)) }, ...history.slice(through)]
  if (estimateMessagesTokens(messages) >= estimateMessagesTokens(history)) return null
  return { messages, through }
}

function readDirectHistory(messages, { messageIndex, firstLine, lastLine }) {
  const message = messages[messageIndex]
  if (!message || message.role === 'system') throw Error('未找到该历史消息。')
  const lines = contentToText(message.content).split(/\r?\n/)
  if (firstLine > lines.length || lastLine < firstLine) throw Error('行号范围无效，共 ' + lines.length + ' 行。')
  return {
    messageIndex,
    role: message.role,
    firstLine,
    lastLine: Math.min(lastLine, lines.length),
    totalLines: lines.length,
    text: lines.slice(firstLine - 1, lastLine).join('\n')
  }
}

// Construct a smaller provider view only after a context-length rejection.
// The caller keeps the original messages and the entire active turn.
function recoverDirectHistory(history, previous, request, error) {
  if (!history.length) return null
  const available = previous?.messages || history
  if (!previous?.toolResultsReduced) {
    const sizes = /maximum context length is ([\d,]+) tokens.*?requested ([\d,]+) tokens\s*\(([\d,]+) in the messages/i.exec(error.message)
    const [limit, requested, input] = sizes ? sizes.slice(1).map(value => Number(value.replace(/,/g, ''))) : []
    let remaining = input > 0 && requested > limit
      ? Math.ceil(estimateMessagesTokens(request) * (requested - limit) / input)
      : Infinity
    const candidates = available.flatMap((message, index) => {
      if (message.role !== 'tool' || typeof message.content !== 'string') return []
      const originalIndex = previous?.through ? previous.through + index : index + 1
      const content = '[旧工具结果，历史消息 ' + originalIndex + '，可用 history_read 回查] ' + summarizeToolReceipt(message.content)
      if (content.length >= message.content.length) return []
      const saving = estimateTextTokens(message.content) - estimateTextTokens(content)
      return saving > 0 ? [{ index, content, saving }] : []
    }).sort((a, b) => b.saving - a.saving)
    if (candidates.length) {
      const messages = available.slice()
      for (const { index, content, saving } of candidates) {
        messages[index] = { ...messages[index], content }
        remaining -= saving
        if (remaining <= 0) break
      }
      return { messages, through: previous?.through || 0, toolResultsReduced: true }
    }
  }
  const compacted = compactDirectHistory(history, 0)
  return compacted && estimateMessagesTokens(compacted.messages) < estimateMessagesTokens(available) ? compacted : null
}

module.exports = {
  estimateTextTokens,
  estimateContentTokens,
  estimateMessageTokens,
  estimateMessagesTokens,
  resolveBudget,
  contentToText,
  groupMessages,
  findCompactionBoundary,
  serializeMessages,
  batchMessages,
  buildLocalMemory,
  buildContextView,
  buildPayloadMessages,
  isContextLengthError,
  isPromptRejection,
  contextFailureMessage,
  compactDirectTools,
  compactDirectHistory,
  readDirectHistory,
  recoverDirectHistory
}
