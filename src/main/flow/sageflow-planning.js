'use strict'

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key)
function resultKey(value, key) {
  if (hasOwn(value, key)) return key
  const matches = Object.keys(value).filter(candidate => candidate.toLowerCase() === key.toLowerCase())
  return matches.length === 1 ? matches[0] : key
}

function referenceFields(schema, fields) {
  const props = schema?.properties
  const path = fields[0] === 'result' && props && !hasOwn(props, 'result') ? fields.slice(1) : fields
  return path.map(field => {
    const key = schema?.properties ? resultKey(schema.properties, field) : field
    schema = schema?.properties?.[key] || (schema?.type === 'array' && /^\d+$/u.test(key) ? schema.items : undefined)
    return key
  })
}

function needsScenePlan(operations) {
  const creates = operations.filter(step => step.capabilityId === 'entity.create').length
  const animation = operations.some(step => step.capabilityId.startsWith('animation.') && step.capabilityId !== 'animation.playback')
  return creates > 1 && animation
}

function proposalProblem(mode, text) {
  if (typeof text !== 'string' || !text.trim()) return '缺少执行前展示的方案正文'
  const table = /\n\|[^\n]+\|\r?\n\|[\s:|\-]+\|\r?\n\|[^\n]+\|/u
  if (mode !== 'complex') return table.test(text) ? '' : 'L2 方案需要列出改动对象与动作表'
  const sections = text.split(/\r?\n(?=#{1,6}\s)/u)
  /** @type {Array<[string, RegExp, boolean]>} */
  const requirements = [
    ['场景意图与范围', /意图|目标|范围/u, false],
    ['对象部署表', /(?:对象|装备|单元).*部署|部署(?:表|清单)/u, true],
    ['阶段与动作表', /阶段.*(?:动作|动画)|动作.*阶段/u, true],
    ['独立字幕轨道表', /字幕/u, true]
  ]
  const missing = requirements.filter(([, heading, needsTable]) => !sections.some(section =>
    heading.test(section.split(/\r?\n/u, 1)[0]) && (!needsTable || table.test(section))))
  return missing.length ? 'L3 方案缺少' + missing.map(([name]) => name).join('、') : ''
}

function isWorkProposal(mode, text) {
  if (proposalProblem(mode, text)) return false
  // A read-only answer may also contain a table. It must not start a write plan.
  return mode === 'complex' || /^#{1,6}\s+[^\n]*(?:部署表|动画绑定|改动方案|执行方案|操作方案|单元资产)/mu.test(text)
}

function currentProposal(agent, toolCallId, mode) {
  const messages = agent?.messages || []
  // A provider can split one proposal across several responses. Treat those
  // preserved fragments as one proposal, without asking it to print the tables again.
  if (mode) {
    const start = messages.map(message => message.role).lastIndexOf('user')
    let partial = ''
    for (const message of messages.slice(start + 1)) {
      if (message.role !== 'assistant' || typeof message.content !== 'string') continue
      const combined = partial + message.content
      if (message.finishReason === 'length') { partial = combined + '\n'; continue }
      if (partial && !proposalProblem(mode, combined)) return combined
      partial = ''
    }
  }
  let current = ''
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.role === 'user') break
    if (message.role !== 'assistant' || typeof message.content !== 'string') continue
    if (message.tool_calls?.some(call => call.id === toolCallId)) current = message.content
  // The prepared proposal remains valid across tool reads and staging chunks in this turn.
    if (mode && !proposalProblem(mode, message.content)) return message.content
  }
  return current
}

function assembledPlan(host, args) {
  const cached = host?.planSubmission
  if (cached?.requestFingerprint === JSON.stringify(args) && cached.plan) return cached.plan
  const prepared = host?.stagedRequests?.get(JSON.stringify(args))
  if (prepared) return prepared
  const staged = host?.stagedPlan
  if (staged && staged.planId !== args.planId) throw Error('PLAN_ID_MISMATCH: 剩余清单必须沿用同一 planId')
  if (args.steps !== undefined) return { planId: args.planId, title: args.title,
    operations: require('./sageflow-plan-compiler').compileSteps(host, args, staged?.operations || []) }
  if (!Array.isArray(args.operations) || !args.operations.length) throw Error('PLAN_STEPS_INVALID: 需要非空 steps 或 operations')
  const operations = [...(staged?.operations || [])]
  for (const step of args.operations || []) {
    const previous = operations.find(item => item.operationId === step.operationId)
    if (previous && JSON.stringify(previous) !== JSON.stringify(step)) throw Error('PLAN_OPERATION_CONFLICT: 已准备的动作参数发生变化')
    if (!previous) operations.push(step)
  }
  require('./sageflow-plan-compiler').assertGroundedOperations(operations, host?.capabilityDefinitions)
  return { planId: args.planId, title: args.title, operations }
}

