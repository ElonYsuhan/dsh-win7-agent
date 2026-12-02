'use strict'

const crypto = require('crypto')
const { VERSION, MAX_HOST_RESULT_BYTES } = require('../../contracts/host-integration')
const { delegatesHesynApproval, retiredHesynScreenshot, isHesynTransientControl } = require('../../flow/service-policy')
const { synchronizeHostContext, completedNavigation } = require('../../flow/host-context')
const { assembledPlan, normalizePlanReferences, validatePlanReferences, safePlanProgress, currentProposal } = require('../../flow/sageflow-planning')
const { pendingRepair, prepareRepair, mergeRepair, automaticRepair, reconcileRepair } = require('../../flow/sageflow-plan-repair')

function navigationContext(previous, input, receipt, snapshot) {
  const target = snapshot?.target
  const projectId = ['scene', 'concept', 'presentation'].includes(input?.destination) ? input.projectId : null
  if (!target || target.hostInstanceId !== previous.hostInstanceId || target.sessionId !== previous.sessionId ||
      target.projectId !== projectId || target.sceneId !== projectId ||
      snapshot.page?.kind !== input?.destination || typeof receipt.path !== 'string' ||
      snapshot.page.path !== receipt.path.split(/[?#]/, 1)[0] ||
      !Number.isSafeInteger(target.sceneEpoch) || target.sceneEpoch < 0 ||
      !Number.isSafeInteger(target.contextGeneration) || target.contextGeneration < previous.contextGeneration) return null
  return target
}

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
          .filter(tool => hostId !== 'hesyn' || !retiredHesynScreenshot(tool.name))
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
                target?.refreshContext?.()
                let planSubmission, repairAttempt
                if (hostId === 'hesyn' && ['hesyn_plan', 'hesyn_batch'].includes(tool.name) && target?.hostPlanApproval === true) {
                  const requestFingerprint = JSON.stringify(args)
                  let plan = tool.name === 'hesyn_batch'
                    ? { planId: 'batch-' + context.toolCallId, title: '执行完整操作清单', operations: args.operations.map(step => ({
                      ...step, summary: target.capabilityTitles?.get(step.capabilityId) || step.capabilityId
                    })) }
                    : assembledPlan(target, args)
                  if (args.action !== 'stage') plan = normalizePlanReferences(plan, target.capabilityDefinitions, correction =>
                    repo.audit('host.plan.reference.corrected', { sessionId: binding.id, planId: plan.planId, ...correction }))
                  if (target.planSubmission) {
                    if (target.planSubmission.approved && pendingRepair(target.planSubmission)) {
                      if (tool.name !== 'hesyn_plan' || args.action === 'stage')
                        throw Error('PLAN_REPAIR_INPUT: 原方案已确认，只需用 hesyn_plan operations 提交需修正的未完成项，无需新确认或分片暂存。')
                      planSubmission = target.planSubmission
                      repairAttempt = prepareRepair(planSubmission, args, target.capabilityDefinitions, 'repair-' + crypto.randomUUID())
                      plan = repairAttempt.plan
                      args = plan
                    } else if ((target.planSubmission.fingerprint === JSON.stringify(plan) || target.planSubmission.requestFingerprint === requestFingerprint) && target.planSubmission.result)
                      return JSON.stringify(target.planSubmission.result)
                    else throw Error('PLAN_REPAIR_UNSAFE: 原确认仅覆盖原清单。成功项不重做；结果不明先查询原 operationId，不能换 ID 重发。')
                  }
                  if (!repairAttempt) {
                  if (args.action === 'stage') {
                    target.stagedPlan = plan
                    if (!target.stagedRequests) target.stagedRequests = new Map()
                    target.stagedRequests.set(requestFingerprint, plan)
                    repo.audit('host.plan.staged', { sessionId: binding.id, planId: plan.planId,
                      operationCount: plan.operations.length, addedOperations: args.steps?.length || args.operations?.length || 0,
                      argumentBytes: Buffer.byteLength(JSON.stringify(args)) })
                    return JSON.stringify({ status: 'staged', planId: plan.planId, operationCount: plan.operations.length,
                      instruction: '仅内部准备，尚未发布确认或执行。方案原文已保留，不重复输出。沿用同一 planId 生成剩余动作，最后 execute；校验通过后程序同时显示方案与确认卡。' })
                  }
                  validatePlanReferences(plan, target.capabilityDefinitions)
                  repo.audit('host.plan.compiled', { sessionId: binding.id, planId: plan.planId,
                    operationCount: plan.operations.length, businessStepCount: args.steps?.length,
                    sourceArgumentBytes: Buffer.byteLength(requestFingerprint), argumentBytes: Buffer.byteLength(JSON.stringify(plan)) })
                  if (tool.name === 'hesyn_plan') args = plan
                  target.stagedPlan = undefined
                  planSubmission = { fingerprint: JSON.stringify(plan), requestFingerprint, plan }
                  target.planSubmission = planSubmission
                  // Publish only after the whole executable manifest passes preflight.
                  // The original assistant text stays in the normal session history.
                  if (context.agent.directChat === true) {
                    const proposal = currentProposal(context.agent, context.toolCallId, context.agent.sageflowWorkMode)
                    if (proposal) context.agent.emit({ type: 'assistant:message',
                      requestId: 'plan-proposal-' + plan.planId, text: proposal })
                  }
                  target.onPreparationTiming?.('card-ready')
                  const approved = typeof context.approve === 'function' && await context.approve({
                    kind: 'plan', title: plan.title, planId: plan.planId,
                    target: target.windowTarget,
                    description: '确认这份完整方案后，将按顺序执行全部 ' + plan.operations.length + ' 项操作。',
                    operations: plan.operations.map(({ operationId, capabilityId, summary }) => ({ operationId, capabilityId, summary })),
                    detail: plan
                  }, context.signal)
                  planSubmission.approved = approved === true && !context.signal.aborted
                  if (!approved || context.signal.aborted) {
                    planSubmission.result = { status: 'rejected', planId: plan.planId, results: [], notStarted: plan.operations.map(step => step.operationId) }
                    return JSON.stringify(planSubmission.result)
                  }
                  target.refreshContext?.()
                  planSubmission.startedAt = Date.now()
                  }
                }
                const connectionKey = target?.clientId || binding.clientId || ''
                const transientControl = hostId === 'hesyn' && tool.name === 'hesyn_call' && !context.settings?.unattended &&
                  isHesynTransientControl(target, context.agent.sageflowWorkMode, args)
                const overviewTarget = transientControl && args.capabilityId === 'workbench.view.set'
                  ? JSON.stringify(target.windowTarget)
                  : ''
                if (overviewTarget && target.completedOverview?.target === overviewTarget)
                  return JSON.stringify(target.completedOverview.result)
                if (transientControl) target.completedOverview = undefined
                const delegated = hostId === 'hesyn' && !transientControl && !context.settings?.unattended &&
                  delegatesHesynApproval(tool.name, target, context.agent.sageflowWorkMode)
                const timeoutMs = delegated ? 120000 : 30000
                const waitForConfirmation = delegated && ['hesyn_plan', 'hesyn_batch'].includes(tool.name)
                const dispatch = async (requestArgs, approvedPlanId) => {
                  const result = await service.request(hostId, {
                    method: 'tools.call', sessionId: binding.id, userId: binding.userId, tool: tool.name,
                    expectedProjectId: target?.projectId, deadline: Date.now() + timeoutMs,
                    ...(transientControl ? { target: target.windowTarget } : {}),
                    args: requestArgs,
                    ...(planSubmission ? tool.name === 'hesyn_plan' ? { approvedPlanId } : { approvedBatch: true } : {}),
                    ...(delegated ? { hostApproval: true, target: target.windowTarget } : {})
                  }, { signal: context.signal, connectionKey, timeoutMs, waitForConfirmation, onTiming: target?.onHostTiming })
                  if (overviewTarget && ['succeeded', 'replayed'].includes(result?.status))
                    target.completedOverview = { target: overviewTarget, result }
                  const navigation = hostId === 'hesyn' && target?.windowTarget && completedNavigation(tool.name, requestArgs, result)
                  if (navigation) {
                    const snapshot = await service.request(hostId, {
                      method: 'context.get', sessionId: binding.id, userId: binding.userId,
                      waitForReady: true,
                      expectedProjectId: ['scene', 'concept', 'presentation'].includes(navigation.input?.destination)
                        ? navigation.input.projectId : null
                    }, { signal: context.signal, connectionKey, timeoutMs: 12000 }).catch(() => null)
                    const next = navigationContext(target.windowTarget, navigation.input, navigation.receipt, snapshot)
                    if (!next) return { ...result, navigationContextReady: false }
                    // Only the authenticated navigation receipt can move this turn to another target.
                    synchronizeHostContext(target, snapshot, true)
                  } else if (hostId === 'hesyn' && tool.name === 'get_context') {
                    synchronizeHostContext(target, result)
                  }
                  if (hostId === 'hesyn' && tool.name === 'hesyn_operation' && target?.planSubmission?.approved)
                    target.planSubmission.result = reconcileRepair(target.planSubmission, result)
                  return result
                }
                let result
                if (planSubmission) planSubmission.activeAttempt = repairAttempt || { plan: args, completed: [],
                  ids: Object.fromEntries(args.operations.map(step => [step.operationId, step.operationId])) }
                try {
                  result = await dispatch(args, args.planId)
                  if (repairAttempt) result = mergeRepair(planSubmission, repairAttempt, result)
                } catch (error) {
                  if (!planSubmission) throw error
                  result = { ...(planSubmission.result || {}), status: 'uncertain', planId: planSubmission.plan.planId,
                    results: repairAttempt?.completed || [], notStarted: [],
                    uncertainOperationIds: args.operations.map(step => step.operationId),
                    issue: '回执未确认，必须按原执行 ID 对账，不能自动重发：' + String(error.message || error) }
                }
                if (planSubmission) planSubmission.result = result
                // Resume only the exact, already approved suffix whose predecessors
                // succeeded and whose IDs are explicitly reported as not started.
                // Resolve those predecessors from trusted receipts, never model guesses.
                const attemptedRepairs = new Set()
                const reconciledIds = new Set()
                const reconcileResult = async () => {
                  if (!planSubmission?.approved || pendingRepair(planSubmission) || !['partial', 'failed', 'uncertain'].includes(result.status)) return
                  for (const step of planSubmission.activeAttempt?.plan.operations || []) {
                    const logicalId = planSubmission.activeAttempt.ids[step.operationId]
                    if (result.results?.some(item => item.operationId === logicalId && ['succeeded', 'replayed'].includes(item.status))) continue
                    if (context.signal.aborted || reconciledIds.has(step.operationId)) break
                    reconciledIds.add(step.operationId)
                    try {
                      const snapshot = await service.request(hostId, { method: 'tools.call', sessionId: binding.id,
                        userId: binding.userId, tool: 'hesyn_operation', args: { operationId: step.operationId },
                        expectedProjectId: target?.projectId }, { signal: context.signal, connectionKey, timeoutMs: 12000 })
                      const next = reconcileRepair(planSubmission, snapshot)
                      repo.audit('host.plan.reconciled', { sessionId: binding.id, planId: planSubmission.plan.planId,
                        operationId: step.operationId, previousStatus: result.status, status: next?.status,
                        resultCount: next?.results?.length })
                      if (next === result) break
                      result = next
                      planSubmission.result = result
                      if (pendingRepair(planSubmission) || result.status === 'succeeded' ||
                          !['succeeded', 'replayed'].includes(snapshot?.result?.status)) break
                    } catch (error) {
                      repo.audit('host.plan.reconciliation_failed', { sessionId: binding.id, planId: planSubmission.plan.planId,
                        operationId: step.operationId, errorKind: error.code || error.name })
                      break // Missing readback never proves that an effect is absent.
                    }
                  }
                }
                while (planSubmission?.approved && tool.name === 'hesyn_plan' && !context.signal.aborted &&
                    result.navigationContextReady !== false) {
                  await reconcileResult()
                  const pending = pendingRepair(planSubmission)
                  if (!pending) break
                  const correction = pending.failedOperationId ? automaticRepair(planSubmission) : { operations: [] }
                  if (!correction) break
                  // Error envelopes contain fresh wire IDs/timestamps. They are
                  // not evidence that submitting the same correction can progress.
                  const fingerprint = JSON.stringify([pending.operations, correction])
                  if (attemptedRepairs.has(fingerprint)) break
                  attemptedRepairs.add(fingerprint)
                  let attempt
                  try { attempt = prepareRepair(planSubmission, correction, target.capabilityDefinitions, 'repair-' + crypto.randomUUID()) }
                  catch (error) {
                    result = { ...result, repairPreparationError: String(error.message || error) }
                    planSubmission.result = result
                    break // Let the normal model loop correct the known pending step.
                  }
                  context.agent.emit?.({ type: 'status', text: '正在沿用原确认自动补齐剩余 ' + attempt.plan.operations.length + ' 项，成功项不重复执行' })
                  repo.audit('host.plan.repair', { sessionId: binding.id, planId: planSubmission.plan.planId,
                    repairPlanId: attempt.plan.planId, operationCount: attempt.plan.operations.length,
                    completedCount: attempt.completed.length, failedOperationId: pending.failedOperationId })
                  let resumed
                  planSubmission.activeAttempt = attempt
                  try { resumed = await dispatch(attempt.plan, attempt.plan.planId); result = mergeRepair(planSubmission, attempt, resumed) } catch (error) {
                    result = { status: 'uncertain', planId: planSubmission.plan.planId, results: attempt.completed, notStarted: [],
                      uncertainOperationIds: attempt.plan.operations.map(step => step.operationId),
                      issue: '续做回执未确认，必须查询原操作，不能自动重发：' + String(error.message || error) }
                    planSubmission.result = result
                    continue
                  }
                  planSubmission.result = result
                  if (result.results.filter(item => ['succeeded', 'replayed'].includes(item.status)).length === attempt.completed.length &&
                      !pendingRepair(planSubmission)?.failedOperationId) break
                }
                if (planSubmission) planSubmission.finishedAt = Date.now()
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
        const args = command.args
        if (hostId === 'hesyn' && command.method === 'tools.call' &&
            (retiredHesynScreenshot(command.tool) || retiredHesynScreenshot(args?.capabilityId) ||
              (Array.isArray(args?.operations) && args.operations.some(operation => retiredHesynScreenshot(operation?.capabilityId))))) {
          throw Error('HOST_CAPABILITY_RETIRED: 场景截图验证已停用，请使用执行回执和状态回读。')
        }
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
          repo.audit('host.call.prepared', { hostId, sessionId: command.sessionId, userId: command.userId, callId: id, tool: command.tool,
            ...(typeof command.args?.capabilityId === 'string' ? { capabilityId: command.args.capabilityId.slice(0, 80) } : {}) })
        }
        return new Promise((resolve, reject) => {
          const timer = options?.waitForConfirmation ? undefined : setTimeout(() => {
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
          pending.set(id, { hostId, connectionKey: key, mutating, timer,
            hasItemReceipts: command.tool === 'hesyn_plan' || command.tool === 'hesyn_batch', onTiming: options?.onTiming,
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
          if (['succeeded', 'failed', 'rejected', 'partial'].includes(call.status)) {
            if (call.status !== result.status || (call.resultHash || undefined) !== digest) throw Error('HOST_RESULT_CONFLICT')
            return
          }
          // Uncertainty can be resolved by a later authenticated result, never by replaying the call.
          call.status = result.status
          if (digest) call.resultHash = digest
          try {
            const receiptAt = Date.now()
            repo.save()
            const persistMs = Math.max(0, Date.now() - receiptAt)
            const dispatchMs = Math.max(0, receiptAt - call.at)
            const hostTimings = result.result?.timings
            const measured = {}
            const fields = {
              approvalMs: hostTimings?.approvalMs ?? result.clientTiming?.approvalMs,
              executionMs: hostTimings?.executionMs ?? result.clientTiming?.executionMs,
              queueMs: hostTimings?.queueMs, contextRefreshMs: result.clientTiming?.contextRefreshMs,
              browserMs: result.clientTiming?.browserMs, cameraFlightMs: result.result?.result?.cameraFlightMs
            }
            for (const [field, value] of Object.entries(fields))
              if (Number.isSafeInteger(value) && value >= 0) measured[field] = Math.min(value, dispatchMs)
            if (measured.browserMs !== undefined) {
              measured.transportMs = Math.max(0, dispatchMs - measured.browserMs)
              measured.receiptPersistMs = persistMs
            }
            repo.audit('host.call.result', { hostId, sessionId: call.sessionId, callId: result.id,
              ...(call.operationId ? { operationId: call.operationId } : {}), status: result.status,
              ...(typeof result.result?.error?.code === 'string' ? { errorCode: result.result.error.code.slice(0, 80) } : {}),
              dispatchMs, ...measured })
            if (item?.hasItemReceipts && Array.isArray(result.result?.stepTimings)) {
              const steps = result.result.stepTimings.map(safePlanProgress).filter(Boolean)
              if (steps.length) repo.audit('host.plan.receipts', { sessionId: call.sessionId, callId: result.id, steps })
            }
            if (Object.keys(measured).length && item?.onTiming) item.onTiming(measured, dispatchMs)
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
        let value = result.result
        if (item.hasItemReceipts && Array.isArray(value?.stepTimings)) {
          value = { ...value }
          delete value.stepTimings
        }
        if ((result.status === 'succeeded' || (item.hasItemReceipts && Array.isArray(result.result?.results))) && hasResult) item.resolve(value)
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
