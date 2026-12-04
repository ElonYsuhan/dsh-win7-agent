'use strict'

window.AgentClientModules.define('agent.office-preview', {
  inject: ['slots'],
  apply(ctx, { assets }) {
    const modules = { docx: 'word', pptx: 'slides', xlsx: 'sheets' }
    ctx.effect(() => ctx.slots.register('document.preview', {
      id: 'agent.office-preview', formats: Object.keys(modules),
      mount({ format, signal, read, paint, fail }) {
        void (async () => {
          const [packed, module, style, worker, wasm] = await Promise.all([
            read(), assets.bytes(`client/${modules[format]}.mjs`),
            assets.bytes(format === 'docx' ? 'client/word.css' : 'client/directory.css'),
            assets.bytes(`client/${format}-worker.js`), assets.bytes(`client/${format}_parser_bg.wasm`),
          ])
          if (signal.aborted) return
          if (!(packed instanceof ArrayBuffer) || packed.byteLength < 7 || packed.byteLength > 9 * 1024 * 1024) throw Error('OFFICE_PREVIEW_LIMIT')
          const size = new DataView(packed).getUint32(0, true)
          if (size > 512 * 1024 || size + 4 >= packed.byteLength) throw Error('OFFICE_PREVIEW_INVALID')
          const outline = JSON.parse(new TextDecoder().decode(new Uint8Array(packed, 4, size)))
          const bytes = packed.slice(4 + size)
          paint({ module, style, payload: { bytes, outline, worker, wasm } }, [module, style, bytes, worker, wasm])
        })().catch(fail)
      },
    }))
  },
})
