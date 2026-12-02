'use strict'

// Pure approved-plan recovery tests; no network, model or business effects.
const assert = require('assert/strict')
const { pendingRepair, prepareRepair, mergeRepair, reconcileRepair } = require('../src/main/flow/sageflow-plan-repair')
const clone = value => JSON.parse(JSON.stringify(value))
const ref = (id, ...path) => ({ $ref: id, path })
const schema = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })
const string = { type: 'string' }
const definitions = new Map([
  ['animation.track.create', { id: 'animation.track.create', permission: 'write',
    inputSchema: schema({ operationId: string, kind: string, name: string }),
    outputSchema: schema({ trackId: string, animationRevision: string }) }],
  ['animation.clip.add', { id: 'animation.clip.add', permission: 'write',
    inputSchema: schema({ operationId: string, trackId: string, expectedAnimationRevision: string, clip: { type: 'object' } }),
    outputSchema: schema({ clipId: string, animationRevision: string }) }],
  ['animation.project.save', { id: 'animation.project.save', permission: 'write',
    inputSchema: schema({ operationId: string, expectedAnimationRevision: string }),
    outputSchema: schema({ saved: { type: 'boolean' }, animationRevision: string }) }]
])

function fixture() {
  const operations = [
    { operationId: 'track', capabilityId: 'animation.track.create', summary: '创建讲解字幕轨', input: {
      operationId: 'track', kind: 'subtitle', name: '阶段讲解'
    } },
    { operationId: 'caption', capabilityId: 'animation.clip.add', summary: '显示原方案字幕，0–3 秒', input: {
      operationId: 'caption', trackId: ref('track', 'trackId'), expectedAnimationRevision: ref('track', 'animationRevision'),
      clip: { property: 'overlay.content', startUs: 0, durationUs: 3000000,
        keyframes: [{ timeUs: 0, value: { kind: 'subtitle', text: '阶段讲解' }, interpolation: 'step' }] }
    } },
    { operationId: 'save', capabilityId: 'animation.project.save', summary: '保存原方案', input: {
      operationId: 'save', expectedAnimationRevision: ref('caption', 'animationRevision')
    } }
  ]
  return { approved: true, plan: { planId: 'approved-plan', title: '普通设备教学', operations }, result: {
    status: 'partial', planId: 'approved-plan', results: [
      { operationId: 'track', capabilityId: 'animation.track.create', status: 'succeeded', result: {
        trackId: 'real-track', animationRevision: 'revision-1'
      } },
      { operationId: 'caption', capabilityId: 'animation.clip.add', status: 'failed', error: {
        code: 'INVALID_REQUEST', message: 'clip.keyframes: value 格式错误',
        details: { sideEffects: 'none', executionPhase: 'validation' }
      } }
    ], notStarted: ['save']
  } }
}

function corrected(submission) {
  const step = clone(submission.plan.operations[1])
  step.input.trackId = 'real-track'
  step.input.expectedAnimationRevision = 'revision-current'
  step.input.clip.property = 'subtitle.text'
  step.input.clip.keyframes[0].value = '阶段讲解'
  return { planId: 'model-repair-name', title: submission.plan.title, operations: [step] }
}
function unsafeFailure(submission, code, status = 'failed') {
  const copy = clone(submission)
  copy.result.results[1] = { ...copy.result.results[1], status, error: { code, message: '未证实无副作用' } }
  if (status === 'uncertain') copy.result.status = 'uncertain'
  return copy
}
function assertRejected(action, label) { assert.throws(action, undefined, label) }
function assertNotComplete(action, label) {
  let value
  try { value = action() } catch (_) { return }
  assert.notEqual(value?.status, 'succeeded', label)
}

const submission = fixture(), before = clone(submission)
const pending = pendingRepair(submission)
assert(pending, 'a definite parameter failure is recoverable under the original approval')
assert.deepEqual(pending.completed.map(item => item.operationId), ['track'])
assert.deepEqual(pending.operations.map(item => item.operationId), ['caption', 'save'])
assert.equal(pending.failedOperationId, 'caption')

