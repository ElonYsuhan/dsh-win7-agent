const minWidth = 124
const maxWidth = 480
const minContent = 216
const narrowWidth = 360
let nextDirectoryId = 0

function element(doc, tag, marker, text) {
  const node = doc.createElement(tag)
  if (marker) node.setAttribute(`data-preview-${marker}`, '')
  if (text) node.textContent = text
  return node
}

export function createDirectory(root, { kind, title, contentLabel, registerDirectory }, signal, report) {
  const doc = root.ownerDocument
  const view = element(doc, 'section', 'view')
  view.dataset.previewView = kind
  const bar = element(doc, 'div', 'bar')
  const toggle = element(doc, 'button', 'toggle', '隐藏目录')
  toggle.type = 'button'
  toggle.setAttribute('aria-expanded', 'true')
  const directory = element(doc, 'nav', 'directory')
  directory.id = `office-preview-${kind}-directory-${++nextDirectoryId}`
  directory.setAttribute('aria-label', title)
  const list = element(doc, 'ol', 'entries')
  directory.append(element(doc, 'h2', null, title), list)
  const splitter = element(doc, 'div', 'splitter')
  splitter.tabIndex = 0
  splitter.setAttribute('role', 'separator')
  splitter.setAttribute('aria-label', '调整目录宽度')
  splitter.setAttribute('aria-orientation', 'vertical')
  for (const node of [toggle, splitter]) node.setAttribute('aria-controls', directory.id)
  const content = element(doc, 'section', 'content')
  content.setAttribute('aria-label', contentLabel)
  bar.append(toggle)
  view.append(bar, directory, splitter, content)
  root.replaceChildren(view)

  let drag, preferredWidth
  function endDrag() {
    if (!drag) return
    const { id } = drag
    drag = undefined
    delete view.dataset.previewResizing
    if (splitter.hasPointerCapture(id)) splitter.releasePointerCapture(id)
  }
  function resize(requested) {
    const narrow = view.clientWidth <= narrowWidth
    if (narrow && doc.activeElement === splitter) (registerDirectory ? content : toggle).focus({ preventScroll: true })
    // Observe this pane, not the window: the preview can be docked in a narrow slot.
    view.toggleAttribute('data-preview-narrow', narrow)
    if (directory.hidden || narrow) { endDrag(); return }
    const max = Math.max(minWidth, Math.min(maxWidth, view.clientWidth - splitter.offsetWidth - minContent))
    const cap = width => Math.round(Math.max(minWidth, Math.min(max, width)))
    if (requested !== undefined) preferredWidth = cap(requested)
    const width = cap(preferredWidth ?? Math.min(240, view.clientWidth * 0.28))
    view.style.setProperty('--preview-directory-width', `${width}px`)
    splitter.setAttribute('aria-valuemin', String(minWidth))
    splitter.setAttribute('aria-valuemax', String(max))
    splitter.setAttribute('aria-valuenow', String(width))
    splitter.setAttribute('aria-valuetext', `${width} 像素`)
  }
  splitter.addEventListener('pointerdown', event => {
    if (drag || !event.isPrimary || event.button !== 0 || !splitter.offsetWidth) return
    splitter.setPointerCapture(event.pointerId)
    drag = { id: event.pointerId, x: event.clientX, width: directory.offsetWidth }
    view.dataset.previewResizing = ''
    splitter.focus({ preventScroll: true })
    event.preventDefault()
  }, { signal })
  splitter.addEventListener('pointermove', event => {
    if (drag?.id === event.pointerId) resize(drag.width + event.clientX - drag.x)
  }, { signal })
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    splitter.addEventListener(type, event => { if (drag?.id === event.pointerId) endDrag() }, { signal })
  }
  splitter.addEventListener('keydown', event => {
    const width = directory.offsetWidth
    let next
    switch (event.key) {
      case 'ArrowLeft': next = width - 16; break
      case 'ArrowRight': next = width + 16; break
      case 'Home': next = minWidth; break
      case 'End': next = maxWidth; break
      default: return
    }
    event.preventDefault()
    endDrag()
    resize(next)
  }, { signal })
  function toggleDirectory() {
    endDrag()
    const hidden = !directory.hidden
    if (hidden && (directory.contains(doc.activeElement) || doc.activeElement === splitter)) (registerDirectory ? content : toggle).focus()
    splitter.hidden = directory.hidden = hidden
    view.toggleAttribute('data-preview-directory-hidden', hidden)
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
  resize()

  let records = [], byIndex = new Map(), current, tabStop, navigate
  function reveal(record) {
    const pane = directory.getBoundingClientRect()
    const box = record.button.getBoundingClientRect()
    const offset = box.top - pane.top - directory.clientTop
    if (offset < 0) directory.scrollTop += offset
    else if (offset + box.height > directory.clientHeight) directory.scrollTop += offset + box.height - directory.clientHeight
  }
  function setTabStop(record) {
    if (tabStop) tabStop.button.tabIndex = -1
    if (record) record.button.tabIndex = 0
    tabStop = record
  }
  function setCurrent(index) {
    const record = byIndex.get(index)
    if (record === current) return
    current?.button.removeAttribute('aria-current')
    record?.button.setAttribute('aria-current', 'location')
    current = record
    if (!list.contains(doc.activeElement)) {
      setTabStop(record || records[0])
      if (record && !directory.hidden) reveal(record)
    }
  }
  function setEntries(entries, onNavigate, onItem) {
    const focus = list.contains(doc.activeElement) ? tabStop?.index : undefined
    const active = current?.index
    const scroll = directory.scrollTop
    const fragment = doc.createDocumentFragment()
    records = []
    byIndex = new Map()
    current = tabStop = undefined
    navigate = onNavigate
    for (const { index, label } of entries) {
      if (byIndex.has(index)) continue
      const item = doc.createElement('li')
      const button = doc.createElement('button')
      button.type = 'button'
      button.dataset.previewIndex = String(index)
      button.tabIndex = -1
      button.append(element(doc, 'span', 'label', label))
      const record = { index, button, position: records.length }
      records.push(record)
      byIndex.set(index, record)
      onItem?.(button, index)
      item.append(button)
      fragment.append(item)
    }
    list.replaceChildren(fragment)
    setCurrent(active)
    const focused = byIndex.get(focus)
    setTabStop(focused || current || records[0])
    if (focused && !directory.hidden) focused.button.focus({ preventScroll: true })
    directory.scrollTop = scroll
  }
  function recordFor(target) {
    const button = target.closest('button[data-preview-index]')
    return button && byIndex.get(Number(button.dataset.previewIndex))
  }
  list.addEventListener('focusin', event => {
    const record = recordFor(event.target)
    if (record) setTabStop(record)
  }, { signal })
  list.addEventListener('click', async event => {
    const record = recordFor(event.target)
    if (!record) return
    try { await navigate(record.index) } catch (error) { report(error) }
  }, { signal })
  list.addEventListener('keydown', event => {
    const record = recordFor(event.target)
    if (!record) return
    let next
    switch (event.key) {
      case 'ArrowUp': next = record.position - 1; break
      case 'ArrowDown': next = record.position + 1; break
      case 'Home': next = 0; break
      case 'End': next = records.length - 1; break
      default: return
    }
    event.preventDefault()
    const target = records[Math.max(0, Math.min(records.length - 1, next))]
    target.button.focus({ preventScroll: true })
    reveal(target)
  }, { signal })

  return { directory, content, setEntries, setCurrent, destroy() {
    observer.disconnect()
    endDrag()
    view.remove()
  } }
}

