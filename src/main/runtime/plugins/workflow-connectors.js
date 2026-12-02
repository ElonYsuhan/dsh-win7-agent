'use strict'

const { createHash } = require('crypto')
const Rest = require('../../contracts/workflow-rest')
const { requestResult } = require('../../workflows/http-node')

function redact(value, secret) {
  if (!secret) return value
  if (typeof value === 'string') return value.split(secret).join('[redacted]').split(JSON.stringify(secret).slice(1, -1)).join('[redacted]')
  if (Array.isArray(value)) return value.map(item => redact(item, secret))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redact(item, secret)]))
  return value
}

// Connector definitions are injected by the trusted product composition.
// Neither the workflow definition nor the model can mutate this configuration.
module.exports = {
  name: 'core/workflow-connectors', inject: ['agentConfig', 'secretProtection'],
  apply(ctx) {
    const configured = ctx.agentConfig.workflowConnectors || []
    if (!Array.isArray(configured) || configured.length > 32) throw Error('REST 连接器配置无效')
    const connectors = new Map()
    for (const raw of configured) {
      const connector = Rest.connector(raw)
      if (connectors.has(connector.id)) throw Error('REST 连接器标识重复')
      connectors.set(connector.id, connector)
    }
    let closed = false
    const calls = new Set()
    function select(rest, remote) {
      const connector = connectors.get(rest.connectorId)
      if (!connector || remote && !connector.remote) throw Error('REST_CONNECTOR_UNAVAILABLE')
      if (!connector.methods.includes(rest.method)) throw Error('REST_CONNECTOR_METHOD_DENIED')
      return connector
    }
    const service = {
      catalog(remote = false) {
        return [...connectors.values()].filter(item => !remote || item.remote).map(({ id, methods, paths }) => ({ id, methods: methods.slice(), paths: paths.slice() }))
      },
      fingerprint(rest, remote = false) {
        const selected = select(Rest.configuration(rest), remote)
        const credential = selected.authentication && ctx.agentConfig.workflowCredentials && ctx.agentConfig.workflowCredentials[selected.authentication.credentialRef]
        return createHash('sha256').update(JSON.stringify({ connector: selected, credential })).digest('hex')
      },
      snapshot(nodes, remote = false) {
        return Object.fromEntries(nodes.filter(node => node.rest && node.rest.connectorId).map(node => [node.id, service.fingerprint(node.rest, Boolean(remote))]))
      },
      async request({ rest: raw, body = '', signal, serviceSessionId, parameters = {}, correlation = {}, expectedFingerprint }) {
        if (closed) throw Error('REST_CONNECTOR_CLOSED')
        const rest = Rest.configuration(raw)
        const connector = select(rest, Boolean(serviceSessionId))
        const fingerprint = service.fingerprint(rest, Boolean(serviceSessionId))
        if (expectedFingerprint && expectedFingerprint !== fingerprint) throw Error('REST_CONNECTOR_CHANGED')
        const route = Rest.interpolatePath(rest.path, parameters)
        if (!connector.paths.some(template => Rest.allowsPath(template, route))) throw Error('REST_CONNECTOR_PATH_DENIED')
        const target = new URL(connector.baseUrl + route)
        if (target.origin !== new URL(connector.baseUrl).origin) throw Error('REST_CONNECTOR_PATH_DENIED')
        Rest.jsonBody(body, connector.requestBytes)
        const controller = new AbortController()
        const abort = () => controller.abort()
        if (signal) {
          if (signal.aborted) throw Error('ABORTED')
          signal.addEventListener('abort', abort, { once: true })
        }
        const entry = { controller, promise: null }
        entry.promise = (async () => {
          const headers = { ...connector.headers }
          let secret = ''
          if (connector.authentication) {
            const auth = connector.authentication
            const record = ctx.agentConfig.workflowCredentials && ctx.agentConfig.workflowCredentials[auth.credentialRef]
            if (!record || typeof record !== 'object' || !record.scheme) throw Error('REST_CREDENTIAL_UNAVAILABLE')
            const decrypted = await ctx.secretProtection.unprotect(record, controller.signal)
            secret = decrypted.toString('utf8')
            decrypted.fill(0)
            if (!secret || secret.length > 4096 || /[\r\n]/.test(secret)) throw Error('REST_CREDENTIAL_INVALID')
            headers[auth.header] = (auth.scheme ? auth.scheme + ' ' : '') + secret
          }
          for (const [name, key] of [['x-workflow-run-id', 'workflowRunId'], ['x-workflow-step-id', 'workflowStepId'], ['x-request-id', 'requestId'], ['idempotency-key', 'idempotencyKey']]) {
            if (correlation[key] !== undefined) {
              if (typeof correlation[key] !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(correlation[key])) throw Error('REST_CORRELATION_INVALID')
              headers[name] = correlation[key]
            }
          }
          let data
          for (let attempt = 0; attempt <= connector.readRetries; attempt++) {
            data = await requestResult({ url: target.href, method: rest.method, body, headers, signal: controller.signal, responseType: rest.responseType, timeoutMs: connector.timeoutMs, responseBytes: connector.responseBytes, requestBytes: connector.requestBytes })
            if (rest.method !== 'GET' || !data.error || !['NETWORK_ERROR', 'TIMEOUT', 'HTTP_502', 'HTTP_503', 'HTTP_504'].includes(data.error.code) || controller.signal.aborted) break
          }
          data = redact(data, secret)
          data.meta = { ...data.meta, connectorId: connector.id, ...correlation }
          return { output: data.rawText, data }
        })()
        calls.add(entry)
        try { return await entry.promise }
        finally {
          calls.delete(entry)
          if (signal) signal.removeEventListener('abort', abort)
        }
      },
    }
    ctx.provide('workflowConnectors', service)
    ctx.effect(() => async () => {
      closed = true
      for (const entry of calls) entry.controller.abort()
      await Promise.allSettled([...calls].map(entry => entry.promise))
      connectors.clear()
    })
  },
}
