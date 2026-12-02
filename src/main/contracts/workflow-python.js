'use strict'

const LIMITS = Object.freeze({ timeoutMs: 15000, outputBytes: 400000, logBytes: 8192, memoryMb: 256 })
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key)
function configuration(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1)
    throw Error('PYTHON_CONFIGURATION_INVALID')
  const allowed = ['version', 'scriptId', 'entrypoint', 'callMode', 'source', 'sourceSha256', 'limits']
  if (Object.keys(raw).some(key => !allowed.includes(key)) ||
      typeof raw.scriptId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(raw.scriptId))
    throw Error('PYTHON_CONFIGURATION_INVALID')
  const entrypoint = raw.entrypoint || 'main'
  const callMode = raw.callMode || 'kwargs'
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,79}$/.test(entrypoint) || !['kwargs', 'object'].includes(callMode))
    throw Error('PYTHON_ENTRYPOINT_INVALID')
  if (raw.source !== undefined && (typeof raw.source !== 'string' || raw.source.length > 128000))
    throw Error('PYTHON_SOURCE_LIMIT')
  if (raw.sourceSha256 !== undefined && !/^[a-f0-9]{64}$/.test(raw.sourceSha256))
    throw Error('PYTHON_SOURCE_DIGEST_INVALID')
  const limits = { ...LIMITS }
  if (raw.limits !== undefined) {
    if (!raw.limits || typeof raw.limits !== 'object' || Array.isArray(raw.limits) ||
        Object.keys(raw.limits).some(key => !own(LIMITS, key))) throw Error('PYTHON_LIMITS_INVALID')
    for (const [key, value] of Object.entries(raw.limits)) {
      if (!Number.isInteger(value) || value < 1 || value > LIMITS[key]) throw Error('PYTHON_LIMITS_INVALID')
      limits[key] = value
    }
  }
  return { version: 1, scriptId: raw.scriptId, entrypoint, callMode, limits,
    ...(raw.source === undefined ? {} : { source: raw.source }),
    ...(raw.sourceSha256 === undefined ? {} : { sourceSha256: raw.sourceSha256 }) }
}

module.exports = { configuration, LIMITS }
