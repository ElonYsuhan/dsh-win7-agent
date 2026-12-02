'use strict'

const Schema = require('./workflow-schema')
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
const identifier = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(value)

function limit(value, fallback, minimum, maximum) {
  const result = value === undefined ? fallback : value
  if (!Number.isInteger(result) || result < minimum || result > maximum) throw Error('REST 连接器限额无效')
  return result
}

function pathTemplate(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.length > 2000 || /[\\#\r\n]/.test(value)) throw Error('REST 连接器路径无效')
  let decoded
  try { decoded = decodeURIComponent(value) } catch (_) { throw Error('REST 连接器路径编码无效') }
  if (decoded.split(/[/?]/).some(part => part === '.' || part === '..') || decoded.includes('\\') || decoded.startsWith('//')) throw Error('REST 连接器路径无效')
  return value
}

function configuration(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('REST 配置无效')
  const method = raw.method || 'GET'
  if (!METHODS.includes(method)) throw Error('REST 请求方法无效')
  if (raw.bodyField !== undefined && !Schema.safe(raw.bodyField)) throw Error('REST 请求体绑定字段无效')
  const bodyField = raw.bodyField === undefined ? {} : { bodyField: raw.bodyField }
  if (raw.connectorId !== undefined) {
    if (!identifier(raw.connectorId)) throw Error('REST 连接器标识无效')
    if (raw.url !== undefined && raw.url !== '') throw Error('REST 连接器不能同时指定 URL')
    const responseType = raw.responseType || 'json'
    if (!['json', 'text'].includes(responseType)) throw Error('REST 响应类型无效')
    return { connectorId: raw.connectorId, path: pathTemplate(raw.path || '/'), method, responseType, ...bodyField }
  }
  const url = String(raw.url || '').trim()
  let target
  try { target = new URL(url) } catch (_) { throw Error('请填写有效的 REST 接口地址') }
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.hash || url.length > 2000) throw Error('REST 仅支持不含凭据的 HTTP/HTTPS 地址')
  return { url, method, ...bodyField }
}

function headers(raw) {
  if (raw === undefined) return {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > 24) throw Error('REST Header 配置无效')
  const result = {}
  for (const [name, value] of Object.entries(raw)) {
    if (!/^[A-Za-z0-9-]{1,80}$/.test(name) || typeof value !== 'string' || value.length > 2000 || /[\r\n]/.test(value) || /authorization|cookie|api-?key|token|secret/i.test(name) || /^(host|content-length|connection|transfer-encoding)$/i.test(name)) throw Error('REST Header 配置无效，凭据必须使用引用')
    result[name.toLowerCase()] = value
  }
  return result
}

function connector(raw) {
  if (!raw || !identifier(raw.id)) throw Error('REST 连接器标识无效')
  let base
  try { base = new URL(raw.baseUrl) } catch (_) { throw Error('REST 连接器地址无效') }
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash || raw.baseUrl.length > 2000) throw Error('REST 连接器地址无效')
  if (!Array.isArray(raw.paths) || !raw.paths.length || raw.paths.length > 32) throw Error('REST 连接器需要允许路径列表')
  if (!Array.isArray(raw.methods) || !raw.methods.length || raw.methods.some(method => !METHODS.includes(method))) throw Error('REST 连接器需要允许方法列表')
  const result = {
    id: raw.id, baseUrl: base.href.replace(/\/$/, ''), paths: raw.paths.map(pathTemplate), methods: [...new Set(raw.methods)],
    remote: raw.remote === true, headers: headers(raw.headers),
    timeoutMs: limit(raw.timeoutMs, 30000, 100, 120000),
    responseBytes: limit(raw.responseBytes, 128 * 1024, 1024, 400000),
    requestBytes: limit(raw.requestBytes, 128 * 1024, 1024, 400000),
    readRetries: limit(raw.readRetries, 0, 0, 2),
  }
  if (raw.authentication !== undefined) {
    const auth = raw.authentication
    if (!auth || !identifier(auth.credentialRef) || !['authorization', 'x-api-key'].includes(auth.header || 'authorization') || !['Bearer', 'Basic', ''].includes(auth.scheme === undefined ? 'Bearer' : auth.scheme)) throw Error('REST 凭据引用无效')
    result.authentication = { credentialRef: auth.credentialRef, header: auth.header || 'authorization', scheme: auth.scheme === undefined ? 'Bearer' : auth.scheme }
  }
  return result
}

function interpolatePath(template, values = {}) {
  const output = template.replace(/\{([A-Za-z][A-Za-z0-9_]{0,39})\}/g, (_match, key) => {
    if (!Object.prototype.hasOwnProperty.call(values, key) || !['string', 'number'].includes(typeof values[key])) throw Error('REST 路径缺少字段 ' + key)
    const value = String(values[key])
    if (!value || value.length > 160 || /[%\\/\r\n]/.test(value) || value === '.' || value === '..') throw Error('REST 路径字段无效 ' + key)
    return encodeURIComponent(value)
  })
  if (/[{}]/.test(output)) throw Error('REST 路径模板无效')
  return pathTemplate(output)
}

function allowsPath(template, actual) {
  const expected = template.split('/')
  const supplied = actual.split('/')
  return expected.length === supplied.length && expected.every((part, index) => /^\{[A-Za-z][A-Za-z0-9_]{0,39}\}$/.test(part) ? supplied[index].length > 0 && !/[?]/.test(supplied[index]) : part === supplied[index])
}

function jsonBody(body, maxBytes) {
  if (body === undefined || body === '') return ''
  if (typeof body !== 'string' || body.length > maxBytes) throw Error('REST 请求体超过上限')
  let value
  try { value = JSON.parse(body) } catch (_) { throw Error('REST 请求体需要有效的 JSON') }
  Schema.boundedData(value)
  return body
}

module.exports = { METHODS, configuration, connector, headers, interpolatePath, allowsPath, jsonBody }
