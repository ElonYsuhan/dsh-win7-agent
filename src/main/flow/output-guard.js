'use strict'
// Pure, bounded stream inspection. Tool arguments/results are never inspected.
const MAX_UNITS = 32
const MAX_LINE = 8192
const ACTION = /执行|调用|动手|写文件|写入|工具|^写$|^(?:我(?:先|来)?|让我)(?:再)?跑(?:\s|$)|\b(?:execute|invoke|call|write|run)\b|let me|i(?:'ll| will)/i
function unitsFor(line) {
  const value = String(line || '').trim()
  // Code, quotes, lists and tables may legitimately contain repeated examples.
  if (!value || /^(?:>|[`~]{3,}|[-*+]\s|\d+[.)、]\s?|\||[{}[\]"'])/.test(value)) return []
  return value.slice(-MAX_LINE).split(/[。！？!?]|\.\s+/).map(part => part.toLowerCase().replace(/\s+/g, ' ').replace(/[`*，,：:（）()]+/g, '').replace(/[.。]+$/, '').trim()).filter(part => part && part.length <= 240).slice(-MAX_UNITS)
}
function reasonFor(units) {
  const recent = units.slice(-MAX_UNITS)
  const counts = new Map()
  let actions = 0
  for (const unit of recent) {
    counts.set(unit, (counts.get(unit) || 0) + 1)
    if (ACTION.test(unit)) actions += 1
  }
  // A repeated action paragraph, or a low-diversity loop of short promises.
  for (const [unit, count] of counts) {
    if (unit.length >= 24 && count >= 4 && ACTION.test(unit)) return 'repeated-action-paragraph'
  }
  if (recent.length >= 24 && actions >= recent.length / 2 && counts.size <= recent.length / 2
      && Math.max(...counts.values()) >= 4) return 'repeated-action-intent'
  return ''
}
function observe(previous, text) {
  const state = previous || { units: [], line: '', fence: '' }
  let units = state.units.slice(), fence = state.fence
  const lines = (state.line + String(text || '')).split(/\r?\n/)
  const pending = lines.pop()
  const continued = state.line.length === MAX_LINE
  const head = lines.length || !continued ? pending.slice(0, 128) : state.head
  const line = pending.slice(-MAX_LINE)
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]
    const prefix = index === 0 && continued ? state.head : raw
    const marker = prefix.trim().match(/^(`{3,}|~{3,})/)
    if (marker) {
      if (!fence) fence = marker[1][0]
      else if (fence === marker[1][0]) fence = ''
      continue
    }
    if (!fence && unitsFor(prefix).length) units = units.concat(unitsFor(raw)).slice(-MAX_UNITS)
  }
  const reason = reasonFor(fence || !unitsFor(head).length ? units : units.concat(unitsFor(line)))
  return { state: { units, line, head, fence }, reason }
}
const correction = '刚才的输出陷入了重复描述准备执行、但没有实际工具调用的循环，已被宿主中断。停止重复承诺或自我讨论。若任务确需操作且工具可用，请直接使用已声明工具的结构化调用并等待真实结果；不要把调用代码写成普通正文，不要重新执行已有成功结果的工具步骤。若不需要工具、工具不可用或缺少必要输入，请直接给出简洁结论或具体阻塞原因并结束。只有真实工具结果才能证明操作已执行，不能声称未执行的操作成功。'
module.exports = { observe, correction }
