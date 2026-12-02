'use strict'

function hostAllowed(user, host) { return Boolean(user && host && user.hosts.includes(host.id) && host.users.includes(user.id)) }
function toolAllowed(binding, name, fingerprint) { return Boolean(binding && binding.tools[name] && binding.tools[name] === fingerprint) }
function recoverCall(status) { return ['prepared', 'running'].includes(status) ? 'uncertain' : status }
function retiredHesynScreenshot(id) { return id === 'scene.capture' || id === 'scene_capture' }
function requiresHesynPlan(host, mode) {
  return host?.hostPlanApproval === true && (mode === 'general' || mode === 'complex')
}
function hesynReadCapabilityAvailable(item) {
  return item?.available === true && item.permission === 'read' && typeof item.id === 'string' && !retiredHesynScreenshot(item.id)
}
const TRANSIENT_CONTROLS = {
  'workbench.panel.set': { scope: '打开或收起内容、资源、属性和时间轴面板',
    accepts: input => ['content', 'resource', 'properties', 'timeline'].includes(input.panel) && typeof input.visible === 'boolean' },
  'animation.playback': { scope: '播放、暂停和停止预览',
    accepts: input => ['play', 'pause', 'stop'].includes(input.action) },
  'workbench.view.set': { scope: '切到全量视角', camera: true,
    accepts: input => input.view === 'all-equipment' },
  'workbench.entity.locate': { scope: '按 ID 浏览已有实体', camera: true,
    accepts: input => typeof input.entityId === 'string' && Boolean(input.entityId) },
  'layer.fly-to': { scope: '按 ID 浏览图层覆盖范围', camera: true,
    accepts: input => typeof input.layerId === 'string' && Boolean(input.layerId) }
}
function hesynTransientCatalog(descriptors) {
  return descriptors.filter(item => item?.available === true && item.permission === 'command' && item.risk === 'low' &&
    Object.prototype.hasOwnProperty.call(TRANSIENT_CONTROLS, item.id))
    .map(({ id }) => ({ id, scope: TRANSIENT_CONTROLS[id].scope }))
}
function isHesynTransientControl(host, mode, args) {
  if (mode !== 'general' || host?.hostPlanApproval !== true || !host.viewControls?.has(args?.capabilityId)) return false
  const { capabilityId, input } = args
  if (!input || typeof input !== 'object' || !Object.prototype.hasOwnProperty.call(TRANSIENT_CONTROLS, capabilityId)) return false
  const { camera, accepts } = TRANSIENT_CONTROLS[capabilityId]
  return !(camera && host.cameraForbidden) && accepts(input)
}
function hesynPlanCatalog(descriptors) {
  if (!Array.isArray(descriptors)) return []
  return descriptors.filter(item => typeof item?.id === 'string' &&
    ['write', 'command'].includes(item.permission) && !retiredHesynScreenshot(item.id))
    .map(({ id, title, description, risk, available, routeKinds }) => ({ id, scope: description || title || id,
      ...(risk ? { risk } : {}), available: available === true, ...(routeKinds ? { routeKinds } : {}) }))
}
function delegatesHesynApproval(tool, host, mode) {
  if (host?.hostApproval !== true) return false
  if (tool === 'hesyn_call') return true
  if (tool === 'hesyn_plan') return host.hostPlan === true && (mode === 'complex' || requiresHesynPlan(host, mode))
  return host.hostApprovalVersion === 2 && ['hesyn_batch', 'entity_create', 'entity_update', 'entity_delete'].includes(tool)
}
module.exports = {
  hostAllowed, toolAllowed, recoverCall, retiredHesynScreenshot, delegatesHesynApproval,
  requiresHesynPlan, hesynPlanCatalog, isHesynTransientControl,
  hesynReadCapabilityAvailable, hesynTransientCatalog
}
