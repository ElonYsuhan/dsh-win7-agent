'use strict'
/* Host 侧只把既有 core/runtime-telemetry 的数据整理成只读展示字段，
   不新增采集逻辑、不持久化、不返回提示词或工具参数。 */
let service = null
const requireService = () => { if (!service) throw Error('TELEMETRY_NOT_ACTIVE'); return service }
function usageView(usage) {
  const source = usage && (usage.source || usage.dataClass)
  if (source !== 'provider') return { dataClass: source || 'unknown', promptTokens: null, completionTokens: null, totalTokens: null }
  return { dataClass: 'provider', promptTokens: usage.promptTokens === undefined ? null : usage.promptTokens, completionTokens: usage.completionTokens === undefined ? null : usage.completionTokens, totalTokens: usage.totalTokens === undefined ? null : usage.totalTokens }
}
module.exports = {
  name: 'agent.runtime-telemetry', cordis: true, inject: ['agentConfig', 'telemetry'],
  apply(ctx) {
    const limit = () => {
      const settings = ctx.agentConfig && ctx.agentConfig.settings
      const data = (settings && settings.data) || {}
      return Number(data.contextWindowTokens) || 0
    }
    const snapshot = input => {
      const sessionId = String((input && input.sessionId) || '')
      if (!sessionId) throw Error('TELEMETRY_SESSION_REQUIRED')
      const metrics = ctx.telemetry.get(sessionId)
      const window = limit()
      if (!metrics) return { sessionId, limit: window, hasData: false }
      const turns = Array.isArray(metrics.turns) ? metrics.turns : []
      const turn = turns.length ? turns[turns.length - 1] : null
      const context = metrics.context || {}
      const tools = turn && Array.isArray(turn.tools) ? turn.tools : []
      const tps = turn && turn.tps !== null && turn.tps !== undefined ? turn.tps : (metrics.tps === null || metrics.tps === undefined ? null : metrics.tps)
      return {
        sessionId, limit: window, hasData: true,
        running: Boolean(metrics.running),
        status: turn ? turn.status : null,
        reason: (turn && turn.reason) || '',
        turn: { requests: turns.length, ttftMs: turn ? turn.ttftMs : null, durationMs: turn ? turn.durationMs : null, usage: usageView(turn && turn.usage) },
        sessionUsage: usageView(metrics.usage),
        tps, tpsDataClass: (turn && turn.tpsDataClass) || (tps === null ? 'unknown' : 'provider'),
        counters: {
          modelRequests: metrics.modelRequests || 0, modelFailed: metrics.modelFailed || 0,
          retries: metrics.retries || 0, steps: metrics.steps || 0, turns: metrics.turnCount || 0,
          modelDurationMs: metrics.modelDurationMs || 0, toolDurationMs: metrics.toolDurationMs || 0
        },
        context: {
          totalTokens: context.totalTokens === undefined ? null : context.totalTokens,
          systemTokens: context.systemTokens, toolDefinitionTokens: context.toolDefinitionTokens,
          conversationTokens: context.conversationTokens, imageTokens: context.imageTokens,
          memoryTokens: context.memoryTokens, messageCount: context.messageCount,
          toolCount: context.toolCount, notes: context.notes || '', method: context.method || 'estimated'
        },
        tools: {
          calls: metrics.toolCalls || 0, completed: metrics.toolCompleted || 0,
          failed: metrics.toolFailed || 0, cancelled: metrics.toolCancelled || 0,
          durationMs: metrics.toolDurationMs || 0,
          cacheHitRate: metrics.usage && metrics.usage.cacheHitRate !== undefined ? metrics.usage.cacheHitRate : null,
          items: tools.slice(-12).map(item => ({ toolName: item.toolName || item.name || 'unknown', status: item.status || '', durationMs: item.durationMs, resultBytes: item.resultBytes }))
        }
      }
    }
    service = { snapshot }
    ctx.provide('runtimeTelemetry', service)
    ctx.effect(() => () => { service = null })
  },
  clientMethods: { snapshot: (input) => requireService().snapshot(input || {}) }
}
