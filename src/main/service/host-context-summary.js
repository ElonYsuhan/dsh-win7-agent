'use strict'

const { hesynPlanCatalog, hesynReadCapabilityAvailable, hesynTransientCatalog } = require('../flow/service-policy')
const PROJECT_CAPABILITIES = new Set(['app.navigate', 'project.list', 'project.get'])
const PLANNING_CAPABILITIES = new Set(['project.create', 'project.update', 'app.navigate', 'resource.search',
  'entity.create', 'entity.update', 'entity.delete', 'entity.set-visible', 'animation.get',
  'animation.preset.add', 'animation.track.create', 'animation.clip.add',
  'animation.visibility.set', 'animation.state-event.add', 'animation.project.save'])

function listHostCapabilities(context, binding) {
  if (!Array.isArray(context.capabilities)) return '当前工作台还没有上报能力目录。'
  const registered = context.capabilities.filter(item => typeof item?.id === 'string' && /^[\w.-]+$/.test(item.id))
  const ready = registered.filter(item => item.available === true)
  const read = ready.filter(hesynReadCapabilityAvailable).map(({ id, title }) => ({ id, scope: title }))
  const direct = hesynTransientCatalog(ready)
  if (ready.some(item => item.id === 'app.navigate' && item.risk === 'low'))
    direct.unshift({ id: 'app.navigate', scope: '目标明确时切换项目或页面' })
  const plan = binding?.hostPlan && binding.hostPlanApproval ? hesynPlanCatalog(ready) : []
  const pending = registered.filter(item => item.available !== true).map(({ id, title }) => ({ id, scope: title }))
  const groups = [['只读查询', read], ['即时操作', direct], ['可提交执行清单', plan], ['等待对应页面就绪', pending]]
  const lines = ['宿主登记 **' + registered.length + '** 项能力，当前页面就绪 **' + ready.length + '** 项。',
    '当前会话可调用的宿主能力如下。同一能力可能有多种调用方式。']
  for (const [title, items] of groups) {
    lines.push('', '**' + title + '（' + items.length + ' 项）**', '')
    if (!items.length) lines.push('当前无可用项。')
    else for (const { id, scope } of items) {
      const description = typeof scope === 'string' ? scope.replace(/\s+/g, ' ').replace(/[\\`*_{}\[\]<>()#!|]/g, '\\$&').trim() : ''
      lines.push('- `' + id + '`' + (description ? ' · ' + description : ''))
    }
  }
  return lines.join('\n')
}

function hostSummary(context, binding, mode) {
  if (!context || typeof context !== 'object') return {}
  const summary = {}
  if (binding?.resumePlan) summary.executionContinuation = binding.resumePlan
  for (const name of ['projectId', 'sceneId', 'conversationOriginalProjectId', 'projectNotice']) {
    if (typeof context[name] === 'string') summary[name] = context[name].slice(0, 256)
  }
  if (context.page && typeof context.page === 'object') {
    summary.page = { kind: String(context.page.kind || '').slice(0, 64), ready: context.page.ready === true }
  }
  if (context.target && typeof context.target === 'object') {
    summary.target = {}
    for (const name of ['sessionId', 'hostInstanceId', 'projectId', 'sceneId', 'sceneEpoch', 'contextGeneration']) {
      const value = context.target[name]
      if (value === null || Number.isSafeInteger(value)) summary.target[name] = value
      else if (typeof value === 'string') summary.target[name] = value.slice(0, 128)
    }
  }
  if (Array.isArray(context.capabilities)) {
    const definitions = new Map(context.capabilities.map(item => [item.id, item]))
    summary.actionCatalog = [...require('../flow/sageflow-plan-compiler').actionCatalog(definitions).values()]
    if (['general', 'complex'].includes(mode) && binding?.hostPlan && binding.hostPlanApproval) {
      // These are the actual registered schemas, provided once with this turn's
      // context. Avoid several model round trips rediscovering the same contracts.
      summary.planningContracts = context.capabilities.filter(item => PLANNING_CAPABILITIES.has(item.id) && item.inputSchema)
        .map(({ id, inputSchema, outputSchema }) => {
          const { 'x-hesyn-actions': _actions, ...schema } = inputSchema
          return { id, inputSchema: schema, ...(outputSchema ? { outputSchema } : {}) }
        })
    }
    summary.capabilityCount = context.capabilities.length
    summary.capabilityCatalog = context.capabilities.map(({ id, title, permission, routeKinds, available, outputSchema }) => ({
      id, title, permission, routeKinds, available: available === true,
      ...(outputSchema?.properties ? { resultFields: Object.keys(outputSchema.properties) } : {})
    }))
    summary.readCapabilities = context.capabilities.filter(hesynReadCapabilityAvailable).map(item => item.id)
    summary.pendingCapabilities = context.capabilities.filter(item => item?.available !== true && typeof item?.id === 'string')
      .map(({ id, title }) => ({ id, title }))
    const projectCapabilities = context.capabilities
      .filter(item => item?.available === true && PROJECT_CAPABILITIES.has(item.id) && item.inputSchema)
      .map(({ id, inputSchema }) => ({ id, inputSchema }))
    if (projectCapabilities.length) summary.projectCapabilities = projectCapabilities
    if (binding?.hostPlan && binding.hostPlanApproval) {
      summary.transientControls = hesynTransientCatalog(context.capabilities)
      summary.planWriteCapabilities = hesynPlanCatalog(context.capabilities)
    }
  }
  return summary
}

module.exports = { hostSummary, listHostCapabilities }