const attempt = prepareRepair(submission, corrected(submission), definitions, 'repair-one')
assert.deepEqual(submission, before, 'preparing recovery must not rewrite the approved manifest or receipts')
assert.equal(attempt.plan.planId, 'repair-one')
assert.equal(attempt.plan.operations.length, 2, 'untouched pending suffix is filled from the approved plan')
assert(!attempt.plan.operations.some(step => step.operationId === 'track'), 'successful steps are never dispatched again')
const captionWire = attempt.plan.operations[0].operationId
assert.notEqual(captionWire, 'caption', 'a failed host operation needs a new wire ID')
assert.equal(attempt.plan.operations[1].operationId, 'save', 'an unstarted operation keeps its original ID')
assert.equal(attempt.ids[captionWire], 'caption')
assert.equal(attempt.ids.save, 'save')
assert.equal(attempt.plan.operations[0].input.operationId, captionWire)
assert.equal(attempt.plan.operations[0].input.trackId, 'real-track', 'references to completed outputs resolve from actual receipts')
assert.equal(attempt.plan.operations[0].input.expectedAnimationRevision, 'revision-current')
assert.equal(attempt.plan.operations[0].input.clip.property, 'subtitle.text')
assert.equal(attempt.plan.operations[0].input.clip.keyframes[0].value, '阶段讲解')
assert.deepEqual(attempt.plan.operations[1].input.expectedAnimationRevision, ref(captionWire, 'animationRevision'), 'later references follow the new failed-operation wire ID')
assert.deepEqual(attempt.completed.map(item => item.operationId), ['track'])
console.log('PASS approved suffix: real receipts, equivalent subtitle format, fresh failed wire ID and untouched later IDs')

for (const [label, change] of [
  ['successful operation replay', candidate => candidate.operations.unshift(clone(submission.plan.operations[0]))],
  ['new operation', candidate => candidate.operations.push({ ...clone(submission.plan.operations[2]), operationId: 'unapproved-save' })],
  ['capability substitution', candidate => { candidate.operations[0].capabilityId = 'entity.delete' }],
  ['changed target', candidate => { candidate.operations[0].input.trackId = 'another-track' }],
  ['changed text', candidate => { candidate.operations[0].input.clip.keyframes[0].value = '未经确认的新文案' }],
  ['changed timing', candidate => { candidate.operations[0].input.clip.durationUs = 9000000 }],
  ['duplicate logical ID', candidate => candidate.operations.push(clone(candidate.operations[0]))],
  ['reordered pending suffix', candidate => { candidate.operations = [clone(submission.plan.operations[2]), candidate.operations[0]] }]
]) {
  const candidate = corrected(submission); change(candidate)
  assertRejected(() => prepareRepair(submission, candidate, definitions, 'bad-repair'), label)
}
const explicitLayout = fixture()
explicitLayout.plan.operations[1].input.clip.keyframes[0].value = { kind: 'subtitle', text: '阶段讲解', x: 0, y: 0, width: 100, height: 10 }
assertRejected(() => prepareRepair(explicitLayout, corrected(explicitLayout), definitions, 'layout-loss'), 'legacy conversion cannot discard a confirmed explicit layout')
console.log('PASS repair scope: no new actions, replay, reordered effects or changed object/content/timing/layout')

for (const unsafe of [
  unsafeFailure(submission, 'RESULT_UNKNOWN', 'uncertain'),
  unsafeFailure(submission, 'PERSISTENCE_FAILED'),
  unsafeFailure(submission, 'INTERNAL_ERROR'),
  unsafeFailure(submission, 'INVALID_REQUEST'),
  unsafeFailure(submission, 'PERMISSION_DENIED', 'rejected'),
  { ...clone(submission), approved: false },
  { ...clone(submission), result: { ...clone(submission.result), notStarted: [] } },
  { ...clone(submission), result: { ...clone(submission.result), navigationContextReady: false } }
]) assert.equal(pendingRepair(unsafe), null, 'uncertainty, revoked scope and inconsistent evidence must not authorize replay')
const unmarkedValidationMessage = unsafeFailure(submission, 'INVALID_REQUEST')
unmarkedValidationMessage.result.results[1].error.message = '参数不符合能力协议'
assert.equal(pendingRepair(unmarkedValidationMessage), null, 'parameter-error wording alone is not proof that no effects occurred')
const conflict = unsafeFailure(submission, 'REVISION_CONFLICT', 'rejected')
conflict.result.results[1].error.details = { expected: 'revision-1', actual: 'revision-current' }
assert(pendingRepair(conflict), 'a pre-write revision conflict may be repaired with current revision evidence')
const unmarkedConflict = unsafeFailure(submission, 'REVISION_CONFLICT', 'rejected')
assert.equal(pendingRepair(unmarkedConflict), null, 'a revision error without the real expected/actual evidence is not a safe retry proof')
const genericConflict = clone(conflict)
genericConflict.plan.operations[1].capabilityId = 'entity.update'
genericConflict.result.results[1].capabilityId = 'entity.update'
assert.equal(pendingRepair(genericConflict), null, 'an unrelated capability cannot inherit the animation pre-write revision guarantee')
const subtitleValidation = unsafeFailure(submission, 'INTERNAL_ERROR')
subtitleValidation.result.results[1].error.message = '关键帧 caption-key 的属性值类型不匹配：overlay.content'
assert(pendingRepair(subtitleValidation), 'the exact animation clip validation error is proven to occur before applying the draft')
const explicitNoEffects = unsafeFailure(submission, 'INVALID_REQUEST')
explicitNoEffects.result.results[1].error.details = { sideEffects: 'none', executionPhase: 'validation' }
assert(pendingRepair(explicitNoEffects), 'the exact trusted pre-execution INVALID_REQUEST marker permits recovery')
const noEffectsWithoutPhase = unsafeFailure(submission, 'INVALID_REQUEST')
noEffectsWithoutPhase.result.results[1].error.details = { sideEffects: 'none' }
assert.equal(pendingRepair(noEffectsWithoutPhase), null, 'a side-effects marker without validation phase is not sufficient')
const wrongErrorCodeWithMarkers = unsafeFailure(submission, 'INTERNAL_ERROR')
wrongErrorCodeWithMarkers.result.results[1].error.details = { sideEffects: 'none', executionPhase: 'validation' }
assert.equal(pendingRepair(wrongErrorCodeWithMarkers), null, 'an unrelated error code cannot inherit the front-door validation proof')
console.log('PASS recovery eligibility: uncertain, persistence/internal failures and permission rejection never authorize blind replay')

