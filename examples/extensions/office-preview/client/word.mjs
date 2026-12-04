import { DocxDocument, DocxScrollViewer } from '@silurus/ooxml/docx'

const element = (tag, cls, text = '') => Object.assign(document.createElement(tag), { className: cls, textContent: text })

function createView(root, signal, report, registerDirectory) {
  const view = element('section', 'word-view')
  const bar = element('div', 'word-directory-bar')
  const toggle = element('button', '', '隐藏目录')
  toggle.type = 'button'
  const nav = element('nav', 'word-directory')
  nav.id = 'word-directory'
  nav.setAttribute('aria-label', 'Word 文档目录')
  const list = document.createElement('ol')
  nav.append(element('h2', '', '文档目录'), list)
  const divider = element('div', 'word-divider')
  divider.tabIndex = 0
  divider.setAttribute('role', 'separator')
  divider.setAttribute('aria-label', '调整目录宽度')
  divider.setAttribute('aria-orientation', 'vertical')
  for (const node of [toggle, divider]) node.setAttribute('aria-controls', nav.id)
  toggle.setAttribute('aria-expanded', 'true')
  const pages = element('section', 'word-pages')
  pages.setAttribute('aria-label', 'Word 原件内容')
  pages.tabIndex = -1
  bar.append(toggle)
  view.append(bar, nav, divider, pages)
  root.replaceChildren(view)

  let drag, preferred
  const resize = requested => {
    if (!divider.offsetWidth) return
    const max = Math.max(112, Math.min(480, view.clientWidth - divider.offsetWidth - 195))
    const width = Math.round(Math.max(112, Math.min(max, requested ?? preferred ?? nav.offsetWidth)))
    if (requested !== undefined) preferred = width
    view.style.setProperty('--directory-width', width + 'px')
    divider.setAttribute('aria-valuemin', '112')
    divider.setAttribute('aria-valuemax', String(max))
    divider.setAttribute('aria-valuenow', String(width))
  }
  function endDrag() {
    if (!drag) return
    const { id } = drag
    drag = null
    view.classList.remove('resizing')
    if (divider.hasPointerCapture(id)) divider.releasePointerCapture(id)
  }
  divider.addEventListener('pointerdown', event => {
    if (drag || !event.isPrimary || event.button !== 0) return
    divider.setPointerCapture(event.pointerId)
    drag = { id: event.pointerId, x: event.clientX, width: nav.offsetWidth }
    divider.focus({ preventScroll: true })
    view.classList.add('resizing')
    event.preventDefault()
  }, { signal })
  divider.addEventListener('pointermove', event => {
    if (drag?.id === event.pointerId) resize(drag.width + event.clientX - drag.x)
  }, { signal })
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    divider.addEventListener(type, event => { if (drag?.id === event.pointerId) endDrag() }, { signal })
  }
  divider.addEventListener('keydown', event => {
    const width = nav.offsetWidth
    const next = { ArrowLeft: width - 16, ArrowRight: width + 16, Home: 112, End: 480 }[event.key]
    if (typeof next !== 'number') return
    event.preventDefault()
    endDrag()
    resize(next)
  }, { signal })
  function toggleDirectory() {
    endDrag()
    const hidden = !nav.hidden
    if (hidden && (nav.contains(document.activeElement) || document.activeElement === divider)) {
      (registerDirectory ? pages : toggle).focus({ preventScroll: true })
    }
    divider.hidden = nav.hidden = hidden
    view.classList.toggle('directory-hidden', hidden)
    toggle.setAttribute('aria-expanded', String(!hidden))
    toggle.textContent = hidden ? '显示目录' : '隐藏目录'
    resize()
    return !hidden
  }
  if (registerDirectory) {
    bar.hidden = true
    registerDirectory(toggleDirectory)
  } else toggle.addEventListener('click', toggleDirectory, { signal })
  const observer = new ResizeObserver(() => resize())
  observer.observe(view)
  signal.addEventListener('abort', () => { endDrag(); observer.disconnect() }, { once: true })

  let active, buttons = []
  const select = (page, chosen) => {
    const next = chosen || (active?.page === page ? active : buttons.find(item => item.page === page))
    if (active === next) return
    active?.node.removeAttribute('aria-current')
    next?.node.setAttribute('aria-current', 'location')
    active = next
  }
  const setEntries = (entries, viewer) => {
    const groups = []
    list.replaceChildren()
    active = undefined
    buttons = []
    for (const entry of entries) {
      while (groups.length && groups[groups.length - 1].level >= entry.level) groups.pop()
      const parent = groups[groups.length - 1]
      if (parent && !parent.children) parent.item.append(parent.children = document.createElement('ol'))
      const item = document.createElement('li')
      const node = element('button', '', entry.label)
      node.type = 'button'
      node.dataset.wordPage = String(entry.page + 1)
      const record = { page: entry.page, node }
      buttons.push(record)
      node.addEventListener('click', () => {
        select(entry.page, record)
        try { viewer.scrollToPage(entry.page, { behavior: 'auto' }) }
        catch (error) { report(error) }
      }, { signal })
      item.append(node)
      ;(parent ? parent.children : list).append(item)
      groups.push({ item, level: entry.level })
    }
    select(viewer.topVisiblePage)
  }
  return { pages, select, setEntries }
}

