'use strict'
// Shared rendering only: callers own tabs, file requests and editing.
;(function(){
 const activePresentations = new WeakMap()
 const officeRasterData = /^data:image\/(?:png|jpeg);base64,[a-z0-9+/]+={0,2}$/i

 function officeElement(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (typeof text === 'string') node.textContent = text
  return node
 }

 function officeImage(value, className) {
  if (typeof value.src !== 'string' || !officeRasterData.test(value.src)) return null
  const image = officeElement('img', className)
  image.alt = typeof value.alt === 'string' ? value.alt : ''
  image.decoding = 'async'
  image.src = value.src
  return image
 }

 function renderWord(host, blocks) {
  for (const block of blocks) {
   if (block.type === 'page-break') {
    const separator = officeElement('div', 'office-page-break', '分页')
    separator.setAttribute('role', 'separator')
    separator.setAttribute('aria-label', '分页')
    host.append(separator)
   } else if (block.type === 'paragraph' || block.type === 'heading') {
    const heading = Number.isInteger(block.level) && block.level >= 1 && block.level <= 6
    host.append(officeElement(block.type === 'heading' && heading ? 'h' + block.level : 'p', 'office-paragraph', block.text))
   } else if (block.type === 'image') {
    const image = officeImage(block, 'office-document-image')
    if (!image) continue
    if (Number.isFinite(block.width) && block.width > 0) image.style.width = Math.min(block.width, 8192) + 'px'
    host.append(image)
   } else if (block.type === 'table') {
    const wrap = officeElement('div', 'office-table-scroll')
    const table = officeElement('table', 'office-table')
    const body = officeElement('tbody')
    for (const row of block.rows) {
     const tr = officeElement('tr')
     for (const cell of row.cells) {
      const td = officeElement(row.header ? 'th' : 'td')
      if (row.header) td.scope = 'col'
      if (Number.isInteger(cell.span) && cell.span > 1 && cell.span <= 64) td.colSpan = cell.span
      renderWord(td, cell.blocks)
      tr.append(td)
     }
     body.append(tr)
    }
    table.append(body)
    wrap.append(table)
    host.append(wrap)
   }
  }
 }

 function slidePosition(position) {
  return Array.isArray(position) && position.length === 4
   && position.every(v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 4)
   && position[2] > 0 && position[3] > 0
 }

 function hexColor(value) {
  return typeof value === 'string' && value.length === 7 && /^#[a-f0-9]{6}$/i.test(value) ? value : ''
 }

 function slideForeground(background) {
  const rgb = Number.parseInt(background.slice(1), 16)
  const luminance = [16, 8, 0].reduce((sum, shift, i) => {
   const value = ((rgb >> shift) & 255) / 255
   const linear = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
   return sum + linear * [0.2126, 0.7152, 0.0722][i]
  }, 0)
  return luminance >= 0.179 ? '#000' : '#fff'
 }

 function drawSlide(frame, slide, aspectRatio, truncated = false) {
  const stage = officeElement('div', 'office-slide-stage')
  if (Number.isFinite(aspectRatio) && aspectRatio >= 0.2 && aspectRatio <= 5) {
   stage.style.aspectRatio = String(aspectRatio)
  }
  const background = hexColor(slide.background)
  if (background) {
   stage.style.backgroundColor = background
   stage.style.color = slideForeground(background)
  }
  const flow = officeElement('div', 'office-slide-flow')
  for (const box of slide.boxes || []) {
   const positioned = slidePosition(box.position)
   let item
   if (box.type === 'image') {
    if (positioned) item = officeImage(box, 'office-slide-image')
   } else if (box.type === 'shape') {
    if (!positioned || !['rect', 'roundRect', 'ellipse'].includes(box.shape)) continue
    const fill = hexColor(box.fill), stroke = hexColor(box.stroke)
    if (!fill && !stroke) continue
    item = officeElement('div', 'office-slide-shape office-slide-shape-' + box.shape)
    item.setAttribute('aria-hidden', 'true')
    if (fill) item.style.backgroundColor = fill
    if (stroke) item.style.border = '1px solid ' + stroke
   } else if ((box.type === undefined || box.type === 'text') && typeof box.text === 'string') {
    item = officeElement(box.role === 'title' ? 'h3' : 'p', 'office-slide-text', box.text)
    if (!positioned) {
     flow.append(item)
     continue
    }
    if (Number.isFinite(box.font) && box.font >= 0.7 && box.font <= 16) item.style.fontSize = box.font + 'cqw'
    if (['left', 'center', 'right'].includes(box.align)) item.style.textAlign = box.align
   }
   if (!item) continue
   const [x, y, width, height] = box.position
   item.classList.add('office-slide-positioned')
   item.style.left = x * 100 + '%'
   item.style.top = y * 100 + '%'
   item.style.width = width * 100 + '%'
   item.style.height = height * 100 + '%'
   stage.append(item)
  }
  if (stage.childElementCount || background) frame.append(stage)
  if (flow.childElementCount) {
   if (stage.parentNode === frame) flow.prepend(officeElement('p', 'office-preview-notice', '未定位的文字'))
   frame.append(flow)
  }
  if (!frame.childElementCount) frame.append(officeElement('p', 'office-preview-empty', '这张幻灯片没有可预览的内容。'))
  if (truncated) frame.prepend(officeElement('p', 'office-preview-notice', '已达到预览上限，部分内容未显示。请打开原文件查看。'))
 }

 function renderPresentation(host, value, owner) {
  const { slides, aspectRatio } = value
  if (!slides.length) {
   host.append(officeElement('p', 'office-preview-empty', value.slideCount ? '没有可预览的幻灯片。' : '演示文稿没有幻灯片。'))
   return
  }
  const toolbar = officeElement('nav', 'office-slide-nav')
  toolbar.setAttribute('aria-label', '幻灯片导航')
  const prev = officeElement('button', '', '上一张')
  const next = officeElement('button', '', '下一张')
  prev.type = next.type = 'button'
  const status = officeElement('span', 'office-slide-status')
  status.setAttribute('aria-live', 'polite')
  status.setAttribute('aria-atomic', 'true')
  const frame = officeElement('section', 'office-slide-frame')
  toolbar.append(prev, status, next)
  host.append(toolbar, frame)
  const lazy = typeof value.loadSlide === 'function'
  if (lazy) activePresentations.set(owner, frame)
  let index = 0, generation = 0
  // Retain only the most recent fetched slide in addition to the original first slide.
  let cachedIndex = -1, cachedSlide, cachedTruncated = false

  async function loadSlide(requested, request, pageStatus) {
   const current = () => request === generation && activePresentations.get(owner) === frame && owner.isConnected && owner.contains(frame)
   try {
    const updated = await value.loadSlide(requested)
    if (!current()) return
    const slide = updated?.slides?.[requested]
    if (!slide || !Array.isArray(slide.boxes)) throw new Error('Invalid slide preview')
    const truncated = !value.truncated && updated.truncated === true
    frame.replaceChildren()
    drawSlide(frame, slide, aspectRatio, truncated)
    cachedIndex = requested
    cachedSlide = slide
    cachedTruncated = truncated
    status.textContent = pageStatus
   } catch {
    if (!current()) return
    status.textContent = pageStatus + ' · 加载失败'
    frame.replaceChildren(officeElement('p', 'office-preview-empty', '无法加载这张幻灯片。可切换后返回重试，或打开原文件。'))
   } finally {
    if (current()) frame.removeAttribute('aria-busy')
   }
  }

  function showSlide() {
   const request = ++generation
   const active = document.activeElement
   prev.disabled = index === 0
   next.disabled = index === slides.length - 1
   if (active === prev && prev.disabled && !next.disabled) next.focus()
   if (active === next && next.disabled && !prev.disabled) prev.focus()
   const label = '第 ' + (index + 1) + ' 张'
   const pageStatus = label + ' / 共 ' + slides.length + ' 张可预览'
   frame.setAttribute('aria-label', label + '幻灯片')
   frame.replaceChildren()
   if (!lazy || index === 0 || index === cachedIndex) {
    status.textContent = pageStatus
    frame.removeAttribute('aria-busy')
    const cached = index === cachedIndex
    drawSlide(frame, cached ? cachedSlide : slides[index], aspectRatio, cached && cachedTruncated)
   } else {
    status.textContent = pageStatus + ' · 加载中'
    frame.setAttribute('aria-busy', 'true')
    frame.append(officeElement('p', 'office-preview-empty', '正在加载幻灯片…'))
    void loadSlide(index, request, pageStatus)
   }
  }
  prev.addEventListener('click', () => { if (index > 0) { index--; showSlide() } })
  next.addEventListener('click', () => { if (index < slides.length - 1) { index++; showSlide() } })
  showSlide()
 }

 function renderOffice(host, value) {
  const preview = officeElement('section', 'office-preview')
  preview.setAttribute('aria-label', typeof value.title === 'string' && value.title ? value.title : 'Office 预览')
  if (value.notice) preview.append(officeElement('p', 'office-preview-notice', value.notice))
  if (value.truncated) preview.append(officeElement('p', 'office-preview-notice', '已达到预览上限，只显示部分内容。请打开原文件查看全部内容。'))
  if (value.kind === 'office-document') {
   const paper = officeElement('article', 'office-document')
   if (value.blocks.length) renderWord(paper, value.blocks)
   else paper.append(officeElement('p', 'office-preview-empty', '文档没有可预览的正文。'))
   preview.append(paper)
  } else renderPresentation(preview, value, host)
  host.append(preview)
 }

 function render(host,value){
  activePresentations.delete(host)
  const kind=value.kind
  if(kind==='office-document'||kind==='office-presentation'){renderOffice(host,value);return}
  if(kind==='markdown'&&window.renderMarkdown){const node=document.createElement('div');node.className='preview-markdown';node.innerHTML=window.renderMarkdown(value.text||'');if(window.highlightAll)window.highlightAll(node);host.append(node);return}
  if(['code','text','office'].includes(kind)){const pre=document.createElement('pre'),code=document.createElement('code');pre.className=kind==='code'?'preview-code':'preview-text';if(kind==='code'&&window.highlightCode)code.innerHTML=window.highlightCode(value.text||'',value.ext||'');else code.textContent=value.text||'';pre.append(code);host.append(pre);return}
  if(['image','pdf','audio','video'].includes(kind)){const node=document.createElement(kind==='image'?'img':kind==='pdf'?'iframe':kind);node.className=kind==='image'?'preview-image':kind==='pdf'?'preview-pdf':'preview-media';if(kind==='image')node.alt=value.name||'';if(kind==='pdf')node.title=value.name||'';if(kind==='audio'||kind==='video')node.controls=true;node.src=value.url;host.append(node);if(kind==='pdf')host.classList.add('is-fit');return}
  const note=document.createElement('p');note.textContent=value.notice||'此格式暂不支持内嵌预览，请使用系统程序打开';host.append(note)
 }
 window.filePreview={render}
})()
