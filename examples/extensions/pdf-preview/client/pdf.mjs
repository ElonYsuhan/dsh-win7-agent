import { createDirectory } from '../../office-preview/client/directory.mjs'

const maxPages = 3000
const pageGap = 12
const maxPageHeight = 12000
const maxScrollHeight = 8000000
const maxRasterPixels = 2000000
const maxRasterSide = 4096
const maxLivePages = 8
const maxLiveThumbs = 20
const maxThumbPixels = 160000
const base = 'https://pdf-assets.invalid/'

async function bookmarks(pdf, pages, outline, wait) {
  const entries = []
  function collect(items, depth = 0) {
    if (!items || depth >= 16) return
    for (const item of items) {
      if (entries.length >= maxPages) break
      if (item.dest) entries.push({ label: '  '.repeat(depth) + (item.title.trim().slice(0, 240) || '未命名书签'), dest: item.dest })
      collect(item.items, depth + 1)
    }
  }
  collect(outline)
  async function locate({ label, dest }) {
    try {
      if (typeof dest === 'string') dest = await wait(pdf.getDestination(dest))
      if (!Array.isArray(dest) || !dest[1]) return null
      const ref = dest[0]
      const page = Number.isInteger(ref) ? ref : await wait(pdf.getPageIndex(ref))
      if (!pages[page]) return null
      const { proxy, viewport } = pages[page]
      const kind = dest[1].name
      let x, y
      if (kind === 'XYZ') [x, y] = dest.slice(2, 4)
      else if (kind === 'FitH' || kind === 'FitBH') y = dest[2]
      else if (kind === 'FitR') { x = dest[2]; y = dest[5] }
      const top = Number.isFinite(y) ? viewport.convertToViewportPoint(Number.isFinite(x) ? x : proxy.view[0], y)[1] : 0
      return { label, page, fraction: Math.max(0, Math.min(1, top / viewport.height)) }
    } catch { return null }
  }
  const results = []
  for (let i = 0; i < entries.length; i += 24) {
    const resolved = await wait(Promise.all(entries.slice(i, i + 24).map(locate)))
    results.push(...resolved.filter(Boolean))
  }
  return results
}