const normalize = text => text.trim().replace(/\s+/g, ' ').slice(0, 160)

async function resolveOutline(doc, outline, signal) {
  const entries = outline.map(entry => ({ ...entry, page: entry.bookmarks.map(name => doc.getBookmarkPage(name)).find(Number.isInteger) }))
  const anchors = new Map(entries.filter(entry => entry.page === undefined && entry.anchor).map(entry => [entry.anchor, entry]))
  const titles = new Map()
  for (const entry of entries) {
    if (entry.page !== undefined || entry.anchor) continue
    const label = normalize(entry.label)
    if (!titles.has(label)) titles.set(label, [])
    titles.get(label).push(entry)
  }
  for (let page = 0; page < doc.pageCount && (anchors.size || titles.size) && !signal.aborted; page++) {
    const runs = await doc.collectPageRuns(page)
    const text = new Map()
    for (const run of runs) {
      const id = run.paragraphId?.toUpperCase()
      const anchored = anchors.get(id)
      if (anchored) { anchored.page = page; anchors.delete(id) }
      if (run.source?.story !== 'body') continue
      const key = run.source.path.join(':')
      text.set(key, (text.get(key) || '') + run.text)
    }
    for (const value of text.values()) {
      const label = normalize(value)
      const matches = titles.get(label)
      if (!matches?.length) continue
      matches.shift().page = page
      if (!matches.length) titles.delete(label)
    }
  }
  const resolved = entries.filter(entry => Number.isInteger(entry.page) && entry.page >= 0 && entry.page < doc.pageCount)
  if (resolved.length) return resolved
  return Array.from({ length: Math.min(doc.pageCount, 2000) }, (_, page) => ({ page, label: `第 ${page + 1} 页`, level: 0 }))
}

export async function mount(root, { bytes, outline, worker, wasm }, { resource, signal, report, registerDirectory }) {
  let doc, viewer
  const release = () => { viewer?.destroy(); doc?.destroy(); viewer = doc = undefined }
  signal.addEventListener('abort', release, { once: true })
  const wasmUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = reject
    reader.readAsDataURL(new Blob([wasm], { type: 'application/wasm' }))
  })
  if (signal.aborted) return
  globalThis.officeWordWorkerUrl = resource(worker, 'text/javascript')
  const view = createView(root, signal, report, registerDirectory)
  doc = await DocxDocument.load(bytes, { mode: 'worker', progressiveLayout: true, wasmUrl, maxZipEntryBytes: 32 * 1024 * 1024 })
  if (signal.aborted) { release(); return }
  if (doc.mode !== 'worker') throw Error('WORD_WORKER_REQUIRED')
  viewer = DocxScrollViewer.fromDocument(view.pages, doc, {
    enableHyperlinks: false, refitOnResize: true, background: 'transparent',
    onVisiblePageChange: page => view.select(page), onError: report,
  })
  void (async () => {
    await viewer.waitUntilLayoutComplete()
    if (signal.aborted) return
    const entries = await resolveOutline(doc, outline, signal)
    if (!signal.aborted) view.setEntries(entries, viewer)
  })().catch(report)
  return release
}
