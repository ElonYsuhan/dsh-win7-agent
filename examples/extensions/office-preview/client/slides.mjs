import { PptxPresentation, PptxScrollViewer } from '@silurus/ooxml/pptx'
import { mountDirectory } from './directory.mjs'

export async function mount(root, { bytes, outline, worker, wasm }, { resource, signal, report, registerDirectory }) {
  return mountDirectory(root, { worker, wasm }, { resource, signal, report }, {
    kind: 'pptx', title: '幻灯片', contentLabel: '幻灯片原件内容', workerGlobal: 'officePptxWorkerUrl', registerDirectory,
  }, async (frame, wasmUrl, scope, own, onError) => {
    let onProgress
    const deck = await PptxPresentation.load(bytes, {
      mode: 'worker', progressiveLayout: true, wasmUrl, maxZipEntryBytes: 32 * 1024 * 1024,
      onLayoutPartial: () => { if (onProgress) queueMicrotask(onProgress) },
    })
    own(() => deck.destroy())
    if (scope.aborted) return
    if (deck.mode !== 'worker') throw Error('PPTX_WORKER_REQUIRED')
    if (!deck.slideCount) throw Error('没有可预览的幻灯片')

    const ratio = deck.slideWidth / deck.slideHeight
    const thumbWidth = Math.floor(Math.min(384, 384 * ratio))
    if (thumbWidth > 0 && Number.isFinite(ratio)) frame.directory.style.setProperty('--preview-slide-ratio', String(ratio))
    const visible = new Set()
    const indices = new WeakMap()
    const attempted = new WeakSet()
    let drawing = false
    function clearThumb(slot) {
      const canvas = slot.firstElementChild
      if (canvas) {
        canvas.width = canvas.height = 0
        canvas.remove()
      }
    }
    async function paintThumbnails() {
      if (drawing || !(thumbWidth > 0)) return
      drawing = true
      try {
        while (!scope.aborted) {
          let slot
          for (const item of visible) {
            if (!attempted.has(item) && !item.firstElementChild && indices.get(item) < deck.availableSlideCount) {
              slot = item
              break
            }
          }
          if (!slot) break
          attempted.add(slot)
          try {
            const bitmap = await deck.renderSlideToBitmap(indices.get(slot), { width: thumbWidth, dpr: 1 })
            try {
              if (scope.aborted || !slot.isConnected || !visible.has(slot) || frame.directory.hidden) continue
              const canvas = root.ownerDocument.createElement('canvas')
              canvas.width = bitmap.width
              canvas.height = bitmap.height
              canvas.getContext('2d').drawImage(bitmap, 0, 0)
              slot.append(canvas)
            } finally { bitmap.close() }
          } catch {
            // A failed thumbnail is non-fatal; the original slide viewer reports its own errors.
          }
        }
      } finally { drawing = false }
    }
    const observer = new IntersectionObserver(changes => {
      if (scope.aborted) return
      for (const { target, isIntersecting } of changes) {
        if (isIntersecting && !frame.directory.hidden && target.isConnected) visible.add(target)
        else {
          visible.delete(target)
          attempted.delete(target)
          clearThumb(target)
        }
      }
      void paintThumbnails()
    }, { root: frame.directory })
    own(() => {
      observer.disconnect()
      for (const slot of visible) clearThumb(slot)
      visible.clear()
    })

    let viewer, wanted, top, count = 0, selected = 0
    function navigate(index) {
      wanted = index
      onProgress?.()
    }
    function publish(total) {
      if (count === total) return
      count = total
      observer.disconnect()
      for (const slot of visible) clearThumb(slot)
      visible.clear()
      const entries = Array.from({ length: total }, (_, index) => {
        const text = outline?.[index]
        const title = typeof text === 'string' ? text.trim() : ''
        return { index, label: title ? `${index + 1}. ${title}` : `第 ${index + 1} 张` }
      })
      frame.setEntries(entries, navigate, (button, index) => {
        const placeholder = root.ownerDocument.createElement('span')
        placeholder.setAttribute('data-preview-thumbnail', '')
        placeholder.setAttribute('aria-hidden', 'true')
        button.append(placeholder)
        indices.set(placeholder, index)
        observer.observe(placeholder)
      })
    }
    viewer = PptxScrollViewer.fromPresentation(frame.content, deck, {
      enableHyperlinks: false,
      enableMediaPlayback: false,
      hiddenSlideMode: 'show',
      refitOnResize: true,
      background: 'transparent',
      onError,
      onVisibleSlideChange(index, total) {
        if (scope.aborted) return
        publish(total)
        if (index !== top) top = selected = index
        frame.setCurrent(selected)
      },
    })
    // Clean up the viewer before its borrowed presentation.
    own(() => viewer.destroy())
    onProgress = () => {
      if (scope.aborted) return
      try {
        if (wanted !== undefined && wanted < viewer.availableSlideCount) {
          const index = wanted
          wanted = undefined
          viewer.scrollToSlide(index, { behavior: 'auto' })
          // Near the end, the target may be visible without being the top slide.
          selected = index
          frame.setCurrent(index)
        }
        void paintThumbnails()
      } catch (error) { onError(error) }
    }
    publish(viewer.slideCount)
    frame.setCurrent(selected)
    void viewer.waitUntilLayoutComplete().then(onProgress, onError)

    frame.content.tabIndex = 0
    frame.content.addEventListener('keydown', event => {
      if (event.target !== frame.content || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      let next
      switch (event.key) {
        case 'ArrowUp': case 'PageUp': next = (wanted ?? selected) - 1; break
        case 'ArrowDown': case 'PageDown': next = (wanted ?? selected) + 1; break
        case 'Home': next = 0; break
        case 'End': next = count - 1; break
        default: return
      }
      event.preventDefault()
      navigate(Math.max(0, Math.min(count - 1, next)))
    }, { signal: scope })
  })
}
