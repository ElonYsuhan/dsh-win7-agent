'use strict'

// Repair is scoped to the live, explicitly approved manifest. A historical
// transcript alone never authorizes writes or proves that a failed effect is absent.
const { mapPlanReferences, readPlanReference, validatePlanReferences } = require('./sageflow-planning')
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key)
const success = item => ['succeeded', 'replayed'].includes(item?.status)
const plain = value => value && typeof value === 'object' && !Array.isArray(value)
const clone = value => JSON.parse(JSON.stringify(value))

function safeFailure(item) {
  if (!['failed', 'rejected'].includes(item?.status)) return false
  const error = item.error || item.receipt?.error || {}
  if (error.code === 'INVALID_REQUEST' && error.details?.sideEffects === 'none' && error.details?.executionPhase === 'validation') return true
  if (error.code === 'REVISION_CONFLICT' && item.capabilityId?.startsWith('animation.') &&
      typeof error.details?.expected === 'string' && typeof error.details?.actual === 'string') return true
  return item.capabilityId === 'animation.clip.add' && error.code === 'INTERNAL_ERROR' &&
    /^关键帧 .+ 的属性值类型不匹配：(?:overlay\.content|subtitle\.text)$/u.test(error.message || '')
}

function pendingRepair(submission) {
  const plan = submission?.plan, result = submission?.result
  if (!submission?.approved || !plan?.operations?.length || !['partial', 'failed'].includes(result?.status) ||
      result.navigationContextReady === false || !Array.isArray(result.results) || !Array.isArray(result.notStarted)) return null
  if (result.results.length > plan.operations.length || !result.results.every((item, index) =>
    item.operationId === plan.operations[index]?.operationId && (!item.capabilityId || item.capabilityId === plan.operations[index].capabilityId))) return null
  const count = result.results.findIndex(item => !success(item))
  const completedCount = count < 0 ? result.results.length : count
  if (count >= 0 && (count !== result.results.length - 1 || !safeFailure({ ...result.results[count], capabilityId: plan.operations[count].capabilityId }))) return null
  if (JSON.stringify(result.notStarted) !== JSON.stringify(plan.operations.slice(result.results.length).map(step => step.operationId))) return null
  const completed = result.results.slice(0, completedCount)
  const outputs = new Map(completed.map(item => [item.operationId, item.result]))
  try {
    const operations = plan.operations.slice(completedCount).map(step => ({ ...step,
      input: mapPlanReferences(step.input, (id, path) => outputs.has(id)
        ? readPlanReference(outputs.get(id), path) : { $ref: id, path }) }))
    if (!operations.length) return null
    const failed = count < 0 ? undefined : result.results[count]
    return { completed, operations, failedOperationId: failed?.operationId,
      issue: failed?.error || failed?.receipt?.error || result.issue || null }
  } catch (_) { return null }
}

function subtitleInput(input) {
  const next = clone(input)
  const clip = next.clip
  if (!clip || !['subtitle.text', 'overlay.content'].includes(clip.property)) return next
  const defaults = { x: 40, y: 65, width: 20, height: 5 } // Existing subtitleOverlayContent contract.
  clip.keyframes = (clip.keyframes || []).map(key => {
    let value = key.value
    if (clip.property === 'subtitle.text' && typeof value === 'string') value = { kind: 'subtitle', text: value }
    if (plain(value) && typeof value.text === 'string' && (value.kind === undefined || value.kind === 'subtitle'))
      return { ...key, interpolation: key.interpolation || 'step', value: { kind: 'subtitle', ...defaults, ...value } }
    return key
  })
  if (clip.keyframes.every(key => key.value?.kind === 'subtitle')) clip.property = 'overlay.content'
  return next
}
function semanticInput(input) {
  const next = subtitleInput(input)
  delete next.operationId
  delete next.expectedRevision
  delete next.expectedAnimationRevision
  const sort = value => Array.isArray(value) ? value.map(sort) : plain(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sort(value[key])])) : value
  return JSON.stringify(sort(next))
}

function prepareRepair(submission, candidate, definitions, repairId) {
  const pending = pendingRepair(submission)
  if (!pending) throw Error('PLAN_REPAIR_UNSAFE: 没有可安全补齐的已确认后缀；结果不明必须先按原操作 ID 核对。')
  if (!candidate || candidate.steps !== undefined || !Array.isArray(candidate.operations))
    throw Error('PLAN_REPAIR_INPUT: 补齐使用 operations，沿用下发清单中未完成的逻辑 operationId；只需提交需修正的项。')
  const byId = new Map(pending.operations.map((step, index) => [step.operationId, { step, index }]))
  const corrections = new Map()
  let previousIndex = -1
  const outputs = new Map(pending.completed.map(item => [item.operationId, item.result]))
  const resolve = input => mapPlanReferences(input, (id, path) => outputs.has(id)
    ? readPlanReference(outputs.get(id), path) : { $ref: id, path })
  for (const supplied of candidate.operations) {
    const original = byId.get(supplied.operationId)
    if (!original || corrections.has(supplied.operationId) || original.index <= previousIndex ||
        supplied.capabilityId !== original.step.capabilityId || !plain(supplied.input))
      throw Error('PLAN_REPAIR_SCOPE: 只能按原顺序修正未完成项，不能包含已成功项、新增动作或更换能力。')
    const input = resolve(supplied.input)
    if (semanticInput(input) !== semanticInput(original.step.input))
      throw Error('PLAN_REPAIR_SCOPE: 只能修正参数表示和版本，不能更改已确认对象、文案、时间、点位或业务范围。')
    corrections.set(supplied.operationId, input)
    previousIndex = original.index
  }
  const wires = new Map(pending.operations.map(step => [step.operationId,
    step.operationId === pending.failedOperationId ? require('./sageflow-plan-compiler').operationId(repairId, step.operationId) : step.operationId]))
  const operations = pending.operations.map(step => {
    const input = mapPlanReferences(corrections.get(step.operationId) || step.input,
      (id, path) => ({ $ref: wires.get(id) || id, path }))
    const acceptsOperationId = schema => Boolean(schema?.properties?.operationId ||
      [...(schema?.anyOf || []), ...(schema?.oneOf || [])].some(acceptsOperationId))
    if (own(input, 'operationId') || acceptsOperationId(definitions?.get(step.capabilityId)?.inputSchema))
      input.operationId = wires.get(step.operationId)
    return { ...step, operationId: wires.get(step.operationId), input }
  })
  const plan = { planId: repairId, title: submission.plan.title, operations }
  validatePlanReferences(plan, definitions)
  require('./sageflow-plan-compiler').validateOperationInputs(operations, definitions)
  return { plan, completed: pending.completed, ids: Object.fromEntries(pending.operations.map(step => [wires.get(step.operationId), step.operationId])) }
}