async function wasmDataUrl(bytes, signal) {
  const reader = new FileReader()
  const cancel = () => reader.abort()
  try {
    return await new Promise((resolve, reject) => {
      reader.onload = () => resolve(reader.result)
      reader.onabort = () => resolve(null)
      reader.onerror = () => reject(reader.error)
      signal.addEventListener('abort', cancel, { once: true })
      reader.readAsDataURL(new Blob([bytes], { type: 'application/wasm' }))
    })
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.onload = reader.onabort = reader.onerror = null
  }
}

export async function mountDirectory(root, { worker, wasm }, { resource, signal, report }, options, load) {
  const lifetime = new AbortController()
  const scope = lifetime.signal
  const cleanups = []
  function own(cleanup) {
    if (scope.aborted) cleanup()
    else cleanups.push(cleanup)
  }
  function dispose() {
    if (scope.aborted) return
    signal.removeEventListener('abort', dispose)
    lifetime.abort()
    let firstError
    for (const cleanup of cleanups.reverse()) {
      try { cleanup() } catch (error) { firstError ??= error }
    }
    cleanups.length = 0
    if (firstError && !signal.aborted) throw firstError
  }
  if (signal.aborted) { dispose(); return dispose }
  signal.addEventListener('abort', dispose, { once: true })
  const onError = error => { if (!scope.aborted) report(error) }
  try {
    // Silurus accepts a data: WASM input without fetch in the Chromium 108 sandbox.
    const wasmUrl = await wasmDataUrl(wasm, scope)
    if (scope.aborted) return dispose
    const frame = createDirectory(root, options, scope, onError)
    own(frame.destroy)
    const { workerGlobal } = options
    const workerUrl = resource(worker, 'text/javascript')
    globalThis[workerGlobal] = workerUrl
    try { await load(frame, wasmUrl, scope, own, onError) }
    finally { if (globalThis[workerGlobal] === workerUrl) delete globalThis[workerGlobal] }
  } catch (error) {
    if (!scope.aborted) {
      try { dispose() } finally { throw error }
    }
  }
  return dispose
}
