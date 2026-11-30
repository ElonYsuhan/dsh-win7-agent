'use strict'

const PROJECT_CAPABILITIES = new Set(['app.navigate', 'project.list', 'project.get'])

function hostSummary(context) {
  if (!context || typeof context !== 'object') return {}
  const summary = {}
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
    summary.capabilityCount = context.capabilities.length
    const projectCapabilities = context.capabilities
      .filter(item => item?.available === true && PROJECT_CAPABILITIES.has(item.id) && item.inputSchema)
      .map(({ id, inputSchema }) => ({ id, inputSchema }))
    if (projectCapabilities.length) summary.projectCapabilities = projectCapabilities
  }
  return summary
}

module.exports = { hostSummary }
