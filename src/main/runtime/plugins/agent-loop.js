'use strict'

module.exports = {
  name: 'core/agent-loop', inject: ['llm', 'context', 'sessions', 'skills', 'tools', 'prompts', 'contracts', 'flow', 'state', 'memory', 'licensing'],
  apply(ctx) {
    const { run } = require('../run-turn')
    for (const name of ['contracts', 'flow', 'state', 'sessions', 'llm', 'tools', 'prompts', 'skills', 'context', 'memory']) ctx.contracts.assertService(name, ctx[name])
    const active = new Set()
    async function runWithContext(agent, ...args) {
      ctx.licensing.assert('chat')
      // Hold the service dependencies until cancelled turns have settled.
      let settle
      const ticket = { agent, done: new Promise((resolve) => { settle = resolve }) }
      active.add(ticket)
      agent.executionContext = ctx
      try { return await run.call(agent, ...args) } finally {
        agent.executionContext = null
        active.delete(ticket)
        settle()
      }
    }
    ctx.provide('agentLoop', {
      run: runWithContext,
      retry: (agent, retry) => runWithContext(agent, undefined, undefined, undefined, undefined, undefined, retry)
    })
    ctx.effect(() => async () => {
      for (const ticket of active) ticket.agent.abort()
      await Promise.all(Array.from(active, (ticket) => ticket.done))
    })
  }
}