const repairedResult = { status: 'succeeded', planId: attempt.plan.planId, results: [
  { operationId: captionWire, capabilityId: 'animation.clip.add', status: 'succeeded', result: { clipId: 'real-caption', animationRevision: 'revision-2' } },
  { operationId: 'save', capabilityId: 'animation.project.save', status: 'succeeded', result: { saved: true, animationRevision: 'revision-2' } }
], notStarted: [] }
const merged = mergeRepair(submission, attempt, repairedResult)
assert.equal(merged.status, 'succeeded')
assert.equal(merged.planId, submission.plan.planId)
assert.deepEqual(merged.results.map(item => item.operationId), ['track', 'caption', 'save'])
assert.equal(new Set(merged.results.map(item => item.operationId)).size, 3)
assert(merged.results.every(item => ['succeeded', 'replayed'].includes(item.status)))
assert.deepEqual(merged.notStarted, [])
assert.equal(pendingRepair({ ...submission, result: merged }), null, 'a complete plan must not expose a recovery suffix')
const failedAgain = { status: 'failed', planId: attempt.plan.planId, results: [{
  operationId: captionWire, capabilityId: 'animation.clip.add', status: 'failed', error: {
    code: 'INVALID_REQUEST', message: 'clip.keyframes: value 格式错误',
    details: { sideEffects: 'none', executionPhase: 'validation' }
  }
}], notStarted: ['save'] }
const incomplete = mergeRepair(submission, attempt, failedAgain)
assert.notEqual(incomplete.status, 'succeeded')
assert.deepEqual(incomplete.results.map(item => item.operationId), ['track', 'caption'])
assert.deepEqual(incomplete.notStarted, ['save'])
assert(pendingRepair({ ...submission, result: incomplete }))
assertNotComplete(() => mergeRepair(submission, attempt, { ...repairedResult, results: repairedResult.results.slice(0, 1), notStarted: ['save'] }), 'succeeded label alone cannot fabricate the missing final save')
assertNotComplete(() => mergeRepair(submission, attempt, { ...repairedResult, results: [...repairedResult.results].reverse() }), 'reordered host receipts cannot fabricate completion')
const cancelledRepair = mergeRepair(submission, attempt, {
  status: 'rejected', planId: attempt.plan.planId, results: [],
  notStarted: attempt.plan.operations.map(step => step.operationId)
})
assert.equal(cancelledRepair.status, 'rejected', 'cancelling the whole repair must preserve rejection rather than becoming a recoverable partial')
assert.deepEqual(cancelledRepair.results.map(item => item.operationId), ['track'], 'cancellation retains only the previously successful prefix')
assert.equal(pendingRepair({ ...submission, result: cancelledRepair }), null, 'a rejected repair must not authorize automatic continuation')
console.log('PASS receipt merge: logical IDs are unique and ordered; missing, failed or reordered steps never report completion')

