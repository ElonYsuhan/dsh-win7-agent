'use strict'

// Pure orchestration policy: no Cordis, filesystem, timers, network or Agent.
function limits(settings) {
  return { maxSteps: Math.max(1, Math.min(500, Math.floor(Number(settings.maxIterations) || 100))), maxAttempts: 6, maxOutputCorrections: 1, reconnectDelaysMs: [1000, 2000, 4000, 8000, 16000], maxDenied: settings.unattended ? 1 : 3, turnTimeoutMs: Math.max(0, Math.min(86400000, Math.floor(Number(settings.turnTimeoutMs) || 0))) }
}
// Only transient transport/gateway failures are eligible: never retry credentials,
// certificate verification, invalid configuration, policy errors or arbitrary tool IO.
function transientNetworkError(input) {
  const code = String(input.code || '').toUpperCase()
  if (['ECONNRESET', 'ECONNABORTED', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETDOWN', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code)) return true
  const message = String(input.error || '')
  return /^(?:LLM_RESPONSE_ABORTED|LLM_STREAM_INCOMPLETE|LLM_TIMEOUT|MODEL_PROXY_TIMEOUT)(?::|$)/.test(message) ||
    /^MODEL_PROXY_CONNECT_(?:502|503|504)(?::|$)/.test(message) ||
    /^LLM_HTTP_(?:408|502|503|504)(?::|$)/.test(message) ||
    /^Client network socket disconnected before secure TLS connection was established$/i.test(message) ||
    /^(?:connect |read |write )?(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|ENETDOWN|ENETUNREACH|EHOSTUNREACH)(?:\s|:|$)/i.test(message) ||
    /^socket hang up$/i.test(message)
}
function retry(input) {
  if (input.aborted) return 'stop'
  if (input.code === 'PLAN_REPAIR_REQUIRED') return 'repair-plan'
  if (input.code === 'LLM_TOOL_CALL_INCOMPLETE' || /^LLM_TOOL_CALL_INCOMPLETE:/.test(String(input.error || ''))) return 'regenerate-tools'
  if (input.code === 'MODEL_OUTPUT_LOOP' || /^MODEL_OUTPUT_LOOP:/.test(String(input.error || ''))) return (input.outputCorrections || 0) < (input.maxOutputCorrections || 0) ? 'correct-output' : 'stop'
  if (input.toolsEnabled && /does not support tools?/.test(String(input.error || '').toLowerCase())) return 'without-tools'
  if (input.contextLengthError && input.attempt < 2) return 'compact'
  if (transientNetworkError(input)) return 'reconnect'
  return 'stop'
}
function toolCallRecovery(attempt) {
  const chunkSize = Math.max(1, Math.floor(8 / Math.pow(2, Math.max(0, attempt - 1))))
  return [
    '<!--MODEL_TOOL_CALL_RECOVERY-->',
    '上一条模型响应因供应商输出长度限制截断，该响应中的工具调用全部未下发，不能把半截参数当作已执行。',
    '只重新生成这次尚未下发的调用；更早已有工具回执的操作和已暂存清单保持不变，不重发、不重做、不重印方案。',
    '工具参数之前已展示的正文已经保留。若方案正文确实尚未完整，只从断点补完缺少的部分；已完整的方案直接沿用。',
    '若使用 hesyn_plan，沿用同一 planId 和已有步骤别名，每个分片最多准备 ' + chunkSize + ' 个完整原子动作，使用 action="stage" 暂存。一次响应只生成一个小分片，不要在同一响应挤入所有分片。',
    '全部剩余动作准备齐全时，最后一片 action="execute" 提交完整清单的一次确认；分片不产生业务写入、不要求用户输入继续。',
    '其他工具也只生成完整且可校验的参数；接口不支持分片时不得擅自拆分或省略业务数据。不要修补半截 JSON 后执行，也不要重新进行已完成的只读探测。'
  ].join('\n')
}
function next(input) {
  if (input.aborted) return 'cancel'
  if (input.deniedCount >= input.maxDenied) return 'blocked'
  if (input.calls.length === 0) return 'complete'
  return 'tools'
}
function normalizeCalls(raw, prefix) {
  return (raw || []).map((call, index) => ({
    id: call.id || ('call_' + prefix + '_' + index), type: 'function',
    function: { name: call.function.name, arguments: call.function.arguments }
  }))
}
function outcome(result, aborted) {
  if (aborted) return 'cancelled'
  if (String(result).startsWith('DENIED')) return 'denied'
  if (String(result).startsWith('DISABLED')) return 'disabled'
  if (String(result).startsWith('ERROR') || /^exitCode=(-?[1-9]\d*|null)(?:\n|$)/.test(String(result))) return 'error'
  return 'success'
}
module.exports = { limits, retry, next, normalizeCalls, outcome, toolCallRecovery, observeOutput: require('./output-guard').observe, outputCorrection: require('./output-guard').correction, systemPrompt: require('./prompt-policy').systemPrompt }