function mapPlanReferences(value, resolve) {
  if (Array.isArray(value)) return value.map(item => mapPlanReferences(item, resolve))
  if (!value || typeof value !== 'object') return value
  if (hasOwn(value, '$ref')) {
    if (Object.keys(value).length !== 2 || typeof value.$ref !== 'string' || !Array.isArray(value.path) ||
        !value.path.length || value.path.length > 12 || value.path.some(key => typeof key !== 'string' || !key ||
          ['__proto__', 'prototype', 'constructor'].includes(key.toLowerCase()))) throw Error('PLAN_REFERENCE_INVALID: 引用格式无效')
    return resolve(value.$ref, value.path)
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, mapPlanReferences(child, resolve)]))
}

function validatePlanReferences(plan, definitions) {
  const previous = new Set()
  const schemas = new Map()
  for (const step of plan.operations) {
    if (previous.has(step.operationId)) throw Error('PLAN_OPERATION_CONFLICT: 操作 ID 重复')
    mapPlanReferences(step.input, (id, fields) => {
      if (!previous.has(id)) throw Error('PLAN_REFERENCE_INVALID: ' + step.operationId + ' 引用了尚未出现的操作 ' + id)
      let schema = schemas.get(id)
      const path = referenceFields(schema, fields)
      for (const field of path) {
        if (!schema || typeof schema !== 'object') break
        if (schema.properties && hasOwn(schema.properties, field)) schema = schema.properties[field]
        else if (schema.type === 'array' && /^\d+$/u.test(field)) schema = schema.items
        else if (schema.additionalProperties === false) throw Error('PLAN_REFERENCE_INVALID: ' + id + '.' + fields.join('.') + ' 不在已声明的业务结果中')
        else break
      }
    })
    previous.add(step.operationId)
    schemas.set(step.operationId, definitions?.get(step.capabilityId)?.outputSchema)
  }
}

function normalizePlanReferences(plan, definitions, onCorrection) {
  const schemas = new Map()
  const operations = plan.operations.map(step => {
    const input = mapPlanReferences(step.input, (id, fields) => {
      const resolved = referenceFields(schemas.get(id), fields)
      const path = resolved.length ? resolved : fields
      if (JSON.stringify(path) !== JSON.stringify(fields)) onCorrection?.({ operationId: step.operationId,
        capabilityId: step.capabilityId, referenceFrom: id + '.' + fields.join('.'), referenceTo: id + '.' + path.join('.') })
      return { $ref: id, path }
    })
    schemas.set(step.operationId, definitions?.get(step.capabilityId)?.outputSchema)
    return { ...step, input }
  })
  return { ...plan, operations }
}

function safePlanProgress(value) {
  if (!value || !['started', 'completed', 'blocked', 'reference-corrected'].includes(value.phase) ||
      !['planId', 'operationId', 'capabilityId'].every(key => typeof value[key] === 'string' && value[key].length > 0 && value[key].length <= 128) ||
      !Number.isSafeInteger(value.index) || !Number.isSafeInteger(value.total) || value.index < 1 || value.index > value.total) return null
  const record = { planId: value.planId, operationId: value.operationId, capabilityId: value.capabilityId,
    index: value.index, total: value.total, phase: value.phase }
  for (const key of ['at', 'startedAt', 'elapsedMs', 'referenceMs', 'prepareMs', 'executionMs', 'settleMs'])
    if (Number.isSafeInteger(value[key]) && value[key] >= 0) record[key === 'at' ? 'clientAt' : key] = value[key]
  for (const key of ['status', 'referenceFrom', 'referenceTo'])
    if (typeof value[key] === 'string') record[key] = value[key].slice(0, 256)
  return record
}

function readPlanReference(output, fields) {
  // Paths are relative to the business result. Accept a redundant envelope only
  // when there is no real business field named result; exact paths take precedence.
  const path = fields[0] === 'result' && output && typeof output === 'object' && !hasOwn(output, 'result')
    ? fields.slice(1) : fields
  let value = output
  for (const field of path) {
    const key = value && typeof value === 'object' ? resultKey(value, field) : field
    if (!value || typeof value !== 'object' || !hasOwn(value, key))
      throw Error('PLAN_REFERENCE_MISSING: 前序业务回执缺少 ' + fields.join('.'))
    value = value[key]
  }
  return value
}

