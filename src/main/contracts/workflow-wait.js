'use strict'

const Schema = require('./workflow-schema')
function configuration(raw) {
  if (!raw || raw.version !== 1 || typeof raw.statusPath !== 'string') throw Error('外部等待配置无效')
  Schema.pathSegments(raw.statusPath)
  const pending = raw.pending || ['running', 'pending', 'queued']
  const intervalMs = raw.intervalMs === undefined ? 1000 : raw.intervalMs
  const timeoutMs = raw.timeoutMs === undefined ? 120000 : raw.timeoutMs
  const maxQueries = raw.maxQueries === undefined ? 100 : raw.maxQueries
  if (!Array.isArray(pending) || !pending.length || pending.length > 16 ||
      pending.some(value => typeof value !== 'string' || value.length > 80) ||
      !Number.isInteger(intervalMs) || intervalMs < 100 || intervalMs > 60000 ||
      !Number.isInteger(timeoutMs) || timeoutMs < intervalMs || timeoutMs > 3600000 ||
      !Number.isInteger(maxQueries) || maxQueries < 1 || maxQueries > 1000) throw Error('外部等待限额无效')
  return { version: 1, statusPath: raw.statusPath, pending, intervalMs, timeoutMs, maxQueries }
}
module.exports = { configuration }
