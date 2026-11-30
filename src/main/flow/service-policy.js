'use strict'

function hostAllowed(user, host) { return Boolean(user && host && user.hosts.includes(host.id) && host.users.includes(user.id)) }
function toolAllowed(binding, name, fingerprint) { return Boolean(binding && binding.tools[name] && binding.tools[name] === fingerprint) }
function recoverCall(status) { return ['prepared', 'running'].includes(status) ? 'uncertain' : status }
function retiredHesynScreenshot(id) { return id === 'scene.capture' || id === 'scene_capture' }
function requiresHesynPlan(host, mode) {
  return host?.hostPlanApproval === true && (mode === 'general' || mode === 'complex')
}
function hesynPlanStepAllowed({ capabilityId, input }) {
  if (['project.create', 'project.update', 'app.navigate'].includes(capabilityId)) return true
  if (capabilityId === 'animation.track.create') return input?.kind === 'subtitle' && input.target === undefined
  if (capabilityId !== 'animation.clip.add' || input?.clip?.property !== 'overlay.content' ||
      input.clip.target !== undefined || !Array.isArray(input.clip.keyframes)) return false
  return input.clip.keyframes.every(frame => frame?.value?.kind === 'subtitle' && typeof frame.value.text === 'string')
}
function delegatesHesynApproval(tool, host, mode) {
  if (host?.hostApproval !== true) return false
  if (tool === 'hesyn_call') return true
  if (tool === 'hesyn_plan') return host.hostPlan === true && (mode === 'complex' || requiresHesynPlan(host, mode))
  return host.hostApprovalVersion === 2 && ['hesyn_batch', 'entity_create', 'entity_update', 'entity_delete'].includes(tool)
}
module.exports = {
  hostAllowed, toolAllowed, recoverCall, retiredHesynScreenshot, delegatesHesynApproval,
  requiresHesynPlan, hesynPlanStepAllowed
}
