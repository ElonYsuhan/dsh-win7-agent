'use strict'

const { createHash } = require('crypto')
const { request: networkRequest } = require('./network-proxy')

const not = (value) => value ? false : true

function normalizeBaseURL(baseURL) {
  let target = String(baseURL || '').trim()
  while (target.endsWith('/')) target = target.slice(0, -1)
  if (target.endsWith('/chat/completions')) target = target.slice(0, -'/chat/completions'.length)
  if (not(target.endsWith('/v1'))) target += '/v1'
  return target
}

function requestModelJson(parsed, apiKey, timeout, payload) {
  return new Promise((resolve, reject) => {
    const options = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: payload ? 'POST' : 'GET',
      headers: { accept: 'application/json' },
      timeout
    }
    if (payload) {
      options.headers['content-type'] = 'application/json'
      options.headers['content-length'] = Buffer.byteLength(payload)
    }
    if (apiKey) options.headers.authorization = 'Bearer ' + apiKey
    let settled = false
    let timer = null
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (error) reject(error)
      else resolve(value)
    }
    const request = networkRequest(parsed, options, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => {
        body += chunk
        if (body.length > 8 * 1024 * 1024) request.destroy(new Error('MODEL_LIST_TOO_LARGE'))
      })
      response.on('error', finish)
      response.on('aborted', () => finish(new Error('MODEL_LIST_RESPONSE_ABORTED')))
      response.on('end', () => {
        if (response.statusCode >= 400) return finish(new Error('MODEL_LIST_HTTP_' + response.statusCode))
        try { finish(null, JSON.parse(body)) }
        catch (error) { finish(new Error('MODEL_LIST_BAD_JSON')) }
      })
    })
    request.on('error', finish)
    // 覆盖 DNS、CONNECT 和 TLS 建立阶段，而不仅是已连接 socket 的空闲时间。
    timer = setTimeout(() => request.destroy(new Error('MODEL_LIST_TIMEOUT')), timeout)
    request.end(payload)
  })
}

async function fetchModelList(baseURL, apiKey) {
  if (!String(baseURL || '').trim()) throw new Error('MODEL_NOT_CONFIGURED')
  let parsed
  try { parsed = new URL(normalizeBaseURL(baseURL) + '/models') }
  catch (_) { throw new Error('MODEL_LIST_BAD_URL') }
  const value = await requestModelJson(parsed, apiKey, 15000)
  if (value === null) throw new Error('MODEL_LIST_BAD_JSON')
  const raw = Array.isArray(value.data) ? value.data : (Array.isArray(value.models) ? value.models : [])
  return raw.map(item => typeof item === 'string' ? item : String((item && (item.id || item.name)) || '')).filter(Boolean)
}

const chatSupportCache = new Map()

async function probeOllamaChatSupport(baseURL, apiKey, model) {
  if (typeof model !== 'string' || !model || model.length > 512) return null
  let base
  try { base = new URL(baseURL) } catch (_) { return null }
  if (!['http:', 'https:'].includes(base.protocol) || !/11434|ollama/i.test(base.origin + base.pathname)) return null
  const key = createHash('sha256').update(JSON.stringify([base.href, apiKey || '', model])).digest('hex')
  const cached = chatSupportCache.get(key)
  if (cached && cached.expires > Date.now()) return cached.supported
  const data = await requestModelJson(new URL('/api/show', base), apiKey, 1800, JSON.stringify({ model, name: model })).catch(() => null)
  if (!Array.isArray(data?.capabilities)) return null
  const supported = data.capabilities.includes('completion') ? true : data.capabilities.includes('embedding') ? false : null
  if (supported !== null) {
    chatSupportCache.set(key, { supported, expires: Date.now() + 60000 })
    if (chatSupportCache.size > 128) chatSupportCache.delete(chatSupportCache.keys().next().value)
  }
  return supported
}

module.exports = { fetchModelList, normalizeBaseURL, probeOllamaChatSupport }