function remainingApprovedPlan(plan, result, resumeId) {
  if (result?.status !== 'partial' || !result.results?.length ||
      !result.results.every(item => ['succeeded', 'replayed'].includes(item.status))) return null
  const count = result.results.length
  if (!result.results.every((item, index) => item.operationId === plan.operations[index]?.operationId)) return null
  const remaining = plan.operations.slice(count)
  if (!remaining.length || JSON.stringify(result.notStarted) !== JSON.stringify(remaining.map(step => step.operationId))) return null
  const outputs = new Map(result.results.map(item => [item.operationId, item.result]))
  try {
    const operations = remaining.map(step => ({ ...step, input: mapPlanReferences(step.input, (id, path) =>
      outputs.has(id) ? readPlanReference(outputs.get(id), path) : { $ref: id, path }) }))
    const next = { ...plan, planId: resumeId, operations }
    validatePlanReferences(next)
    return next
  } catch (_) { return null }
}

function isPlanContinuation(text) {
  const value = String(text || '').trim()
  return value.length <= 100 && !/新增|新建|删除|修改|更改|改成|改为|再做|部署|添加|替换/u.test(value) &&
    /继续|接着|按(?:原|已确认).*方案|方案.*确认|直接.*(?:执行|干活)|开始执行|一次性.*执行/u.test(value)
}