const firstFailed = fixture()
firstFailed.plan.operations[1].input.clip.property = 'subtitle.text'
firstFailed.plan.operations[1].input.clip.keyframes[0].value = '阶段讲解'
firstFailed.result = { status: 'failed', planId: firstFailed.plan.planId, results: [{
  operationId: 'track', capabilityId: 'animation.track.create', status: 'failed', error: {
    code: 'INVALID_REQUEST', message: 'name: 字段格式错误',
    details: { sideEffects: 'none', executionPhase: 'validation' }
  }
}], notStarted: ['caption', 'save'] }
const firstPending = pendingRepair(firstFailed)
assert(firstPending, 'the first pre-write failure must recover even with zero successful operations')
assert.deepEqual(firstPending.completed, [])
assert.deepEqual(firstPending.operations.map(step => step.operationId), ['track', 'caption', 'save'])
const firstAttempt = prepareRepair(firstFailed, {
  planId: 'first-failure-repair', title: firstFailed.plan.title, operations: [clone(firstFailed.plan.operations[0])]
}, definitions, 'first-failure-wire-plan')
const trackWire = firstAttempt.plan.operations[0].operationId
assert.notEqual(trackWire, 'track')
assert.deepEqual(firstAttempt.completed, [])
assert.deepEqual(firstAttempt.plan.operations[1].input.trackId, ref(trackWire, 'trackId'))
const firstMerged = mergeRepair(firstFailed, firstAttempt, {
  status: 'succeeded', planId: firstAttempt.plan.planId, notStarted: [],
  results: firstAttempt.plan.operations.map(step => ({
    operationId: step.operationId, capabilityId: step.capabilityId, status: 'succeeded',
    result: step.capabilityId === 'animation.track.create' ? { trackId: 'actual-track', animationRevision: 'revision-1' }
      : step.capabilityId === 'animation.clip.add' ? { clipId: 'actual-caption', animationRevision: 'revision-2' }
        : { saved: true, animationRevision: 'revision-2' }
  }))
})
assert.equal(firstMerged.status, 'succeeded')
assert.deepEqual(firstMerged.results.map(item => item.operationId), ['track', 'caption', 'save'])
console.log('PASS first-step failure: zero-success manifest repairs and completes its full original suffix')

const uncertainFinal = { ...clone(submission), result: clone(merged) }
uncertainFinal.result.status = 'uncertain'
uncertainFinal.result.results[2] = {
  operationId: 'save', wireOperationId: 'save-uncertain-wire', capabilityId: 'animation.project.save',
  status: 'uncertain', error: { code: 'RESULT_UNKNOWN', message: '保存回执尚未确认' }
}
const uncertainBefore = clone(uncertainFinal)
const snapshot = { operationId: 'save-uncertain-wire', result: {
  operationId: 'save-uncertain-wire', capabilityId: 'animation.project.save', status: 'succeeded',
  result: { saved: true, animationRevision: 'revision-2' }
} }
const reconciled = reconcileRepair(uncertainFinal, snapshot)
assert.equal(reconciled.status, 'succeeded')
assert.deepEqual(reconciled.results.map(item => item.operationId), ['track', 'caption', 'save'])
assert.equal(reconciled.results[2].wireOperationId, 'save-uncertain-wire')
assert.equal(new Set(reconciled.results.map(item => item.operationId)).size, 3)
assert.deepEqual(uncertainFinal, uncertainBefore, 'read-only reconciliation must preserve the original evidence value')
for (const [label, modify] of [
  ['wrong outer wire ID', value => { value.operationId = 'forged-save' }],
  ['wrong receipt wire ID', value => { value.result.operationId = 'forged-save' }],
  ['wrong capability', value => { value.result.capabilityId = 'entity.delete' }]
]) {
  const forged = clone(snapshot); modify(forged)
  assert.deepEqual(reconcileRepair(uncertainFinal, forged), uncertainFinal.result, label + ' must not replace the uncertain receipt')
}
const persistedFailure = clone(snapshot)
persistedFailure.result.status = 'failed'
delete persistedFailure.result.result
persistedFailure.result.error = { code: 'PERSISTENCE_FAILED', message: '内存可能已变更，落盘失败' }
const reconciledFailure = reconcileRepair(uncertainFinal, persistedFailure)
assert.notEqual(reconciledFailure.status, 'succeeded')
assert.equal(pendingRepair({ ...uncertainFinal, result: reconciledFailure }), null, 'querying a persistence failure does not prove the operation can be replayed')
console.log('PASS uncertain reconciliation: only matching real wire/capability receipts complete the plan; persistence failure never authorizes replay')
console.log('sageflow plan repair smoke: passed')
