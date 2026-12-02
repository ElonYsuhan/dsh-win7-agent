'use strict'
const assert = require('assert/strict')
const { assembledPlan, validatePlanReferences } = require('../src/main/flow/sageflow-planning')
const { planResult } = require('../src/main/flow/sageflow-plan-result')
const { assertProposalActions, assertGroundedOperations } = require('../src/main/flow/sageflow-plan-compiler')
const { assertSurface } = require('../src/main/contracts/generative-ui')
const { currentProposal } = require('../src/main/flow/sageflow-planning')
const property = type => ({ type })
const input = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
const id = property('string'), revision = property('integer')
const entity = { type: 'object', properties: { id, revision }, additionalProperties: false }
const output = fields => ({ type: 'object', properties: fields, additionalProperties: false })
const motionFields = { operationId: id, target: id, kind: { enum: ['translate', 'path'] }, points: property('array'), from: property('object'), to: property('object'), expectedAnimationRevision: id }
const definitions = [
  ['project.create', input({ operationId: id, name: id }, ['operationId', 'name']), output({ id })],
  ['app.navigate', input({ operationId: id, destination: id, projectId: id }, ['destination', 'projectId']), output({ navigated: property('boolean') })],
  ['entity.create', input({ operationId: id, resourceId: id, point: property('object') }, ['operationId', 'resourceId', 'point']), output({ entity })],
  ['entity.update', input({ operationId: id, id, expectedRevision: revision, patch: property('object') }, ['id', 'expectedRevision', 'patch']), output({ entity })],
  ['entity.get', input({ id }, ['id']), output({ entity })],
  ['animation.get', input({ includeFrame: property('boolean'), limit: property('integer') }), output({ animationRevision: id })],
  ['animation.preset.add', { anyOf: [input(motionFields, ['operationId', 'target', 'kind']),
    input({ operationId: id, target: id, kind: { const: 'state' }, color: id, expectedAnimationRevision: id }, ['operationId', 'target', 'kind'])],
    'x-hesyn-actions': [{ id: 'preset:path', label: '路径动画', input: { kind: 'path' } },
      { id: 'preset:translate', label: '平移动画', input: { kind: 'translate' } },
      { id: 'preset:state', label: '状态标识', input: { kind: 'state' } }] }, output({ trackId: id, clipId: id, animationRevision: id })],
  ['business.copy', input({ from: id }, ['from']), output({ id })],
  ['animation.clip.add', input({ operationId: id, clip: property('object') }), output({ clipId: id, animationRevision: id })],
  ['animation.project.save', input({ operationId: id, expectedAnimationRevision: id }, ['operationId', 'expectedAnimationRevision']), output({ saved: property('boolean'), animationRevision: id })]
].map(([id, inputSchema, outputSchema]) => ({ id, title: id, permission: id.endsWith('.get') ? 'read' : 'write', inputSchema, outputSchema }))
const host = { capabilityDefinitions: new Map(definitions.map(item => [item.id, item])) }
const pieces = [
  '## 场景意图与范围\n普通教学。\n\n## 对象部署表\n| 对象 | 点位 |\n| --- | --- |\n| 标记 | 原位 |\n',
  '## 阶段与动作表\n| 阶段 | 动作 |\n| --- | --- |\n| 一 | 保持 |\n\n## 字幕轨道表\n| 字幕 | 时间 |\n| --- | --- |\n| 无 | 无 |\n\n## 镜头轨道表\n| 镜头 | 时间 |\n| --- | --- |\n| 原位 | 全程 |'
]
const { proposalProblem } = require('../src/main/flow/sageflow-planning')
const defaultProposal = pieces.join('\n').split('\n## 镜头轨道表')[0]
assert.equal(proposalProblem('complex', defaultProposal), '', 'default L3 needs the subtitle table, without a camera table')
assert(proposalProblem('complex', defaultProposal.split('\n## 字幕轨道表')[0]).includes('字幕轨道表'))
assert.equal(proposalProblem('complex', pieces.join('\n')), '', 'explicit camera planning remains supported')
const entry = require('../src/main/service/sageflow-work-entry').loadWorkEntry()
assert.equal(entry.select('这份场景按三个阶段推进，需要字幕', {}, false).mode, 'complex')
assert(entry.prompt('complex', 'full', true).includes('默认保留当前相机视角，不创建镜头轨道'))
assert(entry.prompt('complex', 'full', true).includes('默认必须为阶段说明安排字幕'))
assert.equal(currentProposal({ messages: [{ role: 'user', content: '制作教学场景' },
  { role: 'assistant', content: pieces[0], finishReason: 'length' },
  { role: 'assistant', content: pieces[1] }] }, null, 'complex'), pieces.join('\n'))
