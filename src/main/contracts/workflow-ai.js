'use strict'

function configuration(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('AI 节点配置无效')
  if (Object.keys(raw).some(key => !['version', 'model', 'temperature', 'maxTokens', 'timeoutMs', 'rawText'].includes(key)) || raw.version !== 1)
    throw Error('AI 节点配置版本无效')
  const maxTokens = raw.maxTokens === undefined ? 2048 : raw.maxTokens
  const timeoutMs = raw.timeoutMs === undefined ? 60000 : raw.timeoutMs
  if (!Number.isInteger(maxTokens) || maxTokens < 128 || maxTokens > 16384 ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000 ||
      raw.rawText !== undefined && typeof raw.rawText !== 'boolean') throw Error('AI 节点限额无效')
  if (raw.temperature !== undefined && (!Number.isFinite(raw.temperature) || raw.temperature < 0 || raw.temperature > 2)) throw Error('AI 温度无效')
  if (raw.model !== undefined && (!raw.model || typeof raw.model !== 'object' || Array.isArray(raw.model) ||
      Object.keys(raw.model).some(key => !['providerId', 'model'].includes(key)) ||
      !['providerId', 'model'].every(key => typeof raw.model[key] === 'string' && raw.model[key].length > 0 && raw.model[key].length <= 200))) throw Error('AI 模型选择无效')
  return { version: 1, maxTokens, timeoutMs, rawText: raw.rawText === true,
    ...(raw.model === undefined ? {} : { model: { ...raw.model } }),
    ...(raw.temperature === undefined ? {} : { temperature: raw.temperature }) }
}
module.exports = { configuration }
