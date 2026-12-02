'use strict'

const http = require('http')
const https = require('https')
const Schema = require('../contracts/workflow-schema')

const RESPONSE_HEADERS = ['content-type', 'content-length', 'etag', 'last-modified', 'retry-after', 'x-request-id']

// One request only. Redirection and write retry need an explicit connector policy.
function requestResult(options) {
  const { url, method, body = '', headers = {}, responseType = 'json', timeoutMs = 30000, responseBytes = 128 * 1024, requestBytes = 128 * 1024 } = options
  const signal = options.signal || new AbortController().signal
  const started = Date.now()
  return new Promise((resolve, reject) => {
    let done = false, request, timer, sent = false
    const mutating = method !== 'GET'
    function finish(error, result) {
      if (done) return
      done = true
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      if (error) {
        if (request) request.destroy()
        resolve({ httpStatus: 0, headers: {}, body: null, rawText: '', error: { code: error.code || 'NETWORK_ERROR', message: error.message, uncertain: mutating && sent }, meta: { durationMs: Date.now() - started } })
      } else resolve({ ...result, meta: { durationMs: Date.now() - started } })
    }
    const abort = () => finish(Object.assign(Error('接口调用已取消'), { code: 'ABORTED' }))
    if (signal.aborted) { abort(); return }
    signal.addEventListener('abort', abort, { once: true })
    try {
      const target = new URL(url)
      if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.hash) throw Error('REST 接口地址无效')
      if (typeof body !== 'string' || Buffer.byteLength(body) > requestBytes) throw Error('REST 请求体超过上限')
      const requestHeaders = { accept: 'application/json, text/plain', ...headers }
      if (body) {
        requestHeaders['content-type'] = requestHeaders['content-type'] || 'application/json'
        requestHeaders['content-length'] = Buffer.byteLength(body)
      }
      request = (target.protocol === 'https:' ? https : http).request(target, { method, headers: requestHeaders, maxHeaderSize: 16384 }, response => {
        let size = 0
        const chunks = []
        response.on('error', () => finish(Object.assign(Error('接口响应被中断'), { code: 'RESPONSE_INTERRUPTED' })))
        response.on('aborted', () => finish(Object.assign(Error('接口响应被中断'), { code: 'RESPONSE_INTERRUPTED' })))
        response.on('data', chunk => {
          size += chunk.length
          if (size > responseBytes) {
            finish(Object.assign(Error('接口响应超过上限'), { code: 'RESPONSE_LIMIT' }))
            response.destroy()
          } else chunks.push(chunk)
        })
        response.on('end', () => {
          if (done) return
          const httpStatus = response.statusCode || 0
          const rawText = Buffer.concat(chunks).toString('utf8')
          const selectedHeaders = {}
          for (const name of RESPONSE_HEADERS) if (typeof response.headers[name] === 'string') selectedHeaders[name] = response.headers[name].slice(0, 2000)
          let parsed = null, error = null
          if (responseType === 'json' && (rawText.trim() || ![204, 205].includes(httpStatus))) {
            try { parsed = Schema.boundedData(JSON.parse(rawText)) }
            catch (_) { error = { code: 'JSON_PARSE_ERROR', message: '接口未返回有效的有界 JSON', uncertain: mutating } }
          }
          if (!error && (httpStatus < 200 || httpStatus >= 300)) {
            const externalCode = parsed && typeof parsed.code === 'string' && parsed.code.length <= 80 ? parsed.code : 'HTTP_' + httpStatus
            error = { code: externalCode, message: '接口返回 HTTP ' + httpStatus + '，未自动重试', uncertain: mutating && httpStatus >= 500 }
          }
          finish(null, { httpStatus, headers: selectedHeaders, body: parsed, rawText, error })
        })
      })
      request.on('error', error => finish(Object.assign(Error('接口请求失败：' + String(error.code || 'NETWORK_ERROR').slice(0, 80)), { code: 'NETWORK_ERROR' })))
      timer = setTimeout(() => finish(Object.assign(Error('接口请求超时，未自动重试'), { code: 'TIMEOUT' })), timeoutMs)
      sent = true
      request.end(body || undefined)
    } catch (error) {
      done = true
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      if (request) request.destroy()
      reject(error)
    }
  })
}

async function requestText(options) {
  const result = await requestResult({ ...options, responseType: 'text' })
  if (result.error) {
    const message = result.error.code === 'RESPONSE_LIMIT' ? '接口响应超过128KB' : result.error.code === 'TIMEOUT' ? '接口请求超过30秒，未自动重试' : result.error.message
    throw Error(message)
  }
  return result.rawText
}

module.exports = { requestText, requestResult }