const args = { planId: 'generic-demo', title: '标记路径演示', steps: [
  { key: 'project', use: 'project.create', params: { name: '标记演示' } },
  { use: 'app.navigate', params: { destination: 'scene', projectId: { from: 'project' } } },
  { key: 'marker', use: 'entity.create', params: { resourceId: 'verified-marker', point: { lon: 0, lat: 0 } } },
  { use: 'entity.update', params: { id: { from: 'marker' }, patch: { name: '提示标记' } } },
  { use: 'preset:path', params: { target: { from: 'marker' }, points: [{ lon: 0, lat: 0 }, { lon: 1, lat: 0 }] } }
] }
const compiled = assembledPlan(host, args)
assert.deepEqual(compiled.operations.map(item => item.capabilityId), ['project.create', 'app.navigate', 'entity.create', 'entity.update', 'animation.get', 'animation.preset.add', 'animation.project.save'])
assert.equal(new Set(compiled.operations.map(item => item.operationId)).size, 7)
assert.deepEqual(assembledPlan(host, args), compiled, 'compilation must be deterministic')
assert.notEqual(assembledPlan({ ...host, planCompilationScope: 'another-user-request' }, args).operations[0].operationId, compiled.operations[0].operationId, 'same model plan ID in another task must not collide')
assert.equal(compiled.operations[3].input.expectedRevision.$ref, compiled.operations[2].operationId)
assert.equal(compiled.operations[5].input.expectedAnimationRevision.$ref, compiled.operations[4].operationId)
assert.equal(compiled.operations[6].input.expectedAnimationRevision.$ref, compiled.operations[5].operationId)
assert.equal(compiled.operations[5].summary, '路径动画')
validatePlanReferences(compiled, host.capabilityDefinitions)
const stage = { ...args, action: 'stage', steps: args.steps.slice(0, 4) }
const stagedPlan = assembledPlan(host, stage)
assert.equal(stagedPlan.operations.length, 4)
const rest = assembledPlan({ ...host, stagedPlan }, { ...args, steps: args.steps.slice(4) })
assert.equal(rest.operations.length, 7)
const compact = (steps) => assembledPlan(host, { planId: 'errors', title: '错误验证', steps })
const caption = (property, value) => [{ use: 'animation.clip.add', params: { clip: {
  property, startUs: 0, durationUs: 3000000, keyframes: [{ timeUs: 0, value, interpolation: 'step' }]
} } }]
assert.doesNotThrow(() => compact(caption('subtitle.text', '阶段讲解')))
assert.doesNotThrow(() => compact(caption('overlay.content', { kind: 'subtitle', text: '阶段讲解', x: 40, y: 65, width: 20, height: 5 })))
for (const value of ['错误裸字符串', { kind: 'subtitle', text: '缺少布局' },
  { kind: 'subtitle', text: '百分号错误', x: 0, y: 0, width: '100%', height: 10 },
  { kind: 'subtitle', text: '越界', x: 90, y: 0, width: 20, height: 10 }])
  assert.throws(() => compact(caption('overlay.content', value)), /PLAN_INPUT_INVALID.*overlay.content/)
assert.throws(() => compact(caption('subtitle.text', { text: '不是字符串' })), /PLAN_INPUT_INVALID.*subtitle.text/)
assert.throws(() => assertGroundedOperations([{ capabilityId: 'animation.clip.add', input: {
  clip: { property: 'overlay.content', keyframes: [{ value: { kind: 'subtitle', text: '已知坐标无效', x: -1, y: 90, width: { $ref: 'earlier', path: ['width'] }, height: 20 } }] }
} }], new Map()), /PLAN_INPUT_INVALID/, 'legacy operations must also reject known invalid subtitle coordinates before dispatch')
const startPoint = { lon: 0, lat: 0, alt: 0 }, endPoint = { lon: 1, lat: 0, alt: 0 }
for (const params of [{ from: startPoint, target: 'marker', to: endPoint }, { target: 'marker', to: endPoint, from: startPoint }]) {
  const motion = compact([{ use: 'preset:translate', params }]).operations.find(step => step.capabilityId === 'animation.preset.add')
  assert.deepEqual(motion.input.from, startPoint, 'a business from coordinate must survive without rewriting or omission')
  assert.deepEqual(motion.input.to, endPoint)
}
assert.equal(compact([{ use: 'business.copy', params: { from: 'ordinary-source' } }]).operations[0].input.from, 'ordinary-source')
assert.doesNotThrow(() => compact([{ use: 'preset:state', params: { target: 'marker', color: '#ff0000' } }]))
assert.throws(() => compact([{ key: 'badge', use: 'preset:state', params: { target: 'marker', color: '#ff0000', text: 'unsupported' } }]), error =>
  error.message.includes('步骤 1 [badge]') && error.message.includes('params.text') && !error.message.includes('params.color'))