function automaticRepair(submission) {
  const pending = pendingRepair(submission)
  if (!pending?.failedOperationId) return null
  const failed = pending.operations[0]
  const input = subtitleInput(failed.input)
  const issue = pending.issue
  if (issue?.code === 'REVISION_CONFLICT' && typeof issue.details?.actual === 'string' && own(input, 'expectedAnimationRevision'))
    input.expectedAnimationRevision = issue.details.actual
  if (JSON.stringify(input) === JSON.stringify(failed.input)) return null
  return { operations: [{ ...failed, input }] }
}

function mergeRepair(submission, attempt, result) {
  if (!Array.isArray(result?.results) || !Array.isArray(result.notStarted) ||
      result.results.length > attempt.plan.operations.length ||
      !result.results.every((item, index) => item.operationId === attempt.plan.operations[index]?.operationId &&
        (!item.capabilityId || item.capabilityId === attempt.plan.operations[index].capabilityId) &&
        (success(item) || index === result.results.length - 1)) ||
      JSON.stringify(result.notStarted) !== JSON.stringify(attempt.plan.operations.slice(result.results.length).map(step => step.operationId)))
    throw Error('PLAN_REPAIR_RECEIPT_INVALID: 补齐回执无法对账，禁止重发。')
  const results = [...attempt.completed, ...result.results.map(item => ({ ...item,
    operationId: attempt.ids[item.operationId],
    ...(attempt.ids[item.operationId] !== item.operationId ? { wireOperationId: item.operationId } : {}) }))]
  const notStarted = result.notStarted.map(id => attempt.ids[id])
  const status = result.status === 'rejected' ? 'rejected'
    : result.status === 'uncertain' || results.some(item => item.status === 'uncertain') ? 'uncertain'
    : results.length === submission.plan.operations.length && results.every(success) && !notStarted.length ? 'succeeded'
      : results.some(success) ? 'partial' : 'failed'
  return { ...result, status, planId: submission.plan.planId, results, notStarted,
    stepTimings: [...(submission.result?.stepTimings || []), ...(result.stepTimings || []).map(item => ({ ...item,
      operationId: attempt.ids[item.operationId] || item.operationId }))] }
}

function reconcileRepair(submission, snapshot) {
  const result = submission?.result, plan = submission?.plan
  if (!submission?.approved || !plan || result?.status === 'rejected' || !Array.isArray(result?.results) || !Array.isArray(result.notStarted)) return result
  const wireId = snapshot?.operationId
  const logicalId = submission.activeAttempt?.ids?.[wireId] ||
    result.results.find(item => (item.wireOperationId || item.operationId) === wireId)?.operationId || wireId
  const index = plan.operations.findIndex(step => step.operationId === logicalId)
  if (index < 0 || index > result.results.length || (index < result.results.length &&
      (index !== result.results.length - 1 || success(result.results[index])))) return result
  const observed = snapshot?.result
  if (observed?.operationId !== wireId || (snapshot.capabilityId && snapshot.capabilityId !== observed.capabilityId) ||
      observed.capabilityId !== plan.operations[index]?.capabilityId ||
      !['succeeded', 'replayed', 'failed', 'rejected', 'uncertain'].includes(observed.status)) return result
  const results = [...result.results.slice(0, index), { ...observed, operationId: logicalId,
    ...(wireId !== logicalId ? { wireOperationId: wireId } : {}) }]
  // A terminal failed operation stops the host's strict sequential plan. A
  // successful prefix alone cannot prove that the remaining plan never started.
  const terminal = ['failed', 'rejected'].includes(observed.status)
  const notStarted = terminal ? plan.operations.slice(index + 1).map(step => step.operationId) : result.notStarted
  const complete = results.length === plan.operations.length && results.every(success)
  const knownSuffix = JSON.stringify(notStarted) === JSON.stringify(plan.operations.slice(results.length).map(step => step.operationId))
  return { ...result, results, notStarted: complete ? [] : notStarted, status: complete ? 'succeeded'
    : observed.status === 'uncertain' || !knownSuffix ? 'uncertain' : results.some(success) ? 'partial' : 'failed' }
}

module.exports = { safeFailure, pendingRepair, prepareRepair, mergeRepair, automaticRepair, reconcileRepair }
