'use strict'

module.exports = {
  name: 'core/sessions', inject: ['state', 'contracts'],
  apply(ctx) {
    const { SessionRepository } = require('../../state/session-repository')
    const disk = new SessionRepository(ctx.state, ctx.contracts)
    const transient = new WeakMap()
    // Host-bound conversations keep browser-owned history out of the desktop repository.
    ctx.provide('sessions', {
      load(agent) {
        return agent.serviceBinding ? (transient.get(agent) || ctx.state.initial()) : disk.load(agent)
      },
      append(agent, event) {
        if (!agent.serviceBinding) return disk.append(agent, event)
        ctx.contracts.assertEvent(event)
        const current = transient.get(agent) || ctx.state.initial()
        if (current.sequence !== agent.state.sequence) throw Error('SESSION_STALE_WRITER')
        transient.set(agent, ctx.state.reduce(current, event))
      },
      save(agent) {
        if (!agent.serviceBinding) return disk.save(agent)
        const current = transient.get(agent)
        if (!current || current.sequence !== agent.state.sequence) throw Error('SESSION_STALE_WRITER')
      },
      clear(agent) {
        if (!agent.serviceBinding) throw Error('SESSION_CLEAR_REMOTE_ONLY')
        transient.delete(agent)
      }
    })
  }
}
