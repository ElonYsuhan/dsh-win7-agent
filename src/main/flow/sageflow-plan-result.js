'use strict'

const { operationId } = require('./sageflow-plan-compiler')

// A complete ordered receipt is the only source of the terminal result. A partial,
// uncertain, failed, or mismatched manifest must return to the normal recovery loop.
function planResult(submission, turnId, titles) {
  const plan = submission?.plan, result = submission?.result
  if (!submission?.approved || !plan?.operations?.length || result?.status !== 'succeeded' ||
      result.planId !== plan.planId || result.navigationContextReady === false || result.notStarted?.length ||
      !Array.isArray(result.results) || result.results.length !== plan.operations.length ||
      !result.results.every((item, index) => item.operationId === plan.operations[index].operationId &&
        item.capabilityId === plan.operations[index].capabilityId && ['succeeded', 'replayed'].includes(item.status))) return null
  const rows = new Map()
  for (const step of plan.operations) rows.set(step.capabilityId, (rows.get(step.capabilityId) || 0) + 1)
  const saves = result.results.filter(item => item.capabilityId === 'animation.project.save' && item.result?.saved === true).length
  const lastMutation = [...result.results].reverse().find(item =>
    item.capabilityId === 'app.navigate' ||
    /^animation\.(?!(?:get|presets|playback)$)/u.test(item.capabilityId) ||
    /^entity\.(?:create|update|delete|set-visible)$/u.test(item.capabilityId))
  const savedCurrent = lastMutation?.capabilityId === 'animation.project.save' && lastMutation.result?.saved === true
  const elapsed = submission.finishedAt - submission.startedAt
  const text = '已按确认清单完成 ' + plan.operations.length + ' 项操作。' +
    (savedCurrent ? '动画工程已保存。' : saves ? '收到 ' + saves + ' 次保存成功回执。' : '')
  const surface = { version: 2, id: operationId(plan.planId, 'result:' + turnId), revision: 1,
    title: '执行完成', root: 'result', state: {}, actions: [], components: [
      { id: 'result', type: 'column', children: ['summary', 'counts'] },
      { id: 'summary', type: 'text', text: text + (Number.isFinite(elapsed) && elapsed >= 0 ? '执行耗时 ' + (elapsed / 1000).toFixed(1) + ' 秒。' : '') },
      { id: 'counts', type: 'table', title: plan.title, columns: [{ id: 'action', label: '实际调用' }, { id: 'count', label: '完成数' }],
        rows: [...rows].map(([capabilityId, count], index) => ({ id: 'action_' + index, cells: [titles?.get(capabilityId) || capabilityId, count] })) }
    ] }
  return { text, surface }
}
module.exports = { planResult }