export async function mount(root, { bytes, engine, worker, resources }, { resource, signal, report, registerDirectory }) {
  const lifetime = new AbortController(), scope = lifetime.signal
  let port, pdfWorker, task, directory, observer, thumbObserver, active, raf, resizeTimer
  let interrupt
  const interrupted = new Promise((_, reject) => { interrupt = reject })
  void interrupted.catch(() => {})
  const wait = promise => Promise.race([promise, interrupted])
  const pages = [], live = new Set(), liveThumbs = new Set()

  function removeRaster(surface, retained) {
    const canvas = surface.canvas
    if (!canvas) return
    canvas.remove()
    canvas.width = canvas.height = 0
    surface.canvas = null
    retained.delete(surface)
  }
  function dispose() {
    if (scope.aborted) return
    lifetime.abort()
    signal.removeEventListener('abort', dispose)
    clearTimeout(resizeTimer)
    cancelAnimationFrame(raf)
    observer?.disconnect()
    thumbObserver?.disconnect()
    active?.render.cancel()
    interrupt(Error('PDF_PREVIEW_CLOSED'))
    if (task) void task.destroy().catch(() => {})
    pdfWorker?.destroy()
    port?.terminate()
    for (const page of live) removeRaster(page, live)
    for (const thumb of liveThumbs) removeRaster(thumb, liveThumbs)
    directory?.destroy()
  }
  const fail = error => { if (!scope.aborted) { dispose(); report(error) } }
  if (signal.aborted) { dispose(); return dispose }
  signal.addEventListener('abort', dispose, { once: true })

  try {
    const { getDocument, PDFWorker } = await wait(import(resource(engine, 'text/javascript')))
    port = new Worker(resource(worker, 'text/javascript'))
    port.addEventListener('error', () => interrupt(Error('PDF_PREVIEW_WORKER')), { signal: scope })
    port.postMessage({ bytes: resources }, [resources])
    pdfWorker = new PDFWorker({ port })
    task = getDocument({
      data: new Uint8Array(bytes), worker: pdfWorker,
      cMapUrl: base + 'cmaps/', cMapPacked: true, standardFontDataUrl: base + 'standard_fonts/',
      wasmUrl: base + 'wasm/', iccUrl: base + 'iccs/', useWorkerFetch: true,
      enableXfa: false, isEvalSupported: false, useSystemFonts: false, enableHWA: false, enableWebGPU: false,
      disableWorkerRendering: true, stopAtErrors: true, maxImageSize: 16000000, canvasMaxAreaInBytes: 32000000,
    })
    const pdf = await wait(task.promise)
    if (pdf.numPages < 1 || pdf.numPages > maxPages) throw Error('PDF_PREVIEW_PAGE_LIMIT')
    for (let start = 1; start <= pdf.numPages; start += 24) {
      const count = Math.min(24, pdf.numPages - start + 1)
      const batch = await wait(Promise.all(Array.from({ length: count }, (_, i) => pdf.getPage(start + i))))
      for (const proxy of batch) {
        const viewport = proxy.getViewport({ scale: 1 })
        if (!Number.isFinite(viewport.width) || viewport.width <= 0 || !Number.isFinite(viewport.height) || viewport.height <= 0) throw Error('PDF_PREVIEW_PAGE_SIZE')
        pages.push({ proxy, viewport })
      }
    }
    const outline = await bookmarks(pdf, pages, await wait(pdf.getOutline()), wait)
    const entries = outline.length ? outline : pages.map((_, index) => ({ label: `第 ${index + 1} 页`, page: index, fraction: 0 }))
    const ordered = entries.map((entry, index) => ({ ...entry, index })).sort((a, b) => a.page - b.page || a.fraction - b.fraction)
    directory = createDirectory(root, { kind: 'pdf', title: outline.length ? 'PDF 书签' : 'PDF 页码', contentLabel: 'PDF 页面', registerDirectory }, scope, fail)
    const { content } = directory
    content.tabIndex = 0
    const stack = document.createElement('div')
    stack.className = 'pdf-pages'
    const fragment = document.createDocumentFragment()
    for (const page of pages) {
      page.node = document.createElement('div')
      page.node.className = 'pdf-page'
      page.node.setAttribute('role', 'img')
      page.node.setAttribute('aria-label', `第 ${page.proxy.pageNumber} 页`)
      fragment.append(page.node)
    }
    stack.append(fragment)
    content.append(stack)

    function pageAt(top) {
      let lo = 0, hi = pages.length
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1
        if (pages[mid].top <= top) lo = mid
        else hi = mid
      }
      return lo
    }
    let width = 0
    function layout() {
      const available = Math.max(1, Math.min(1200, content.clientWidth - pageGap * 2))
      if (width === available) return false
      const anchor = pages[pageAt(content.scrollTop + 1)]
      const fraction = width ? Math.max(0, Math.min(1, (content.scrollTop - anchor.top) / anchor.height)) : 0
      const preserve = width > 0 && content.scrollTop > 0
      width = available
      let top = pageGap
      for (const page of pages) {
        const { viewport } = page
        const scale = Math.min(available / viewport.width, maxPageHeight / viewport.height)
        page.width = Math.max(1, Math.floor(viewport.width * scale))
        page.height = Math.max(1, Math.floor(viewport.height * scale))
        page.top = top
        top += page.height + pageGap
      }
      if (top > maxScrollHeight) throw Error('PDF_PREVIEW_SCROLL_LIMIT')
      for (const { node, width, height } of pages) {
        node.style.width = `${width}px`
        node.style.height = `${height}px`
      }
      if (preserve) content.scrollTop = anchor.top + anchor.height * fraction
      return true
    }
    const thumbByNode = new WeakMap(), visibleThumbs = new Set()
    const nav = directory.directory
    thumbObserver = new IntersectionObserver(changes => {
      for (const { target, isIntersecting } of changes) {
        const thumb = thumbByNode.get(target)
        if (isIntersecting) visibleThumbs.add(thumb)
        else visibleThumbs.delete(thumb)
      }
      schedule()
    }, { root: nav })
    directory.setEntries(entries.map(({ label }, index) => ({ label, index })), index => {
      const { page, fraction } = entries[index], target = pages[page]
      content.scrollTop = target.top + Math.round(target.height * fraction)
      schedule()
    }, (button, index) => {
      const page = pages[entries[index].page]
      const { width, height } = page.viewport
      const node = document.createElement('span')
      node.setAttribute('data-preview-thumbnail', '')
      node.setAttribute('aria-hidden', 'true')
      node.style.setProperty('--pdf-thumb-ratio', String(width / height))
      button.prepend(node)
      thumbByNode.set(node, { node, page })
      thumbObserver.observe(node)
    })
    layout()

    function wanted() {
      const top = content.scrollTop, current = pageAt(top + 1)
      const end = pageAt(top + content.clientHeight)
      let lo = Math.max(0, current - 1), hi = Math.min(pages.length - 1, end + 1)
      if (hi - lo + 1 > maxLivePages) { lo = current; hi = lo + maxLivePages - 1 }
      return [pages[current], ...pages.slice(current + 1, hi + 1), ...pages.slice(lo, current)]
    }
    function markReadingLocation() {
      const top = content.scrollTop + pageGap + 1, page = pageAt(top)
      const fraction = (top - pages[page].top) / pages[page].height
      let lo = 0, hi = ordered.length
      while (lo < hi) {
        const mid = (lo + hi) >> 1, entry = ordered[mid]
        if (entry.page < page || (entry.page === page && entry.fraction <= fraction)) lo = mid + 1
        else hi = mid
      }
      directory.setCurrent(ordered[lo - 1]?.index)
    }
    async function draw(page, thumb) {
      const { proxy, width, viewport: size } = page
      const surface = thumb || page, retained = thumb ? liveThumbs : live
      const scale = thumb
        ? Math.min(480 / size.width, 600 / size.height, Math.sqrt(maxThumbPixels / size.width / size.height))
        : Math.min(width / size.width * Math.min(devicePixelRatio || 1, 2),
          Math.sqrt(maxRasterPixels / size.width / size.height), maxRasterSide / Math.max(size.width, size.height))
      const viewport = proxy.getViewport({ scale })
      const canvas = document.createElement('canvas')
      canvas.setAttribute('aria-hidden', 'true')
      canvas.width = Math.max(1, Math.floor(viewport.width))
      canvas.height = Math.max(1, Math.floor(viewport.height))
      let timer, render
      try {
        render = proxy.render({ canvas, viewport, annotationMode: 0 })
        active = { page, thumb, render }
        const expired = new Promise((_, reject) => { timer = setTimeout(() => reject(Error('PDF_PREVIEW_RENDER_TIMEOUT')), 15000) })
        await wait(Promise.race([render.promise, expired]))
        removeRaster(surface, retained)
        surface.canvas = canvas
        if (!thumb) page.paintedWidth = width
        retained.add(surface)
        surface.node.append(canvas)
      } catch (error) {
        render?.cancel()
        canvas.width = canvas.height = 0
        if (error.name === 'RenderingCancelledException' || scope.aborted) return
        if (!thumb || error.message === 'PDF_PREVIEW_WORKER') throw error
        thumb.failed = true
      } finally {
        clearTimeout(timer)
        active = null
        proxy.cleanup()
      }
    }
    function update() {
      raf = 0
      const targets = wanted()
      const thumbnails = nav.hidden ? [] : [...visibleThumbs].slice(0, maxLiveThumbs)
      for (const page of live) if (!targets.includes(page)) removeRaster(page, live)
      for (const thumb of liveThumbs) if (!thumbnails.includes(thumb)) removeRaster(thumb, liveThumbs)
      markReadingLocation()
      const next = targets.find(page => !page.canvas || (!resizeTimer && page.paintedWidth !== page.width))
      if (active) {
        if (active.thumb ? next || !thumbnails.includes(active.thumb) : !targets.includes(active.page)) active.render.cancel()
        return
      }
      if (next) { void draw(next).then(schedule, fail); return }
      const thumb = thumbnails.find(item => !item.canvas && !item.failed)
      if (thumb) void draw(thumb.page, thumb).then(schedule, fail)
    }
    let ready = false
    function schedule() {
      if (ready && !raf && !scope.aborted) raf = requestAnimationFrame(update)
    }
    await draw(pages[0])
    if (scope.aborted) return dispose
    ready = true
    content.addEventListener('scroll', schedule, { signal: scope, passive: true })
    observer = new ResizeObserver(() => {
      try {
        if (!layout()) return
        clearTimeout(resizeTimer)
        resizeTimer = setTimeout(() => { resizeTimer = 0; schedule() }, 120)
        schedule()
      } catch (error) { fail(error) }
    })
    observer.observe(content)
    schedule()
    return dispose
  } catch (error) {
    dispose()
    throw error
  }
}
