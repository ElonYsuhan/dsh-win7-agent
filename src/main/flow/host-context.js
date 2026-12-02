'use strict'

const { hesynReadCapabilityAvailable, hesynPlanCatalog } = require('./service-policy')
const { readPlanReference } = require('./sageflow-planning')

// A published snapshot may refresh readiness and generations inside this turn's
// project. Crossing projects requires a successful, authenticated navigation receipt.
function synchronizeHostContext(binding, snapshot, navigation = false) {
  const previous = binding?.windowTarget, next = snapshot?.target
  if (!previous || !next || next.hostInstanceId !== previous.hostInstanceId || next.sessionId !== previous.sessionId ||
      !Number.isSafeInteger(next.contextGeneration) || next.contextGeneration < previous.contextGeneration ||
      !Number.isSafeInteger(next.sceneEpoch) || next.sceneEpoch < 0 ||
      (!navigation && (next.projectId !== previous.projectId || next.sceneId !== previous.sceneId || next.sceneEpoch < previous.sceneEpoch))) return false
  if (JSON.stringify(next) !== JSON.stringify(previous)) binding.completedOverview = undefined
  binding.projectId = next.projectId
  binding.windowTarget = next
  if (Array.isArray(snapshot.capabilities)) {
    binding.capabilityDefinitions = new Map(snapshot.capabilities.map(item => [item.id,
      { ...binding.capabilityDefinitions?.get(item.id), ...item }]))
    binding.capabilityTitles = new Map(snapshot.capabilities.map(item => [item.id, item.title]))
    binding.readCapabilities = new Set(snapshot.capabilities.filter(hesynReadCapabilityAvailable).map(item => item.id))
    binding.registeredReadCapabilities = new Set(snapshot.capabilities.filter(item => item?.permission === 'read').map(item => item.id))
    binding.planWriteCapabilities = new Set(hesynPlanCatalog(snapshot.capabilities).map(item => item.id))
    binding.viewControls = new Set(snapshot.capabilities
      .filter(item => item?.permission === 'command' && item.risk === 'low' && item.available === true).map(item => item.id))
  }
  return true
}

function completedNavigation(tool, args, response) {
  if (tool === 'hesyn_call' && args?.capabilityId === 'app.navigate' && response?.result?.navigated === true)
    return { input: args.input, receipt: response.result }
  if (!['hesyn_plan', 'hesyn_batch'].includes(tool) || !Array.isArray(response?.results)) return null
  const outputs = new Map()
  function resolve(value) {
    if (Array.isArray(value)) return value.map(resolve)
    if (!value || typeof value !== 'object') return value
    if (typeof value.$ref === 'string' && Array.isArray(value.path)) {
      try { return readPlanReference(outputs.get(value.$ref), value.path) } catch (_) { return undefined }
    }
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, resolve(child)]))
  }
  let navigation = null
  for (const step of args.operations || []) {
    const result = response.results.find(item => item.operationId === step.operationId)
    if (!result || !['succeeded', 'replayed'].includes(result.status)) continue
    if (step.capabilityId === 'app.navigate' && result.result?.navigated === true)
      navigation = { input: resolve(step.input), receipt: result.result }
    outputs.set(step.operationId, result.result)
  }
  return navigation
}

module.exports = { synchronizeHostContext, completedNavigation }
