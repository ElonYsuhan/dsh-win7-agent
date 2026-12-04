'use strict'

window.AgentClientModules.define('agent.pdf-preview', {
  inject: ['slots'],
  apply(ctx, { assets }) {
    ctx.effect(() => ctx.slots.register('document.preview', {
      id: 'agent.pdf-preview', formats: ['pdf'],
      mount({ signal, read, paint, fail }) {
        void (async () => {
          const [packed, module, style, engine, worker, resources] = await Promise.all([
            read(), assets.bytes('client/pdf.mjs'), assets.bytes('client/pdf.css'),
            assets.bytes('client/pdf-engine.mjs'), assets.bytes('client/pdf-worker.js'), assets.bytes('client/pdf-resources.bin'),
          ])
          if (signal.aborted) return
          const limit = 8 * 1024 * 1024
          if (!(packed instanceof ArrayBuffer) || packed.byteLength < 7 || packed.byteLength > limit + 6) throw Error('PDF_PREVIEW_LIMIT')
          const header = new DataView(packed)
          if (header.getUint32(0, true) !== 2 || header.getUint16(4) !== 0x5b5d) throw Error('PDF_PREVIEW_INVALID')
          const bytes = packed.slice(6)
          paint({ module, style, payload: { bytes, engine, worker, resources } }, [module, style, bytes, engine, worker, resources])
        })().catch(fail)
      },
    }))
  },
})
