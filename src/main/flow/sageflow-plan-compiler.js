'use strict'

// Pure compilation: business choices come from the caller and registered host
// contracts. Only mechanical IDs, result references and revision reads are added.
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key)
const plain = value => value && typeof value === 'object' && !Array.isArray(value)
function operationId(planId, key) {
  let hash = 14695981039346656037n
  for (const char of planId + '\0' + key) hash = BigInt.asUintN(64, (hash ^ BigInt(char.codePointAt(0))) * 1099511628211n)
  return 'compiled-' + hash.toString(16).padStart(16, '0')
}
function actionCatalog(definitions) {
  const actions = new Map()
  for (const descriptor of definitions?.values() || []) {
    for (const action of descriptor.inputSchema?.['x-hesyn-actions'] || []) {
      if (!plain(action) || typeof action.id !== 'string' || typeof action.label !== 'string' || !plain(action.input)) continue
      if (actions.has(action.id)) throw Error('PLAN_ACTION_AMBIGUOUS: ' + action.id)
      actions.set(action.id, { ...action, capabilityId: descriptor.id })
    }
  }
  return actions
}
function hasField(schema, field) { return Boolean(schema?.properties?.[field] || [...(schema?.anyOf || []), ...(schema?.oneOf || [])].some(item => hasField(item, field))) }
function resultHas(schema, fields) {
  for (const field of fields) { schema = schema?.properties?.[field]; if (!schema) return false }
  return true
}
function defaultField(descriptor) {
  const known = { 'project.create': ['id'], 'entity.create': ['entity', 'id'], 'entity.get': ['entity', 'id'],
    'entity.update': ['entity', 'id'], 'animation.track.create': ['trackId'], 'animation.clip.add': ['clipId'],
    'animation.preset.add': ['trackId'] }[descriptor?.id]
  if (known && resultHas(descriptor.outputSchema, known)) return known
  const candidates = [['id'], ['entity', 'id'], ['trackId'], ['clipId']]
  const matches = candidates.filter(fields => resultHas(descriptor?.outputSchema, fields))
  return matches.length === 1 ? matches[0] : undefined
}
function inputBranches(schema, value) {
  const branches = schema?.anyOf || schema?.oneOf
  if (!branches || !plain(value)) return branches
  // Select the real discriminator branch before reporting parameter errors.
  // Otherwise a valid equipment field was reported as an unknown motion field.
  const discriminated = branches.filter(branch => Object.entries(branch.properties || {}).every(([key, field]) => {
    if (!own(value, key) || plain(value[key])) return true
    if (own(field, 'const')) return value[key] === field.const
    if (field.enum) return field.enum.includes(value[key])
    return true
  }))
  return discriminated.length ? discriminated : branches
}
function validateInput(schema, value, path = 'params') {
  if (plain(value) && own(value, '$ref')) return
  if (!schema) return
  const branches = inputBranches(schema, value)
  if (branches) {
    const errors = []
    for (const branch of branches) {
      try { validateInput(branch, value, path); return } catch (error) { errors.push(error.message) }
    }
    throw Error(errors[0])
  }
  require('../contracts').assertArguments({ ...schema, properties: undefined, items: undefined, required: undefined, additionalProperties: true }, value, path)
  if (own(schema, 'const') && JSON.stringify(value) !== JSON.stringify(schema.const)) throw Error('PLAN_INPUT_INVALID: ' + path + ' 必须为 ' + JSON.stringify(schema.const))
  if (typeof value === 'number' && (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity) ||
      typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum || typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum)) throw Error('PLAN_INPUT_INVALID: ' + path + ' 超出宿主范围')
  if (typeof value === 'string' && (value.length < (schema.minLength || 0) || value.length > (schema.maxLength ?? Infinity))) throw Error('PLAN_INPUT_INVALID: ' + path + ' 长度不符合宿主合同')
  if (Array.isArray(value) && (value.length < (schema.minItems || 0) || value.length > (schema.maxItems ?? Infinity))) throw Error('PLAN_INPUT_INVALID: ' + path + ' 数量不符合宿主合同')
  if (plain(value)) {
    for (const key of schema.required || []) if (!own(value, key)) throw Error('PLAN_INPUT_REQUIRED: ' + path + '.' + key)
    for (const [key, child] of Object.entries(value)) {
      if (schema.additionalProperties === false && !own(schema.properties || {}, key)) throw Error('PLAN_INPUT_INVALID: ' + path + '.' + key + ' 不在当前动作合同中；可用字段：' + Object.keys(schema.properties || {}).join('、'))
      validateInput(schema.properties?.[key], child, path + '.' + key)
    }
  }
  if (Array.isArray(value)) value.forEach((child, index) => validateInput(schema.items, child, path + '[' + index + ']'))
}
function assertSubtitleClip(input) {
  const clip = input?.clip
  if (!['subtitle.text', 'overlay.content'].includes(clip?.property)) return
  const reference = value => plain(value) && own(value, '$ref')
  for (const [index, keyframe] of (clip.keyframes || []).entries()) {
    const value = keyframe.value
    if (reference(value)) continue
    if (clip.property === 'subtitle.text') {
      if (typeof value !== 'string') throw Error('PLAN_INPUT_INVALID: subtitle.text 第 ' + (index + 1) + ' 个关键帧的 value 必须是字幕字符串；当前清单尚未执行。')
      continue
    }
    // Match the existing animation-protocol overlay.content contract. Images
    // retain their own host validation; this guard covers the subtitle case.
    if (value?.kind === 'image') continue
    const layout = ['x', 'y', 'width', 'height']
    const valid = plain(value) && value.kind === 'subtitle' &&
      (typeof value.text === 'string' || reference(value.text)) &&
      layout.every(key => (typeof value[key] === 'number' && Number.isFinite(value[key])) || reference(value[key]))
    const negative = valid && ['x', 'y'].some(key => typeof value[key] === 'number' && value[key] < 0)
    const emptySize = valid && ['width', 'height'].some(key => typeof value[key] === 'number' && value[key] <= 0)
    const overflow = valid && [['x', 'width'], ['y', 'height']].some(([origin, size]) =>
      typeof value[origin] === 'number' && typeof value[size] === 'number' && value[origin] + value[size] > 100)
    if (!valid || negative || emptySize || overflow)
      throw Error('PLAN_INPUT_INVALID: overlay.content 字幕第 ' + (index + 1) + ' 个关键帧需要完整的 {kind:"subtitle",text,x,y,width,height}；布局为数值百分比且在画面范围内。默认字幕可用 subtitle.text 字符串入口。当前清单尚未执行。')
  }
}
function assertGroundedOperations(operations, definitions) {
  const actions = actionCatalog(definitions)
  for (const step of operations) {
    const input = step.input || {}
    if (step.capabilityId === 'animation.clip.add') assertSubtitleClip(input)
    if (!actions.size) continue // Older hosts have no product action catalog.
    if (step.capabilityId === 'animation.clip.add' && input.clip?.property === 'entity.position')
      throw Error('PLAN_ACTION_NOT_GROUNDED: entity.position 是底层属性，不是“关键帧位移”动作。新建运动请按现有目录选择平移动画 preset:translate 或路径动画 preset:path，核实参数后重新准备清单。尚未执行。')
    const supported = [...actions.values()].filter(action => action.capabilityId === step.capabilityId)
    if (supported.length && !supported.some(action => Object.entries(action.input).every(([key, value]) => input[key] === value)))
      throw Error('PLAN_ACTION_NOT_GROUNDED: ' + step.capabilityId + ' 必须选择宿主现有动作及准确参数，不能虚构动作名称或模式。')
  }
}
function assertProposalActions(proposal, definitions) {
  const actions = actionCatalog(definitions)
  if (actions.size && ![...actions.values()].some(action => action.label === '关键帧位移') &&
      /^\|[^\n]*关键帧位移[^\n]*\|\s*$/mu.test(String(proposal)))
    throw Error('PLAN_ACTION_NOT_GROUNDED: 方案表中出现未登记的“关键帧位移”。请用现有动画目录的准确名称和对应动作，尚未执行。')
}
function compileSteps(host, args, previous) {
  if (!Array.isArray(args.steps) || !args.steps.length || args.operations !== undefined) throw Error('PLAN_STEPS_INVALID: steps 与 operations 二选一，且不能为空')
  const definitions = host?.capabilityDefinitions
  const scopeId = args.planId + '\0' + (host?.planCompilationScope || '')
  const actions = actionCatalog(definitions)
  const compiled = [...previous]
  const byId = new Map(compiled.map(step => [step.operationId, step]))
  let animationSource, animationDirty = false
  const entities = new Map()
  const ref = (id, path) => ({ $ref: id, path })
  function remember(step) {
    const descriptor = definitions?.get(step.capabilityId)
    if (step.capabilityId === 'app.navigate') { animationSource = undefined; entities.clear(); animationDirty = false }
    // Entity writes can update animation bindings/prune tracks in the host.
    // No revision is guessed across that boundary; the next edit reads it afresh.
    if (step.capabilityId.startsWith('entity.') && descriptor?.permission !== 'read') animationSource = undefined
    if (step.capabilityId.startsWith('animation.')) {
      animationSource = resultHas(descriptor?.outputSchema, ['animationRevision']) ? step.operationId : undefined
      if (descriptor?.permission !== 'read' && step.capabilityId !== 'animation.playback') animationDirty = step.capabilityId !== 'animation.project.save'
    }
    if (resultHas(descriptor?.outputSchema, ['entity', 'revision'])) {
      const identity = step.capabilityId === 'entity.create' ? ref(step.operationId, ['entity', 'id']) : step.input.id
      entities.set(JSON.stringify(identity), step.operationId)
    }
    if (step.capabilityId === 'entity.delete') entities.delete(JSON.stringify(step.input.id))
  }
  previous.forEach(remember)
  function add(id, capabilityId, input, note) {
    const descriptor = definitions?.get(capabilityId)
    if (!descriptor) throw Error('PLAN_CAPABILITY_UNKNOWN: 未登记的能力 ' + capabilityId)
    if (hasField(descriptor.inputSchema, 'operationId')) {
      if (input.operationId !== undefined) throw Error('PLAN_STEPS_INVALID: operationId 由程序生成，无需填写')
      input = { ...input, operationId: id }
    }
    validateInput(descriptor.inputSchema, input)
    if (capabilityId === 'animation.clip.add') assertSubtitleClip(input)
    const step = { operationId: id, capabilityId, summary: (note || descriptor.title || capabilityId).slice(0, 240), input }
    const existing = byId.get(id)
    if (existing && JSON.stringify(existing) !== JSON.stringify(step)) throw Error('PLAN_OPERATION_CONFLICT: 已准备的步骤发生变化')
    if (!existing) { compiled.push(step); byId.set(id, step) }
    remember(step)
    return step
  }
  function animationRevision(id) {
    if (!animationSource) add(operationId(scopeId, id + ':revision'), 'animation.get', { includeFrame: false, limit: 1 })
    if (!animationSource) throw Error('PLAN_REVISION_UNAVAILABLE: animation.get 未声明真实版本字段')
    return ref(animationSource, ['animationRevision'])
  }
  function save(key) {
    if (!animationDirty) return
    const id = operationId(scopeId, key)
    add(id, 'animation.project.save', { expectedAnimationRevision: animationRevision(key) })
  }
  function references(value, schema, root = false) {
    if (Array.isArray(value)) return value.map(child => references(child, schema?.items))
    if (!plain(value)) return value
    // Only a standalone reference object is syntax. A business parameter named
    // from (for example the starting point of translate) remains ordinary data.
    const branches = inputBranches(schema, value)
    const current = branches?.length === 1 ? branches[0] : schema
    if (!root && !hasField(current, 'from') && own(value, 'from') && typeof value.from === 'string' &&
        Object.keys(value).every(key => ['from', 'field'].includes(key))) {
      const id = operationId(scopeId, 'step:' + value.from)
      const source = byId.get(id)
      if (!source) throw Error('PLAN_REFERENCE_INVALID: 尚无前序步骤 ' + value.from)
      const fields = value.field === undefined ? defaultField(definitions?.get(source.capabilityId)) : typeof value.field === 'string' ? value.field.split('.') : null
      if (!fields?.length || fields.some(field => !field || ['__proto__', 'prototype', 'constructor'].includes(field.toLowerCase())) || !resultHas(definitions?.get(source.capabilityId)?.outputSchema, fields))
        throw Error('PLAN_REFERENCE_INVALID: ' + value.from + ' 需要宿主已声明的准确结果字段')
      return ref(id, fields)
    }
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, references(child, current?.properties?.[key])]))
  }
  const keys = new Set()
  const problems = []
  for (const [index, step] of args.steps.entries()) {
    try {
    if (!plain(step) || typeof step.use !== 'string' || !plain(step.params) || Object.keys(step).some(key => !['key', 'use', 'params', 'note'].includes(key))) throw Error('PLAN_STEPS_INVALID: 每步需要 use、params，可选 key、note')
    const key = step.key ?? 'auto-' + (previous.length + index + 1)
    if (typeof key !== 'string' || !key || key.length > 64 || keys.has(key)) throw Error('PLAN_STEPS_INVALID: 步骤别名必须唯一')
    keys.add(key)
    const id = operationId(scopeId, 'step:' + key)
    const action = actions.get(step.use)
    const capabilityId = action?.capabilityId || step.use
    const descriptor = definitions?.get(capabilityId)
    if (!descriptor) throw Error('PLAN_CAPABILITY_UNKNOWN: 未登记的动作或能力 ' + step.use)
    let input = { ...step.params }
    for (const [field, fixed] of Object.entries(action?.input || {})) {
      if (input[field] !== undefined && input[field] !== fixed) throw Error('PLAN_ACTION_CONFLICT: ' + step.use + ' 的 ' + field + ' 与现有动作不一致')
      input[field] = fixed
    }
    input = references(input, descriptor.inputSchema, true)
    if (capabilityId === 'app.navigate') save('save-before:' + key)
    if (hasField(descriptor.inputSchema, 'expectedAnimationRevision') && input.expectedAnimationRevision === undefined) input.expectedAnimationRevision = animationRevision(key)
    if (hasField(descriptor.inputSchema, 'expectedRevision') && input.expectedRevision === undefined) {
      if (!input.id) throw Error('PLAN_INPUT_REQUIRED: ' + capabilityId + '.id')
      let source = entities.get(JSON.stringify(input.id))
      if (!source) {
        const read = add(operationId(scopeId, key + ':entity-revision'), 'entity.get', { id: input.id })
        source = read.operationId
      }
      if (!resultHas(definitions?.get(byId.get(source)?.capabilityId)?.outputSchema, ['entity', 'revision'])) throw Error('PLAN_REVISION_UNAVAILABLE: entity.get 未声明真实版本字段')
      input.expectedRevision = ref(source, ['entity', 'revision'])
    }
    const label = action?.label || descriptor.title || capabilityId
    add(id, capabilityId, input, label + (step.note ? '：' + step.note : ''))
    } catch (error) {
      problems.push('步骤 ' + (index + 1) + (step?.key ? ' [' + step.key + ']' : '') +
        (step?.use ? ' (' + step.use + ')' : '') + '：' + error.message)
    }
  }
  if (problems.length) throw Error('PLAN_COMPILE_FAILED: 当前段尚未暂存或执行，原已暂存 ' + previous.length + ' 项保留。一次修正以下问题后重提当前段，不重写已暂存段、不删减需求：\n' + problems.join('\n'))
  if (args.action !== 'stage') save('save-final')
  assertGroundedOperations(compiled, definitions)
  return compiled
}
function validateOperationInputs(operations, definitions) {
  for (const step of operations) validateInput(definitions?.get(step.capabilityId)?.inputSchema, step.input)
  assertGroundedOperations(operations, definitions)
}
module.exports = { compileSteps, operationId, actionCatalog, assertGroundedOperations, assertProposalActions, validateOperationInputs }
