'use strict'

const crypto = require('crypto')
const { VERSION, MAX_HOST_RESULT_BYTES } = require('../../contracts/host-integration')

module.exports = {
  name: 'service/host-connector',
  inject: ['agentConfig', 'tools'],
  apply(ctx, config) {
    const repo = (config && config.repository) || ctx.agentConfig.serviceRepository
    // hostId -> (connectionKey -> response)。标准 Host 只使用默认空 key；
    // 直连浏览器宿主按 clientId 在同一个 hostId 下保持多条并行连接。
    const connections = new Map()
    const pending = new Map()
    const registrations = new Map()
    let closed = false
    function uncertain(id) {
      try { repo.data.calls[id].status = 'uncertain'; repo.save() } catch (_) {}
    }
    function connection(hostId, connectionKey) {
      const group = connections.get(hostId)
      return group ? group.get(connectionKey || '') : undefined
    }
    function disconnect(hostId, response) {
      const group = connections.get(hostId)
      if (!group) return
      let key
      for (const [candidate, stream] of group) if (stream === response) { key = candidate; break }
      if (key === undefined || group.get(key) !== response) return
      group.delete(key)
      if (!group.size) connections.delete(hostId)
      // 只让该连接自己的在途调用失败，其他面板的连接与调用不受影响。
      for (const [id, item] of pending) {
        if (item.hostId !== hostId || (item.connectionKey || '') !== key) continue
        clearTimeout(item.timer)
        pending.delete(id)
        if (item.mutating) uncertain(id)
        item.reject(Error(item.mutating ? 'HOST_RESULT_UNCERTAIN' : 'HOST_DISCONNECTED'))
      }
    }
    const service = {
      async register(hostId, rawTools) {
        const definitions = require('../../contracts/host-integration').tools(rawTools)
        const previous = registrations.get(hostId) || []
        for (const dispose of previous) await dispose()
        const disposers = []
        try {
          for (const tool of definitions) {
            const name = 'host__' + hostId + '__' + tool.name
            disposers.push(ctx.tools.register({
              name, description: tool.description, permission: tool.permission, parameters: tool.parameters,
              plugin: 'service/host-connector',
              available: context => Boolean(context.agent && context.agent.serviceBinding && context.agent.serviceBinding.hostId === hostId),
              execute: async (args, context) => {
                const binding = context.agent && context.agent.serviceBinding
                if (!binding || binding.hostId !== hostId) throw Error('HOST_SESSION_NOT_BOUND')
                const target = context.agent.hostOperationContext
                const delegated = hostId === 'hesyn' && target?.hostApproval === true && !context.settings?.unattended &&
                  (tool.name === 'hesyn_call' || (tool.name === 'hesyn_plan' && target.hostPlan && context.agent.sageflowWorkMode === 'complex'))
                const timeoutMs = delegated ? 120000 : 30000
                const result = await service.request(hostId, {
                  method: 'tools.call', sessionId: binding.id, userId: binding.userId, tool: tool.name, args,
                  expectedProjectId: target?.projectId, deadline: Date.now() + timeoutMs,
                  ...(delegated ? { hostApproval: true, target: target.windowTarget } : {})
                }, { signal: context.signal, connectionKey: target?.clientId || binding.clientId || '', timeoutMs })
                return typeof result === 'string' ? result : JSON.stringify(result)
              }
            }))
          }
        } catch (error) { for (const dispose of disposers) await dispose(); throw error }
        registrations.set(hostId, disposers)
        return definitions
      },
      connect(hostId, response, connectionKey) {
        if (closed) throw Error('HOST_CONNECTOR_CLOSED')
        const key = connectionKey || ''
        const group = connections.get(hostId) || new Map()
        connections.set(hostId, group)
        const old = group.get(key)
        if (old) { disconnect(hostId, old); old.end() }
        group.set(key, response)
        response.on('close', () => disconnect(hostId, response))
      },
      online(hostId, connectionKey) {
        const group = connections.get(hostId)
        if (!group) return false
        return connectionKey === undefined ? group.size > 0 : group.has(connectionKey || '')
      },
      event(hostId, event, connectionKey) {
        const stream = connection(hostId, connectionKey)
        if (!stream || stream.destroyed) return false
        if (stream.writableLength > MAX_HOST_RESULT_BYTES) return false
        stream.write('data: ' + JSON.stringify({ protocolVersion: VERSION, method: 'event', event }) + '\n\n')
        return true
      },
      async request(hostId, command, options) {
        const key = (options && options.connectionKey) || ''
        const stream = connection(hostId, key)
        if (!stream || stream.destroyed) throw Error('HOST_OFFLINE')
        if (stream.writableLength > MAX_HOST_RESULT_BYTES) throw Error('HOST_BUSY')
        const mutating = command.method === 'tools.call'
        const id = crypto.randomUUID()
        const operationId = mutating && (command.operationId || command.args?.operationId || command.args?.planId || 'host-' + id)
        const data = { protocolVersion: VERSION, ...command, id, ...(operationId ? { operationId } : {}) }
        const cancelHost = () => {
          if (command.hostApproval && !stream.destroyed && !stream.writableEnded)
            stream.write('data: ' + JSON.stringify({ protocolVersion: VERSION, method: 'tools.cancel', id }) + '\n\n')
        }
        if (mutating) {
          repo.data.calls[id] = { hostId, sessionId: command.sessionId, status: 'prepared', at: Date.now(),
            operationId,
            ...(key ? { connectionKey: key } : {}) }
          repo.save()
          repo.audit('host.call.prepared', { hostId, sessionId: command.sessionId, userId: command.userId, callId: id, tool: command.tool })
        }
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            const item = pending.get(id)
            if (!item) return
            pending.delete(id)
            cancelHost()
            if (mutating) uncertain(id)
            item.reject(Error(mutating ? 'HOST_RESULT_UNCERTAIN' : 'HOST_REQUEST_TIMEOUT'))
          }, Math.min(Math.max(Number(options && options.timeoutMs) || 30000, 1000), 120000))
          const abort = () => {
            const item = pending.get(id)
            if (!item) return
            pending.delete(id); clearTimeout(timer)
            cancelHost()
            if (mutating) uncertain(id)
            item.reject(Error(mutating ? 'HOST_RESULT_UNCERTAIN' : 'ABORTED'))
          }
          const signal = options && options.signal
          if (signal && signal.aborted) { clearTimeout(timer); reject(Error('ABORTED')); return }
          const finish = fn => value => { if (signal) signal.removeEventListener('abort', abort); fn(value) }
          pending.set(id, { hostId, connectionKey: key, mutating, timer, plan: command.tool === 'hesyn_plan',
            resolve: finish(resolve), reject: finish(reject) })
          if (signal) signal.addEventListener('abort', abort, { once: true })
          if (mutating) { repo.data.calls[id].status = 'running'; repo.save() }
          stream.write('data: ' + JSON.stringify(data) + '\n\n')
        })
      },
      result(hostId, result, connectionKey) {
        const key = connectionKey || ''
        if (!result || result.protocolVersion !== VERSION || typeof result.id !== 'string') throw Error('HOST_RESULT_INVALID')
        if (!['succeeded', 'failed', 'rejected', 'uncertain', 'partial'].includes(result.status)) throw Error('HOST_RESULT_INVALID')
        if (Buffer.byteLength(JSON.stringify(result)) > MAX_HOST_RESULT_BYTES) throw Error('HOST_RESULT_TOO_LARGE')
        const item = pending.get(result.id)
        const call = repo.data.calls[result.id]
        if ((item && (item.hostId !== hostId || (item.connectionKey || '') !== key)) || (call && (call.hostId !== hostId || (call.connectionKey || '') !== key)) || (!item && !call)) throw Error('HOST_RESULT_UNKNOWN')
        if (result.resultHash !== undefined && !/^[0-9a-f]{64}$/.test(result.resultHash)) throw Error('HOST_RESULT_INVALID')
        const hasResult = Object.prototype.hasOwnProperty.call(result, 'result')
        const digest = hasResult ? require('../../service/repository').hash(result.result) : (result.resultHash || (result.status !== 'succeeded' ? require('../../service/repository').hash('') : undefined))
        if (hasResult && result.resultHash !== undefined && result.resultHash !== digest) throw Error('HOST_RESULT_CONFLICT')
        if (call) {
          if (result.status === 'succeeded' && !digest) throw Error('HOST_RESULT_INVALID')
          if (call.status === 'uncertain' && result.status === 'uncertain' && call.resultHash === digest) return
          if (['succeeded', 'failed', 'rejected'].includes(call.status)) {
            if (call.status !== result.status || (call.resultHash || undefined) !== digest) throw Error('HOST_RESULT_CONFLICT')
            return
          }
          // Uncertainty can be resolved by a later authenticated result, never by replaying the call.
          call.status = result.status
          if (digest) call.resultHash = digest
          try {
            repo.save()
            const timings = result.result?.timings
            repo.audit('host.call.result', { hostId, sessionId: call.sessionId, callId: result.id,
              ...(call.operationId ? { operationId: call.operationId } : {}), status: result.status,
              dispatchMs: Math.max(0, Date.now() - call.at),
              ...(Number.isSafeInteger(timings?.approvalMs) && timings.approvalMs >= 0 &&
                Number.isSafeInteger(timings?.executionMs) && timings.executionMs >= 0
                ? { approvalMs: timings.approvalMs, executionMs: timings.executionMs } : {}) })
          } catch (error) { if (item) { pending.delete(result.id); clearTimeout(item.timer); item.reject(Error('HOST_RESULT_UNCERTAIN')) } throw error }
        }
        if (!item) return
        pending.delete(result.id); clearTimeout(item.timer)
        let hostError = typeof result.error === 'string' ? result.error : (result.receipt && typeof result.receipt.error === 'string' ? result.receipt.error : '')
        const detail = result.result?.error
        if (!hostError && ['STALE_CONTEXT', 'APPROVAL_REQUIRED', 'REVISION_CONFLICT', 'INVALID_REQUEST', 'NOT_READY'].includes(detail?.code) &&
            typeof detail.message === 'string') {
          hostError = detail.code + ': ' + detail.message
        }
        const suffix = hostError ? ': ' + hostError.slice(0, 2000) : ''
        if ((result.status === 'succeeded' || (item.plan && Array.isArray(result.result?.results))) && hasResult) item.resolve(result.result)
        else if (result.status === 'rejected') item.reject(Error('HOST_CALL_REJECTED' + suffix))
        else if (result.status === 'failed') item.reject(Error('HOST_CALL_FAILED' + suffix))
        else if (result.status === 'partial') item.reject(Error('HOST_RESULT_PARTIAL' + suffix))
        else item.reject(Error('HOST_RESULT_UNCERTAIN'))
      }
    }
    ctx.provide('hostConnector', service)
    ctx.effect(() => async () => {
      closed = true
      for (const [hostId, group] of connections) for (const stream of group.values()) { disconnect(hostId, stream); stream.end() }
      connections.clear()
      for (const disposers of registrations.values()) for (const dispose of disposers) await dispose()
      registrations.clear()
    })
  }
}