assert.throws(() => compact([{ key: 'one', use: 'project.create', params: {} }, { key: 'two', use: 'entity.create', params: {} }]), error =>
  error.message.includes('步骤 1 [one]') && error.message.includes('步骤 2 [two]') && error.message.includes('当前段尚未暂存或执行'))
const { hostSummary } = require('../src/main/service/host-context-summary')
const published = hostSummary({ capabilities: definitions }, { hostPlan: true, hostPlanApproval: true }, 'complex')
assert.deepEqual(published.planningContracts.find(item => item.id === 'animation.preset.add').inputSchema.anyOf, definitions.find(item => item.id === 'animation.preset.add').inputSchema.anyOf)
assert.equal(published.capabilityCatalog.length, definitions.length)
assert.equal(hostSummary({ capabilities: definitions }, { hostPlan: true, hostPlanApproval: true }, 'simple').planningContracts, undefined, 'L1 must not pay the planning contract prompt cost')
assert.throws(() => compact([{ use: 'animation.imaginary', params: {} }]), /PLAN_CAPABILITY_UNKNOWN/)
assert.throws(() => compact([{ use: 'preset:imaginary', params: {} }]), /PLAN_CAPABILITY_UNKNOWN/)
assert.throws(() => compact([{ use: 'preset:path', params: { target: 'marker', kind: 'translate' } }]), /PLAN_ACTION_CONFLICT/)
assert.throws(() => compact([{ use: 'animation.clip.add', params: { clip: { property: 'entity.position' } } }]), /PLAN_ACTION_NOT_GROUNDED/)
assert.throws(() => assertProposalActions('| 标记 | 关键帧位移 |', host.capabilityDefinitions), /PLAN_ACTION_NOT_GROUNDED/)
assert.doesNotThrow(() => assertProposalActions('| 标记 | 路径动画 |', host.capabilityDefinitions))
assert.throws(() => compact([{ use: 'preset:path', params: { target: { from: 'future' } } }]), /PLAN_REFERENCE_INVALID/)
assert.throws(() => compact([{ use: 'entity.create', params: { point: {}, resourceId: 'verified', operationId: 'model-id' } }]), /PLAN_STEPS_INVALID/)
assert.throws(() => compact([{ use: 'project.create', params: {} }]), /PLAN_INPUT_REQUIRED/)
assert.throws(() => compact([{ use: 'entity.create', params: { resourceId: 'verified', point: {}, unknown: true } }]), /PLAN_INPUT_INVALID/)
const existing = compact([{ use: 'entity.update', params: { id: 'existing-marker', patch: { name: '修改' } } }])
assert.deepEqual(existing.operations.map(item => item.capabilityId), ['entity.get', 'entity.update'])
const submission = { approved: true, plan: compiled, startedAt: 1000, finishedAt: 1234,
  result: { status: 'succeeded', planId: compiled.planId, notStarted: [], results: compiled.operations.map(item => ({ ...item, status: 'succeeded', result: item.capabilityId.endsWith('.save') ? { saved: true } : {} })) } }
const card = planResult(submission, 'turn-one')
assertSurface(card.surface)
assert(card.text.includes('7 项操作'));assert(card.text.includes('已保存'))
for (const result of [{ ...submission.result, status: 'partial' }, { ...submission.result, notStarted: ['missing'] }, { ...submission.result, navigationContextReady: false }, { ...submission.result, results: submission.result.results.slice(1) }, { ...submission.result, results: [...submission.result.results].reverse() }]) assert.equal(planResult({ ...submission, result }, 'turn-one'), null)
assert.equal(planResult({ ...submission, approved: false }, 'turn-one'), null)
console.log('sageflow plan compiler smoke: passed (grounded actions, stable IDs, references, revisions, save, staging and receipt-only terminal card)')
require('./sageflow-plan-repair-smoke')
