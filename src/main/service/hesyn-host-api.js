'use strict'

// HESYN 能力网关客户端：用于 Service 直接通过 HTTP 调用宿主能力。
// 凭据来自 direct context 的 hostApi，只保存在内存，不写入会话仓库。
const http = require('http')
const https = require('https')
const crypto = require('crypto')
const { retiredHesynScreenshot } = require('../flow/service-policy')

const TERMINAL = new Set(['succeeded', 'replayed', 'failed', 'rejected', 'partial', 'uncertain', 'cancelled'])

function requestJson(target, options) {
  const url = new URL(target)
  const transport = url.protocol === 'https:' ? https : http
  const body = options && options.body !== undefined ? Buffer.from(JSON.stringify(options.body), 'utf8') : null
  return new Promise((resolve, reject) => {
    const req = transport.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search,
      method: (options && options.method) || 'GET',
      headers: {
        accept: 'application/json',
        ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}),
        ...((options && options.headers) || {})
      }
    }, response => {
      const chunks = []
      let size = 0
      response.on('data', chunk => {
        size += chunk.length
        if (size > 4 * 1024 * 1024) { req.destroy(new Error('HOST_API_RESPONSE_TOO_LARGE')); return }
        chunks.push(chunk)
      })
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed = text
        try { parsed = text ? JSON.parse(text) : {} } catch (_) {}
        resolve({ status: response.statusCode || 0, body: parsed })
      })
    })
    req.setTimeout(Number((options && options.timeoutMs) || 15000), () => req.destroy(new Error('HOST_API_TIMEOUT')))
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

function normalizeHostApi(raw) {
  if (!raw || typeof raw !== 'object') return null
  const baseUrl = String(raw.baseUrl || '').replace(/\/+$/, '')
  let parsed
  try { parsed = new URL(baseUrl) } catch (_) { return null }
  if (!['http:', 'https:'].includes(parsed.protocol)) return null
  if (parsed.username || parsed.password) return null
  const sessionId = String(raw.sessionId || '')
  const projectId = String(raw.projectId || '')
  const token = String(raw.token || '')
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(sessionId)) return null
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(projectId)) return null
  if (!/^[A-Za-z0-9_-]{8,300}$/.test(token)) return null
  return { baseUrl, sessionId, projectId, token }
}

class HesynHostApi {
  constructor(config, options) {
    const value = config && typeof config === 'object' ? config : {}
    this.baseUrl = String(value.baseUrl || '').replace(/\/+$/, '')
    this.sessionId = String(value.sessionId || '')
    this.projectId = String(value.projectId || '')
    this.token = String(value.token || '')
    this.timeoutMs = Number(options && options.timeoutMs) || 15000
    this.pollMs = Number(options && options.pollMs) || 500
    this.maxWaitMs = Number(options && options.maxWaitMs) || 120000
  }

  _query(extra) {
    const params = new URLSearchParams({ projectId: this.projectId, token: this.token, ...(extra || {}) })
    return params.toString()
  }

  _url(path, extra) {
    return this.baseUrl + path + '?' + this._query(extra)
  }

  async capabilities() {
    const response = await requestJson(this._url('/api/v1/host/capabilities', { sessionId: this.sessionId }), { timeoutMs: this.timeoutMs })
    if (response.status !== 200) throw Object.assign(new Error('HOST_API_CAPABILITIES_FAILED'), { status: response.status })
    const body = response.body
    if (!Array.isArray(body?.capabilities)) return body
    return { ...body, capabilities: body.capabilities.filter(item => !retiredHesynScreenshot(item?.id) && !retiredHesynScreenshot(item?.hostName)) }
  }

  async call(capabilityId, input, options) {
    const settings = options || {}
    const id = String(capabilityId || '')
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,159}$/.test(id)) throw new Error('HOST_API_CAPABILITY_INVALID')
    if (retiredHesynScreenshot(id)) throw Object.assign(new Error('HOST_CAPABILITY_RETIRED: 场景截图验证已停用，请使用执行回执和状态回读。'), { status: 410 })
    const operationId = settings.operationId || crypto.randomBytes(12).toString('hex')
    const body = {
      instructionId: settings.instructionId || operationId,
      operationId,
      capabilityId: id,
      input: input === undefined ? {} : input,
      confirmed: settings.confirmed === true
    }
    if (settings.dryRun === true) body.dryRun = true
    const created = await requestJson(this._url('/api/v1/host/sessions/' + encodeURIComponent(this.sessionId) + '/operations'), {
      method: 'POST', body, timeoutMs: this.timeoutMs
    })
    if (created.status !== 200 && created.status !== 201 && created.status !== 202) {
      throw Object.assign(new Error('HOST_API_OPERATION_FAILED'), { status: created.status, body: created.body })
    }
    const initial = created.body && typeof created.body === 'object' ? created.body : {}
    if (initial.status && TERMINAL.has(initial.status)) return initial
    const started = Date.now()
    for (;;) {
      if (Date.now() - started > this.maxWaitMs) throw Object.assign(new Error('HOST_API_OPERATION_TIMEOUT'), { operationId })
      await new Promise(resolve => setTimeout(resolve, this.pollMs))
      const current = await requestJson(this._url('/api/v1/host/operations/' + encodeURIComponent(operationId)), { timeoutMs: this.timeoutMs })
      if (current.status !== 200) throw Object.assign(new Error('HOST_API_OPERATION_POLL_FAILED'), { status: current.status })
      const value = current.body && typeof current.body === 'object' ? current.body : {}
      if (TERMINAL.has(value.status)) return value
    }
  }
}

module.exports = { HesynHostApi, normalizeHostApi, requestJson, TERMINAL }