function isContinuationHandoff(text) {
  return /(?:发(?:一?句|个)|回复|输入|说(?:一句|个)?)[^。！？\n]{0,24}[「“"『']?继续/u.test(String(text || '')) ||
    /(?:等你|请你|需要你)[^。！？\n]{0,16}(?:点击|点|选择)[^。！？\n]{0,8}继续/u.test(String(text || ''))
}

// A history receipt informs presentation and readback; it never grants new writes.
function previousPlan(history, projectId) {
  const calls = new Map()
  let latest
  for (const [index, message] of (history || []).entries()) {
    for (const call of message.tool_calls || []) {
      if (call.function?.name !== 'host__hesyn__hesyn_plan') continue
      try { calls.set(call.id, JSON.parse(call.function.arguments)) } catch (_) {}
    }
    if (message.role !== 'tool' || !calls.has(message.tool_call_id)) continue
    try {
      const result = JSON.parse(message.content)
      if (!['succeeded', 'partial', 'uncertain'].includes(result.status) || !Array.isArray(result.results)) continue
      const plan = calls.get(message.tool_call_id)
      let scope = result.results.at(-1)?.target?.projectId
      const navigation = require('./host-context').completedNavigation('hesyn_plan', plan, result)
      if (navigation) scope = ['scene', 'concept', 'presentation'].includes(navigation.input?.destination) ? navigation.input.projectId : null
      if (scope !== projectId) continue
      latest = { planId: result.planId || plan.planId, title: plan.title, status: result.status,
        completedCount: result.results.filter(item => ['succeeded', 'replayed'].includes(item.status)).length,
        pendingCount: result.notStarted?.length || 0, originalMessageIndex: index, authorization: 'readback-only' }
    } catch (_) {}
  }
  return latest
}

function executionPolicy(host, proposalShown = false) {
  const plan = host?.planSubmission || host?.resumePlan || proposalShown
  if (!plan) return null
  const confirmed = host?.planSubmission?.approved === true || Boolean(host?.resumePlan)
  const state = host?.planSubmission?.result?.status || host?.resumePlan?.status || (confirmed ? 'confirmed' : 'preparing')
  const repair = require('./sageflow-plan-repair').pendingRepair(host?.planSubmission)
  return { suppressRestatement: true, prompt: [
    '<!--SAGEFLOW_EXECUTION_PHASE-->',
    state === 'rejected' ? '用户未确认或已取消，禁止写入；说明已取消，不自行发起新确认。'
      : confirmed ? '原方案已经确认。现在是执行或回执核对阶段，不是规划阶段。' : '完整方案已经准备。现在只生成剩余原子操作，不是重新规划；整单校验通过后程序同时显示方案与确认卡。',
    '禁止再次输出场景意图、对象部署、阶段动作、字幕和镜头的整套方案；不以“补齐真实 ID”“再落实一遍”或上下文压缩为理由重写正文。',
    '直接调用所需工具或以一句话反馈进度。已成功的操作不重做；结果未明按原 operationId 查询。只执行原清单授权的动作，不扩展范围。',
    '准备阶段沿用同一 planId，stage 只准备；准备齐全后 execute 只确认一次。已提交的清单不得再拆新计划重复确认。',
    '优先在一次响应中提交整单；已有 planningContracts 不重新查询，独立的必需查询集中调用。不预定按阶段分片。编译问题一次修正全部真实字段，不重发已暂存部分，不以删除动作或起点参数绕过错误。',
    '优先用 steps:[{key?,use,params,note?}]，use 取已登记能力或 actionCatalog 的动作 id，前序引用 {from:步骤key,field?:准确字段路径}；程序生成操作 ID、版本依赖及动画保存。动作名称必须来自现有目录，entity.position 不是关键帧位移动作。',
    '原方案还有未完成动作时自动继续准备或执行，不得以“本轮未下发”“请回复继续”提前收尾。真正缺少用户选择时用 request_user_choice 卡片，不要求输入文字。',
    ...(repair ? [
      '<!--SAGEFLOW_APPROVED_REPAIR-->',
      '当前完整方案已确认，必须在同一任务自动补齐，禁止再确认、发继续按钮、要求用户输入或重新输出方案。',
      '已成功 ' + repair.completed.length + ' 项不重做；剩余 ' + repair.operations.length + ' 项仍按原顺序执行。仅修正失败项的参数表示和真实版本，不更改原对象、文案、时间或点位。',
      '直接调用 hesyn_plan，使用 operations（不是 steps），operationId 沿用下列原逻辑 ID。只提交需要修正的项即可，程序自动拼接全部未开始项、更新内部执行 ID 和引用，沿用原确认。',
      '需要新鲜版本或合同先只读获取，不能更换计划、能力或业务范围来绕过错误。',
      '待修正项：' + JSON.stringify(repair.operations[0]),
      '真实阻塞：' + JSON.stringify(repair.issue),
      ...(host.planSubmission.result.repairPreparationError ? ['补齐参数检查：' + host.planSubmission.result.repairPreparationError] : [])
    ] : []),
    '如果回执表明全部完成，简短报告实际结果；有未完成项只说明具体阻塞，不假报完成。',
    '历史确认信息仅用于续接与回读，不为新的动作授予权限。',
    '当前清单状态：' + state
  ].join('\n') }
}

function isProposalRestatement(text) {
  const headings = (String(text || '').match(/^#{1,6}\s+.+$/gm) || []).map(value =>
    value.replace(/^#+\s*(?:[0-9一二三四五六七八九十]+[.、．)]\s*)?/u, '').replace(/\*\*/gu, ''))
  const sections = [/(?:场景|用户)?意图.*(?:范围|改动)/u, /(?:对象|装备|单元|资产).*部署/u,
    /阶段.*(?:动作|动画)|动画绑定/u, /字幕.*轨/u, /(?:镜头|相机).*轨/u]
  return sections.filter(pattern => headings.some(heading => pattern.test(heading))).length >= 2 ||
    (headings.some(value => /场景意图.*范围/u.test(value)) && /\n\|.+\|/u.test(text))
}

function coverageProblem(mode, text, operations) {
  if (mode !== 'complex' || !operations.some(step => step.capabilityId === 'project.create')) return ''
  const section = String(text).split(/\r?\n(?=#{1,6}\s)/u).find(part => /(?:对象|装备|单元).*部署|部署(?:表|清单)/u.test(part.split(/\r?\n/u, 1)[0])) || ''
  const rows = section.split(/\r?\n/u).filter(line => /^\|/u.test(line)).slice(2)
  const objects = rows.some(row => !/无对象|无装备|无需部署|不新增|仅创建项目|无部署/u.test(row))
  const imports = operations.some(step => /(?:scene|project)\..*(?:import|restore|replace)/u.test(step.capabilityId))
  if (objects && !imports && !operations.some(step => step.capabilityId === 'entity.create'))
    return '方案包含新项目中的对象部署，但清单尚未包含创建对象的动作；不能只确认建项目和导航。请继续准备全部动作，沿用原方案，不要重发正文。'
  return ''
}

module.exports = { needsScenePlan, proposalProblem, isWorkProposal, currentProposal, assembledPlan, mapPlanReferences, normalizePlanReferences, validatePlanReferences, readPlanReference, remainingApprovedPlan, safePlanProgress, isPlanContinuation, isContinuationHandoff, previousPlan, executionPolicy, isProposalRestatement, coverageProblem }
