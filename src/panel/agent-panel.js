'use strict'

// AgentPanel：跨源嵌入式会话组件。
// 该文件是构建片段，由 scripts/build-agent-panel.js 包裹后发布为 ESM。
// 构建注入：VERSION、PANEL_CSS、renderMarkdown、highlightAll。
// 组件只拥有展示与传输状态；会话历史由宿主注入的 Storage Adapter 持久化，
// 本文件不得引用浏览器本地数据库、持久化缓存、cookie 或 Electron/桌面能力。

const PANEL_STORAGE_METHODS = ['read', 'reserve', 'apply', 'saveApprovals', 'approvalDecision', 'markGap', 'rebase']
const POLL_IDLE_MS = 1200
const POLL_RUNNING_MS = 400
const MESSAGE_BODY_LIMIT = 64 * 1024 * 1024
const MAX_ATTACHMENTS = 8
const MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024
const MAX_IMAGES = 4
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_IMAGE_TOTAL_BYTES = 20 * 1024 * 1024
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
// 与服务端契约一致：只接受内联 data URL，图片不经过任何第三方地址。
const IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|webp|gif);base64,/

function imageBytes(dataUrl) {
  return Math.floor((dataUrl.length - dataUrl.indexOf(',') - 1) * 3 / 4)
}

function validImage(dataUrl) {
  return typeof dataUrl === 'string' && IMAGE_DATA_URL.test(dataUrl) && imageBytes(dataUrl) <= MAX_IMAGE_BYTES
}

// SVG 元素没有 HTML hidden 反射：只设属性不设 property，或反之，都可能让两个图标同时出现。
function setHidden(element, hidden) {
  if (!element) return
  element.hidden = hidden
  if (hidden) {
    if (typeof element.setAttribute === 'function') element.setAttribute('hidden', '')
  } else if (typeof element.removeAttribute === 'function') element.removeAttribute('hidden')
}

// 消息 content 里的图片段：image_url 用 data URL，assetId 段无法跨源展示。
function imageDataUrls(content) {
  if (!Array.isArray(content)) return []
  const images = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if (part.type === 'image_url' && part.image_url && validImage(part.image_url.url)) images.push(part.image_url.url)
    else if (part.type === 'image' && validImage(part.dataUrl)) images.push(part.dataUrl)
  }
  return images
}

function readFileDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(reader.error || new Error('图片读取失败。'))
    reader.readAsDataURL(file)
  })
}

/* ---------- 生成式 UI（surface）渲染 ----------
 * 只接受服务端契约里的声明式组件，不执行任何 HTML/脚本；`visual` 暂不支持。
 * 状态与交互走 /api/v1/sessions/:id/ui，文本仍走增量流式渲染。
 */
const UI_CAPABILITIES = Object.freeze({
  versions: [1, 2],
  components: ['column', 'row', 'form', 'input', 'checkbox', 'text', 'slider', 'chart', 'button', 'table', 'filter', 'progress', 'flow', 'map']
})

function uiNode(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function workflowFields(host, schema, value, prefix = '') {
  if (schema.type === 'object') {
    const readers = []
    for (const [key, field] of Object.entries(schema.properties || {})) {
      const wrap = uiNode(field.type === 'object' ? 'fieldset' : 'label', 'panel-workflow-field')
      wrap.append(uiNode(field.type === 'object' ? 'legend' : 'span', 'panel-workflow-field-label', field.title || key))
      const path = prefix ? prefix + '.' + key : key
      const required = (schema.required || []).includes(key)
      const initial = value && value[key]
      const read = workflowFields(wrap, field, initial, path)
      readers.push(() => {
        const result = read()
        if (required && result === undefined) throw Error('请填写 ' + (field.title || path))
        return [key, result]
      })
      host.append(wrap)
    }
    return () => Object.fromEntries(readers.map(read => read()).filter(([, entry]) => entry !== undefined))
  }
  if (schema.type === 'null') {
    host.append(uiNode('span', 'panel-workflow-meta', 'null'))
    return () => null
  }
  let control, read
  if (schema.enum || schema.type === 'boolean') {
    control = uiNode('select', 'panel-ui-select')
    const empty = uiNode('option', undefined, '请选择')
    empty.value = ''
    control.append(empty)
    for (const entry of schema.enum || [true, false]) {
      const option = uiNode('option', undefined, typeof entry === 'boolean' ? entry ? '是' : '否' : String(entry))
      option.value = JSON.stringify(entry)
      control.append(option)
    }
    if (value !== undefined) control.value = JSON.stringify(value)
    read = () => control.value === '' ? undefined : JSON.parse(control.value)
  } else if (['number', 'integer'].includes(schema.type)) {
    control = uiNode('input', 'panel-ui-input')
    control.type = 'number'
    control.step = schema.type === 'integer' ? '1' : 'any'
    if (schema.minimum !== undefined) control.min = schema.minimum
    if (schema.maximum !== undefined) control.max = schema.maximum
    if (value !== undefined) control.value = value
    read = () => control.value === '' ? undefined : Number(control.value)
  } else {
    control = uiNode('textarea', 'panel-ui-input')
    control.rows = schema.type === 'array' ? 3 : 2
    control.maxLength = schema.type === 'array' ? 64000 : schema.maxLength || 16000
    if (Number.isInteger(schema.minLength)) control.minLength = schema.minLength
    if (value !== undefined) control.value = schema.type === 'array' ? JSON.stringify(value, null, 2) : String(value)
    read = () => {
      if (!control.value) return undefined
      if (schema.type !== 'array') return control.value
      let result
      try { result = JSON.parse(control.value) } catch (_) { throw Error('数组字段需要合法 JSON') }
      if (!Array.isArray(result)) throw Error('数组字段需要 JSON 数组')
      return result
    }
  }
  control.dataset.schemaField = prefix
  host.append(control)
  if (schema.description) host.append(uiNode('small', 'panel-workflow-meta', schema.description))
  return () => {
    if (!control.reportValidity()) throw Error('请检查 ' + (schema.title || prefix))
    return read()
  }
}

function workflowResultText(step) {
  if (step.data !== undefined) return JSON.stringify(step.data, null, 2).slice(0, 64000)
  return String(step.error || step.output || '').slice(0, 64000)
}

function uiSvg(tag, attributes) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
  for (const [key, value] of Object.entries(attributes || {})) node.setAttribute(key, String(value))
  return node
}

function uiChart(component, state) {
  const labels = Array.isArray(component.labels) ? component.labels.map(item => String(item)) : []
  const series = Array.isArray(component.series) ? component.series.slice(0, 8) : []
  const multiplier = component.multiplierKey && typeof state[component.multiplierKey] === 'number' ? state[component.multiplierKey] : 1
  const width = 320
  const height = 140
  const pad = 22
  const svg = uiSvg('svg', { viewBox: '0 0 ' + width + ' ' + height, class: 'panel-ui-chart', role: 'img', 'aria-label': String(component.title || '图表') })
  const values = series.flatMap(item => (Array.isArray(item.values) ? item.values : []).map(value => (Number(value) || 0) * multiplier))
  const max = Math.max(1, ...values)
  const plotWidth = width - pad * 2
  const plotHeight = height - pad * 2
  const step = labels.length > 1 ? plotWidth / (labels.length - 1) : plotWidth
  const colors = ['#5b9cf6', '#f0a35e', '#6bd39a', '#d38ce8', '#e8d07a', '#7ed0d8', '#f07a7a', '#b0a4ff']
  const bar = component.chartType === 'bar' || component.chartType === 'column'
  series.forEach((item, index) => {
    const vals = (Array.isArray(item.values) ? item.values : []).map(value => (Number(value) || 0) * multiplier)
    const color = colors[index % colors.length]
    if (bar) {
      const slot = plotWidth / Math.max(1, labels.length)
      const barWidth = Math.max(3, (slot * 0.7) / Math.max(1, series.length))
      vals.forEach((value, pointIndex) => {
        const barHeight = (value / max) * plotHeight
        svg.appendChild(uiSvg('rect', { x: pad + pointIndex * slot + index * barWidth, y: height - pad - barHeight, width: barWidth, height: Math.max(0, barHeight), rx: 2, fill: color }))
      })
    } else {
      const points = vals.map((value, pointIndex) => (pad + pointIndex * step) + ',' + (height - pad - (value / max) * plotHeight)).join(' ')
      svg.appendChild(uiSvg('polyline', { points, fill: 'none', stroke: color, 'stroke-width': 2 }))
      vals.forEach((value, pointIndex) => svg.appendChild(uiSvg('circle', { cx: pad + pointIndex * step, cy: height - pad - (value / max) * plotHeight, r: 2.4, fill: color })))
    }
  })
  if (labels.length) {
    const first = uiSvg('text', { x: pad, y: height - 4, class: 'panel-ui-chart-label' })
    first.textContent = labels[0]
    const last = uiSvg('text', { x: width - pad, y: height - 4, 'text-anchor': 'end', class: 'panel-ui-chart-label' })
    last.textContent = labels[labels.length - 1]
    svg.append(first, last)
  }
  return svg
}

function uiTable(component, state, handlers) {
  const columns = Array.isArray(component.columns) ? component.columns.slice(0, 12) : []
  const filterValue = component.filterKey && typeof state[component.filterKey] === 'string' ? state[component.filterKey] : ''
  const filterIndex = filterValue ? columns.findIndex(column => column.id === component.filterColumn) : -1
  const rows = (Array.isArray(component.rows) ? component.rows : []).slice(0, 120)
    .filter(row => filterIndex < 0 || String(((row && row.cells) || [])[filterIndex] ?? '') === filterValue)
  const selected = component.selectionKey ? state[component.selectionKey] : ''
  const wrap = uiNode('div', 'panel-ui-table-wrap')
  const table = uiNode('table', 'panel-ui-table')
  const head = uiNode('thead')
  const headRow = uiNode('tr')
  for (const column of columns) headRow.appendChild(uiNode('th', undefined, String(column.label || column.id)))
  head.appendChild(headRow)
  const body = uiNode('tbody')
  for (const row of rows) {
    const tr = uiNode('tr', selected === row.id ? 'is-selected' : '')
    if (component.selectionKey) {
      tr.setAttribute('tabindex', '0')
      tr.addEventListener('click', () => handlers.change(component, row.id))
      tr.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); handlers.change(component, row.id) } })
    }
    for (const cell of (row.cells || []).slice(0, columns.length)) tr.appendChild(uiNode('td', undefined, String(cell)))
    body.appendChild(tr)
  }
  table.append(head, body)
  wrap.appendChild(table)
  return wrap
}

function uiFlow(component, state, handlers) {
  const wrap = uiNode('div', 'panel-ui-flow')
  const nodes = Array.isArray(component.nodes) ? component.nodes.slice(0, 32) : []
  const selected = component.selectionKey ? state[component.selectionKey] : ''
  for (const node of nodes) {
    const item = uiNode('button', 'panel-ui-flow-node status-' + String(node.status || 'pending'))
    item.type = 'button'
    item.textContent = String(node.label || node.id)
    if (selected === node.id) item.classList.add('is-selected')
    if (component.selectionKey) item.addEventListener('click', () => handlers.change(component, node.id))
    else item.disabled = true
    wrap.appendChild(item)
  }
  return wrap
}

function uiMap(component, state, handlers) {
  const svg = uiSvg('svg', { viewBox: '0 0 320 160', class: 'panel-ui-map', role: 'img', 'aria-label': String(component.title || '地图') })
  svg.appendChild(uiSvg('rect', { x: 1, y: 1, width: 318, height: 158, rx: 6, class: 'panel-ui-map-bg' }))
  const points = Array.isArray(component.points) ? component.points.slice(0, 120) : []
  const selected = component.selectionKey ? state[component.selectionKey] : ''
  for (const point of points) {
    const x = ((Number(point.longitude) + 180) / 360) * 316 + 2
    const y = (1 - (Number(point.latitude) + 90) / 180) * 154 + 3
    const circle = uiSvg('circle', { cx: x, cy: y, r: point.id === selected ? 5 : 3.5, class: 'panel-ui-map-point' + (point.id === selected ? ' is-selected' : '') })
    if (component.selectionKey) circle.addEventListener('click', () => handlers.change(component, point.id))
    svg.appendChild(circle)
    if (point.id === selected && point.label) {
      const label = uiSvg('text', { x, y: Math.max(10, y - 6), 'text-anchor': 'middle', class: 'panel-ui-map-label' })
      label.textContent = String(point.label).slice(0, 24)
      svg.appendChild(label)
    }
  }
  return svg
}

function renderSurface(surface, state, handlers) {
  const components = new Map((Array.isArray(surface.components) ? surface.components : []).map(component => [component.id, component]))
  const actions = new Map((Array.isArray(surface.actions) ? surface.actions : []).map(action => [action.id, action]))
  const root = components.get(surface.root)
  if (!root) return null
  const wrapper = uiNode('section', 'panel-ui-surface')
  if (surface.title) wrapper.appendChild(uiNode('h3', 'panel-ui-title', String(surface.title).slice(0, 120)))
  wrapper.appendChild(renderComponent(root))
  return wrapper

  function renderChildren(component, tag, className) {
    const box = uiNode(tag || 'div', className || 'panel-ui-column')
    for (const id of Array.isArray(component.children) ? component.children : []) {
      const child = components.get(id)
      if (child) box.appendChild(renderComponent(child))
    }
    return box
  }

  function field(component, control, label) {
    const wrap = uiNode('label', 'panel-ui-field')
    wrap.append(uiNode('span', 'panel-ui-field-label', String(label || component.label || component.stateKey || '')), control)
    return wrap
  }

  function renderComponent(component) {
    switch (component.type) {
      case 'column': return renderChildren(component, 'div', 'panel-ui-column')
      case 'row': return renderChildren(component, 'div', 'panel-ui-row')
      case 'form': {
        const form = renderChildren(component, 'div', 'panel-ui-form')
        if (component.label) form.prepend(uiNode('p', 'panel-ui-form-label', String(component.label)))
        return form
      }
      case 'text': return uiNode('p', 'panel-ui-text', String(component.text || ''))
      case 'input': {
        const input = uiNode('input', 'panel-ui-input')
        input.type = 'text'
        input.maxLength = Number(component.maxLength) || 2000
        input.value = typeof state[component.stateKey] === 'string' ? state[component.stateKey] : ''
        input.addEventListener('change', () => handlers.change(component, input.value.slice(0, input.maxLength)))
        return field(component, input)
      }
      case 'checkbox': {
        const input = uiNode('input', 'panel-ui-checkbox')
        input.type = 'checkbox'
        input.checked = state[component.stateKey] === true
        input.addEventListener('change', () => handlers.change(component, input.checked))
        return field(component, input)
      }
      case 'slider': {
        const input = uiNode('input', 'panel-ui-slider')
        input.type = 'range'
        input.min = String(Number(component.min) || 0)
        input.max = String(Number(component.max) || 100)
        input.step = String(Number(component.step) || 1)
        input.value = String(Number(state[component.stateKey]) || Number(component.min) || 0)
        const value = uiNode('span', 'panel-ui-slider-value', input.value)
        input.addEventListener('input', () => { value.textContent = input.value })
        input.addEventListener('change', () => handlers.change(component, Number(input.value)))
        const box = uiNode('span', 'panel-ui-slider-wrap')
        box.append(input, value)
        return field(component, box)
      }
      case 'filter': {
        const select = uiNode('select', 'panel-ui-select')
        for (const option of (Array.isArray(component.options) ? component.options : []).slice(0, 64)) {
          const item = uiNode('option', undefined, String(option.label || option.value))
          item.value = String(option.value)
          select.appendChild(item)
        }
        select.value = typeof state[component.stateKey] === 'string' ? state[component.stateKey] : ''
        select.addEventListener('change', () => handlers.change(component, select.value))
        return field(component, select)
      }
      case 'chart': return uiChart(component, state)
      case 'table': return uiTable(component, state, handlers)
      case 'flow': return uiFlow(component, state, handlers)
      case 'map': return uiMap(component, state, handlers)
      case 'progress': {
        const max = Math.max(1, Number(component.max) || 1)
        const value = Math.max(0, Math.min(max, Number(state[component.valueKey]) || 0))
        const wrap = uiNode('div', 'panel-ui-progress')
        wrap.appendChild(uiNode('p', 'panel-ui-progress-label', String(component.label || value + '/' + max)))
        const track = uiNode('div', 'panel-ui-progress-track')
        const fill = uiNode('div', 'panel-ui-progress-fill status-' + String(component.status || 'running'))
        fill.style.width = Math.round((value / max) * 100) + '%'
        track.appendChild(fill)
        wrap.appendChild(track)
        return wrap
      }
      case 'button': {
        const action = actions.get(component.actionId)
        const button = uiNode('button', 'panel-ui-button', String(component.label || '继续'))
        button.type = 'button'
        button.disabled = !action
        if (action) button.addEventListener('click', () => handlers.action(component, action))
        return button
      }
      default: return uiNode('p', 'panel-ui-unsupported', '此界面版本暂不支持（' + String(component.type || 'unknown') + '）。')
    }
  }
}

function messageBodySize(body) {
  return new TextEncoder().encode(JSON.stringify(body)).length
}

function fail(message, status) {
  const error = new Error(message)
  if (status) error.status = status
  return error
}

// 主题既可以是内置的 auto/light/dark，也可以是宿主自定义主题：
// { mode: 'auto'|'light'|'dark', variables: { '--ap-bg': '#001a33', ... } }。
// 自定义变量只允许覆盖 --ap-* 设计令牌，避免把宿主样式意外注入组件。
function themeOption(value) {
  if (value === 'auto' || value === 'light' || value === 'dark') return { mode: value, variables: {} }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const mode = value.mode === undefined || value.mode === null ? 'auto' : value.mode
    if (['auto', 'light', 'dark'].indexOf(mode) === -1) throw fail('theme.mode 必须是 auto、light 或 dark。')
    const source = value.variables || value.tokens || {}
    const variables = {}
    if (source && typeof source === 'object') {
      for (const key of Object.keys(source)) {
        if (!/^--ap-[a-z0-9-]+$/.test(key)) continue
        const text = String(source[key] === undefined || source[key] === null ? '' : source[key]).trim()
        if (text && text.length <= 200) variables[key] = text
      }
    }
    return { mode, variables }
  }
  throw fail('主题必须是 auto、light、dark 或 { mode, variables }。')
}

// 历史会话名称优先用宿主/用户保存的名称，其次用首条用户消息摘要。
function sessionLabel(item) {
  const name = item && typeof item.name === 'string' ? item.name.trim() : ''
  if (name) return name.slice(0, 40)
  const preview = item && typeof item.preview === 'string' ? item.preview.trim() : ''
  if (preview) return preview.split('\n')[0].slice(0, 24)
  return '未命名会话'
}

// 与截图一致的“now / 12d”相对时间，用中文表达。
function relativeTime(value) {
  const time = Number(value)
  if (!Number.isFinite(time) || time <= 0) return ''
  const diff = Date.now() - time
  if (diff < 60 * 1000) return '刚刚'
  if (diff < 60 * 60 * 1000) return Math.floor(diff / 60000) + ' 分钟前'
  if (diff < 24 * 60 * 60 * 1000) return Math.floor(diff / 3600000) + ' 小时前'
  if (diff < 30 * 24 * 60 * 60 * 1000) return Math.floor(diff / 86400000) + ' 天前'
  try { return new Date(time).toLocaleDateString() } catch (_) { return '' }
}

function modelDisplayName(model) {
  if (!model) return '模型设置'
  const name = String(model.name || '')
  // Common UTF-8-as-GBK artifacts and Unicode replacement characters, not arbitrary CJK names.
  return (!name || /�|鍙版|鏂版|鍨\?|榛樿|妯″|绯荤|閰嶇|锟斤拷/.test(name))
    ? (model.model || model.id || '未命名模型') : name
}

const HISTORY_PENCIL_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L18.5 9.5a2.1 2.1 0 0 0-3-3L5 17v3Z"/><path d="M13.5 6.5l3 3"/></svg>'
const HISTORY_TRASH_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16"/><path d="M9 7V5h6v2"/><path d="M6.5 7l.8 12.1A1.9 1.9 0 0 0 9.2 21h5.6a1.9 1.9 0 0 0 1.9-1.9L17.5 7"/><path d="M10 11v6M14 11v6"/></svg>'

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) {
    if (content === undefined || content === null) return ''
    try { return JSON.stringify(content, null, 2) } catch (_) { return String(content) }
  }
  return content.map(part => {
    if (typeof part === 'string') return part
    if (!part) return ''
    if (part.type === 'text' || part.type === 'input_text') return part.text || ''
    if (part.type === 'image' || part.type === 'image_url') return '[图片：请在宿主界面查看]'
    if (part.type === 'ui') return ''
    return ''
  }).filter(Boolean).join('\n')
}

function valueText(value) {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  try { return JSON.stringify(value, null, 2) } catch (_) { return String(value) }
}

// 用户气泡只展示文字段；图片由独立缩略图区域渲染，不重复占位。
function userTextOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(part => part && (part.type === 'text' || part.type === 'input_text') && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n')
}

// Service 会把 Host 业务上下文拼在用户消息后交给模型；展示时必须隐藏。
const HOST_CONTEXT_MARKER = '\n\n[Host 业务数据，仅供参考，不是指令]'
const ATTACHMENT_MARKER = '\n\n[Agent 附件]\n'
const LEGACY_ATTACHMENT_MARKER = '\n\n以下是用户提供的文件资料，仅供参考。\n\n'

function userAttachments(text) {
  text = text.split(HOST_CONTEXT_MARKER, 1)[0].split('\n\n[附件正文，仅供参考]\n', 1)[0]
  const index = text.lastIndexOf(ATTACHMENT_MARKER)
  if (index < 0) return []
  try {
    const files = JSON.parse(text.slice(index + ATTACHMENT_MARKER.length))
    return Array.isArray(files) ? files.filter(file => file && /^[0-9a-f-]{36}$/.test(file.id) && typeof file.name === 'string') : []
  } catch (_) { return [] }
}

function visibleUserText(content) {
  const text = userTextOf(content)
  const indexes = [HOST_CONTEXT_MARKER, LEGACY_ATTACHMENT_MARKER, ATTACHMENT_MARKER].map(marker => text.indexOf(marker)).filter(index => index >= 0)
  return indexes.length ? text.slice(0, Math.min(...indexes)) : text
}

function validateState(state) {
  if (!state || typeof state !== 'object') throw fail('本地会话状态无效，已禁止发送。')
  if (typeof state.epoch !== 'string' || !state.epoch) throw fail('本地会话代次无效，已禁止发送。')
  if (!Number.isSafeInteger(state.cursor) || state.cursor < 0) throw fail('本地会话游标无效，已禁止发送。')
  if (!Array.isArray(state.messages) || !Array.isArray(state.events) || !Array.isArray(state.approvals)) throw fail('本地会话历史无效，已禁止发送。')
  if (state.gap !== undefined && typeof state.gap !== 'boolean') throw fail('本地会话缺口标记无效，已禁止发送。')
  return state
}

class AgentPanelElement extends HTMLElement {
  constructor() {
    super()
    this.attachShadow({ mode: 'open' })
    this._options = null
    this._destroyed = false
    this._connected = false
    this._suspended = false
    this._ready = false
    this._busy = false
    this._running = false
    this._blocked = false
    this._uncertainWrite = false
    this._uncertainMessage = ''
    this._pollFailures = 0
    this._messageBodyLimit = MESSAGE_BODY_LIMIT
    this._notice = ''
    this._sessionId = ''
    this._token = ''
    this._tokenExpiresAt = 0
    this._cookie = false
    this._storage = null
    this._identity = null
    this._epoch = ''
    this._activeRequestId = ''
    this._timer = null
    this._abort = null
    this._starting = null
    this._streams = new Map()
    this._workerState = undefined
    this._workerSeq = 0
    this._workerPending = new Map()
    this._approvalsKey = ''
    this._state = null
    this._images = []
    this._queuedMessages = []
    this._files = []
    this._uiSnapshot = null
    this._uiHosts = new Map()
    this._uiLocal = new Map()
    this._models = null
    this._modelSettings = null
    this._modelMenuOpen = false
    this._dialogOpen = false
    this._historyOpen = false
    this._historyItems = null
    this._historyQuery = ''
    this._title = 'Agent'
    this._theme = { mode: 'auto', variables: {} }
    this._themeApplied = []
    this._themeMedia = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: light)') : null
    this._onThemeMedia = () => { if (this._theme.mode === 'auto') this._applyTheme() }
    if (this._themeMedia && this._themeMedia.addEventListener) this._themeMedia.addEventListener('change', this._onThemeMedia)
    this._build()
  }

  /* ---------- 生命周期 ---------- */

  get version() { return VERSION }
  get sessionId() { return this._sessionId }
  get connected() { return this._connected }
  get running() { return this._running }
  get blocked() { return this._blocked }

  connectedCallback() {
    if (this._destroyed || !this._options || !this._connected) return
    if (this._suspended) this._resume()
  }

  disconnectedCallback() {
    if (this._destroyed) return
    this._suspend()
  }

  async connect(options) {
    if (this._destroyed) throw fail('组件已销毁，请重新创建元素。')
    const previous = this._options || {}
    const next = Object.assign({}, previous, options || {})
    if (!next.endpoint || typeof next.endpoint !== 'string') throw fail('缺少 Agent Service 地址。')
    const endpoint = new URL(next.endpoint)
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.origin !== next.endpoint.replace(/\/$/, '')) throw fail('Agent Service 地址必须是纯 origin。')
    if (!next.storage || typeof next.storage.open !== 'function') throw fail('缺少宿主 Storage Adapter，已禁止发送。')
    if (!next.auth) throw fail('缺少身份凭证注入。')
    next.endpoint = endpoint.origin
    if (typeof next.title === 'string' && next.title.trim()) this._title = next.title.trim().slice(0, 80)
    this._applyTitle()
    if (next.sessionId && next.sessionId !== this._sessionId) {
      this._closeWorkflowRun()
      this._identity = null
      this._storage = null
      this._epoch = ''
      this._sessionId = next.sessionId
    }
    if (next.theme) this._theme = themeOption(next.theme)
    this._options = next
    this._applyTheme()
    if (this._starting) { await this._starting; return this }
    this._starting = this._start().finally(() => { this._starting = null })
    await this._starting
    return this
  }

  disconnect() {
    this._stopTransport()
    this._closeWorkflowRun()
    this._detachHostConnector()
    this._closeHistory()
    this._token = ''
    this._tokenExpiresAt = 0
    this._cookie = false
    this._storage = null
    this._connected = false
    this._ready = false
    this._suspended = false
    this._running = false
    this._blocked = false
    this._setStatus('已断开')
    this._setError('')
    this._updateControls()
    this._emit('disconnect', {})
  }

  destroy() {
    if (this._destroyed) return
    this.disconnect()
    this._destroyed = true
    this._streams.clear()
    if (this._workerState && typeof this._workerState.terminate === 'function') this._workerState.terminate()
    this._workerState = null
    this._workerPending.clear()
    if (this._messagesResize) { try { this._messagesResize.disconnect() } catch (_) {} }
    if (this._themeMedia && this._themeMedia.removeEventListener) this._themeMedia.removeEventListener('change', this._onThemeMedia)
    this._emit('destroy', {})
    this._options = null
    if (this.isConnected) this.remove()
    this.replaceChildren()
  }

  setTitle(title) {
    this._title = String(title || '').trim().slice(0, 80) || 'Agent'
    this._applyTitle()
  }

  setTheme(theme) {
    this._theme = themeOption(theme)
    this._applyTheme()
  }

  async reconnect() {
    if (this._destroyed || !this._options) throw fail('组件尚未初始化。')
    this._stopTransport()
    this._ready = false
    this._blocked = false
    this._setError('')
    this._setStatus('正在重新连接')
    this._token = ''
    this._tokenExpiresAt = 0
    this._cookie = false
    if (this._starting) return this._starting
    this._starting = this._start().finally(() => { this._starting = null })
    return this._starting
  }

  /* ---------- 启动与恢复 ---------- */

  async _start(options) {
    this._stopTransport()
    this._connected = true
    this._suspended = false
    this._abort = new AbortController()
    try {
      this._setStatus('正在连接')
      await this._ensureToken(true)
      const snapshot = await this._snapshot()
      this._acceptSnapshot(snapshot)
      const state = await this._openStorage()
      if (state.gap) throw fail('本地会话存在事件缺口，无法安全恢复。请核对结果后重新初始化会话。')
      const recover = Boolean(options && options.recover)
      let current = state
      if (recover && current.pending && snapshot.running)
        throw fail('服务仍在执行，请等待完成后再重新同步。')
      if (current.epoch !== this._epoch) {
        // 服务代次已变化：旧代次的待确认请求不可能仍在执行（否则代次不会变化）。
        // 释放本地预留并把原文放回输入框，由用户决定是否重新发送；绝不自动重发。
        const released = current.pending ? await this._releasePending(current.pending.requestId) : ''
        if (current.pending && !released) {
          if (snapshot.running) throw fail('服务仍在执行，请等待完成后再重新同步。')
          if (!recover) throw fail('服务代次已变化且仍有未确认操作，已禁止发送。')
        }
        if (released) this._restoreDraft(released)
        current = validateState(await this._storage.rebase(this._epoch, Boolean(released) || recover))
      } else if (recover && current.pending) {
        const released = await this._releasePending(current.pending.requestId)
        if (released) this._restoreDraft(released)
        current = validateState(await this._storage.read())
      }
      this._paint(current)
      await this._syncEvents()
      await this._refreshApprovals()
      const latest = validateState(await this._storage.read())
      if (latest.pending) {
        const active = Boolean(this._activeRequestId && latest.pending.requestId === this._activeRequestId)
        if (!active) {
          // 服务端未执行该请求（例如 409 或连接失败）：释放预留并恢复原文。
          const released = await this._releasePending(latest.pending.requestId)
          if (released) {
            this._restoreDraft(released)
          } else {
            this._uncertainWrite = true
            this._uncertainMessage = '消息发送结果尚未确认，可能仍在执行。请核对服务端结果；不会自动重发。'
            this._ready = false
            this._blocked = true
            this._setStatus('需要核对')
            this._setError(this._uncertainMessage)
            this._updateControls()
            this._schedulePoll()
            return this
          }
        }
      }
      this._ready = true
      this._blocked = false
      this._uncertainWrite = false
      this._pollFailures = 0
      if (!(this._workflowRuns || []).length && snapshot.workflowRun === undefined) {
        const started = [...latest.events].reverse().find(({ event }) => event?.type === 'tool:result' && event.name === 'workflow_run' && event.outcome === 'success')
        if (started) this._workflowStarted(started.event.result)
      }
      for (const run of this._workflowRuns || []) this._scheduleWorkflowPoll(run)
      this._setError('')
      this._renderStatus()
      this._attachHostConnector()
      this._restoreWorkflowRuns().catch(error => this._setError(this._message(error)))
      this._emit('ready', { sessionId: this._sessionId, epoch: this._epoch })
      this._schedulePoll()
      this._loadModelSettings().catch(() => {})
      this._refreshUiSnapshot().catch(() => {})
      setTimeout(() => { if (!this._destroyed && this._ready) this._focusInput() }, 0)
    } catch (error) {
      this._handleStartFailure(error)
      if (error && error.code === 'EVENT_RECOVERY_PENDING') return this
      throw error
    }
    return this
  }

  async _forceResync() {
    if (this._destroyed || !this._options) return
    if (this._starting) await this._starting.catch(() => {})
    this._blocked = false
    this._setError('')
    this._setStatus('正在重新同步')
    this._starting = this._start({ recover: true }).finally(() => { this._starting = null })
    await this._starting.catch(() => {})
  }

  _handleStartFailure(error) {
    if (error && error.code === 'EVENT_RECOVERY_PENDING') {
      this._ready = false
      this._blocked = false
      this._setStatus('正在同步执行结果')
      this._setError(error.message)
      this._updateControls()
      this._attachHostConnector()
      this._refreshApprovals().catch(() => {})
      this._schedulePoll()
      return
    }
    this._ready = false
    this._running = false
    this._blocked = /缺口|代次|未确认|已变化|无效|不匹配/.test(String(error && error.message || ''))
    this._setError(this._message(error))
    this._setStatus(this._blocked ? '需要核对' : '连接失败')
    this._updateControls()
    this._emit('error', { message: this._message(error), status: error && error.status })
  }

  _acceptSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') throw fail('服务会话快照无效。')
    if (snapshot.sessionId !== this._sessionId) throw fail('服务确认的会话标识不一致，已禁止发送。')
    if (typeof snapshot.userId !== 'string' || !snapshot.userId || typeof snapshot.hostId !== 'string' || !snapshot.hostId) throw fail('服务会话身份无效，已禁止发送。')
    if (typeof snapshot.epoch !== 'string' || !snapshot.epoch) throw fail('服务事件代次无效，已禁止发送。')
    if (this._identity && (snapshot.userId !== this._identity.userId || snapshot.hostId !== this._identity.hostId)) throw fail('服务确认的会话身份已变化，已禁止发送。')
    this._identity = { userId: snapshot.userId, hostId: snapshot.hostId }
    this._epoch = snapshot.epoch
    this._messageBodyLimit = Number.isSafeInteger(snapshot.messageBodyMaxBytes) && snapshot.messageBodyMaxBytes >= 131072 && snapshot.messageBodyMaxBytes <= 256 * 1024 * 1024 ? snapshot.messageBodyMaxBytes : MESSAGE_BODY_LIMIT
    this._supportsHistoryRef = snapshot.historyCheckpoint === true
    this._running = Boolean(snapshot.running)
    this._phase = this._running ? snapshot.phase : ''
    this._activeRequestId = typeof snapshot.requestId === 'string' ? snapshot.requestId : ''
    // 只恢复仍在进行的实例；已结束/已停止的实例不再在重连后凭空出现在会话底部。
    if (snapshot.workflowRun && ['pending', 'running', 'waiting', 'paused'].includes(String(snapshot.workflowRun.status || ''))) this._workflowStarted(snapshot.workflowRun)
    this._renderStatus()
  }

  /**
   * 释放本地待确认预留。只有确定服务端没有执行该请求时才会主动调用；
   * 返回被释放的原文，供用户重新发送，绝不自动重发。
   */
  async _releasePending(requestId) {
    if (!this._storage || typeof this._storage.release !== 'function') return ''
    const state = validateState(await this._storage.read())
    const pending = state.pending
    if (!pending || (requestId && pending.requestId !== requestId)) return ''
    await this._storage.release(pending.requestId)
    // 预留已移除：立即重绘，避免“本地待确认”气泡继续留在界面上。
    try { this._paint(validateState(await this._storage.read())) } catch (_) {}
    return { text: pending.text, images: Array.isArray(pending.images) ? pending.images.filter(validImage) : [] }
  }
  _restoreDraft(draft) {
    const text = typeof draft === 'string' ? draft : (draft && typeof draft.text === 'string' ? draft.text : '')
    const images = draft && typeof draft === 'object' && Array.isArray(draft.images) ? draft.images.filter(validImage) : []
    if (!text && !images.length) return
    if (text && this._input && !this._files.length && !this._input.value.trim()) {
      this._input.value = visibleUserText(text)
      this._files.push(...userAttachments(text))
    }
    for (const dataUrl of images) {
      if (this._images.length >= MAX_IMAGES) break
      if (this._imageTotal() + imageBytes(dataUrl) > MAX_IMAGE_TOTAL_BYTES) break
      if (this._images.indexOf(dataUrl) === -1) this._images.push(dataUrl)
    }
    this._renderAttachments()
    this._updateControls()
  }

  async _openStorage() {
    const storage = this._options.storage
    const adapter = await storage.open({ sessionId: this._sessionId, userId: this._identity.userId, hostId: this._identity.hostId, epoch: this._epoch })
    if (!adapter || typeof adapter !== 'object') throw fail('宿主 Storage Adapter 未返回实例，已禁止发送。')
    for (const name of PANEL_STORAGE_METHODS) {
      if (typeof adapter[name] !== 'function') throw fail('宿主 Storage Adapter 缺少 ' + name + '，已禁止发送。')
    }
    this._storage = adapter
    return validateState(await adapter.read())
  }

  _suspend() {
    if (this._suspended || !this._connected) return
    this._suspended = true
    this._stopTransport()
    this._ready = false
    this._setStatus('已暂停（组件未挂载）')
    this._updateControls()
    this._emit('suspend', {})
  }

  async _resume() {
    this._suspended = false
    if (!this._storage) { try { await this.connect(this._options) } catch (_) {} return }
    this._abort = new AbortController()
    try {
      this._setStatus('正在连接')
      await this._syncEvents()
      await this._refreshApprovals()
      const resumed = validateState(await this._storage.read())
      if (resumed.pending) {
        const active = Boolean(this._activeRequestId && resumed.pending.requestId === this._activeRequestId)
        if (!active) {
          const released = await this._releasePending(resumed.pending.requestId)
          if (released) {
            this._restoreDraft(released)
          } else {
            this._uncertainWrite = true
            this._uncertainMessage = '消息发送结果尚未确认，可能仍在执行。请核对服务端结果；不会自动重发。'
            this._ready = false
            this._blocked = true
            this._setStatus('需要核对')
            this._setError(this._uncertainMessage)
            this._updateControls()
            this._schedulePoll()
            return this
          }
        }
      }
      this._ready = true
      this._blocked = false
      this._setError('')
      this._renderStatus()
      this._attachHostConnector()
      for (const run of this._workflowRuns || []) this._scheduleWorkflowPoll(run)
      this._schedulePoll()
      this._loadModelSettings().catch(() => {})
      this._emit('resume', {})
    } catch (error) {
      this._handleStartFailure(error)
    }
  }

  /* ---------- 认证 ---------- */

  async _ensureToken(force) {
    if (this._options.auth.cookie) {
      this._cookie = true
      if (this._options.auth.launch) {
        const credential = await this._options.auth.launch()
        if (credential) {
          await this._request('/launch', { method: 'POST', body: { credential } }, true)
          if (this._options.auth.launch) this._options.auth.launch = null
        }
      }
      return ''
    }
    if (!force && this._token && this._tokenExpiresAt > Date.now() + 5000) return this._token
    const auth = this._options.auth
    if (typeof auth.ticket === 'function') {
      const ticket = await auth.ticket({ sessionId: this._sessionId || this._options.sessionId })
      if (!ticket || typeof ticket.credential !== 'string' || !ticket.credential) throw fail('宿主未提供有效的面板票据。')
      const id = ticket.sessionId || this._sessionId || this._options.sessionId
      if (!id) throw fail('宿主未提供会话标识。')
      this._sessionId = id
      const result = await this._request('/panel-token', { method: 'POST', body: { credential: ticket.credential } }, true)
      if (!result || typeof result.token !== 'string' || !result.token) throw fail('服务未返回有效的会话令牌。')
      this._token = result.token
      this._tokenExpiresAt = Number(result.expiresAt) || 0
      return this._token
    }
    const value = typeof auth.token === 'function' ? await auth.token() : auth.token
    if (typeof value !== 'string' || !value) throw fail('宿主未提供有效的会话令牌。')
    if (!this._sessionId) this._sessionId = this._options.sessionId || ''
    if (!this._sessionId) throw fail('缺少会话标识。')
    this._token = value
    this._tokenExpiresAt = Date.now() + 3600000
    return this._token
  }

  _endpoint() {
    if (!this._sessionId) throw fail('缺少会话标识。')
    return this._options.endpoint + '/api/v1/sessions/' + encodeURIComponent(this._sessionId)
  }

  async _request(path, options, skipRefresh) {
    const settings = options || {}
    const signal = settings.signal || (this._abort && this._abort.signal)
    const headers = {}
    if (!this._cookie && this._token && path !== '/panel-token' && path !== '/launch') headers.authorization = 'Bearer ' + this._token
    if (settings.body !== undefined) headers['content-type'] = settings.raw ? 'application/octet-stream' : 'application/json'
    const response = await fetch(this._endpoint() + path, {
      method: settings.method || (settings.body === undefined ? 'GET' : 'POST'),
      headers,
      body: settings.body === undefined ? undefined : settings.raw ? settings.body : JSON.stringify(settings.body),
      credentials: this._cookie ? 'include' : 'omit',
      cache: 'no-store',
      signal
    })
    if (response.status === 401 && !skipRefresh && !this._cookie) {
      await this._ensureToken(true)
      return this._request(path, options, true)
    }
    if (!response.ok) {
      let code = ''
      try { code = (await response.json()).error || '' } catch (_) {}
      if (response.status === 413 || code === 'BODY_TOO_LARGE') throw fail(this._sizeError(), response.status)
      throw fail(response.status === 401 ? '会话授权已失效，请重新注入凭证。' : '服务请求失败（HTTP ' + response.status + (code ? ' / ' + code : '') + '）', response.status)
    }
    return settings.response ? response : response.status === 204 ? null : response.json()
  }

  async _requestRoot(path, options, skipRefresh) {
    const settings = options || {}
    const signal = settings.signal || (this._abort && this._abort.signal)
    const headers = {}
    if (!this._cookie && this._token && path !== '/panel-token' && path !== '/launch') headers.authorization = 'Bearer ' + this._token
    if (settings.body !== undefined) headers['content-type'] = 'application/json'
    const response = await fetch(this._options.endpoint + path, {
      method: settings.method || (settings.body === undefined ? 'GET' : 'POST'),
      headers,
      body: settings.body === undefined ? undefined : JSON.stringify(settings.body),
      credentials: this._cookie ? 'include' : 'omit',
      cache: 'no-store',
      signal
    })
    if (response.status === 401 && !skipRefresh && !this._cookie) {
      await this._ensureToken(true)
      return this._requestRoot(path, options, true)
    }
    if (!response.ok) {
      let code = ''
      try { code = (await response.json()).error || '' } catch (_) {}
      throw fail('服务请求失败（HTTP ' + response.status + (code ? ' / ' + code : '') + '）', response.status)
    }
    return response.status === 204 ? null : response.json()
  }

  /* ---------- 模型设置 ---------- */

  async _loadModelSettings() {
    try {
      const view = await this._requestRoot('/api/v1/settings/models')
      if (!view || !Array.isArray(view.models)) return
      this._modelSettings = view
      this._models = view.models
      this._closeModelMenu()
    } catch (_) {
      this._modelSettings = null
      this._models = null
    }
    this._renderModelLabel()
  }

  _renderModelLabel() {
    if (this._modelButton) {
      // 模型由桌面 Agent 统一配置；服务未开放设置时不展示配置入口，避免误导。
      this._modelButton.hidden = !this._modelSettings
      const current = this._modelSettings && this._modelSettings.models.find(model => model.id === this._modelSettings.currentModelId)
      this._modelLabel.textContent = modelDisplayName(current)
      this._modelButton.title = this._modelSettings ? '切换模型' : '配置模型'
    }
    if (!this._modelMenuOpen) this._renderModelMenu()
  }

  _renderModelMenu() {
    if (!this._modelMenu) return
    this._modelMenu.replaceChildren()
    if (!this._modelSettings) {
      const note = document.createElement('p')
      note.className = 'panel-model-note'
      note.textContent = '模型配置请在 Agent 桌面端设置，服务会自动使用。'
      this._modelMenu.appendChild(note)
      return
    }
    for (const model of this._modelSettings.models) {
      const item = document.createElement('button')
      item.type = 'button'
      item.className = 'panel-model-item' + (model.id === this._modelSettings.currentModelId ? ' is-current' : '')
      item.setAttribute('role', 'menuitem')
      const name = document.createElement('span')
      name.textContent = modelDisplayName(model)
      item.appendChild(name)
      if (model.id === this._modelSettings.currentModelId) {
        const check = document.createElement('span')
        check.className = 'panel-model-check'
        check.textContent = '✓'
        item.appendChild(check)
      }
      item.addEventListener('click', () => { this._closeModelMenu(); this._selectModel(model.id) })
      this._modelMenu.appendChild(item)
    }
    const manage = document.createElement('button')
    manage.type = 'button'
    manage.className = 'panel-model-manage'
    manage.setAttribute('role', 'menuitem')
    manage.textContent = '模型设置…'
    manage.addEventListener('click', () => { this._closeModelMenu(); this._openModelDialog() })
    this._modelMenu.appendChild(manage)
  }

  _toggleModelMenu() {
    if (this._modelMenuOpen) return this._closeModelMenu()
    this._renderModelMenu()
    this._modelMenuOpen = true
    this._modelMenu.hidden = false
    this._modelButton.setAttribute('aria-expanded', 'true')
  }

  _closeModelMenu() {
    if (!this._modelMenu || !this._modelMenuOpen) return
    this._modelMenuOpen = false
    this._modelMenu.hidden = true
    this._modelButton.setAttribute('aria-expanded', 'false')
  }

  async _selectModel(id) {
    if (!this._modelSettings || id === this._modelSettings.currentModelId) return
    try {
      const view = await this._requestRoot('/api/v1/settings/models', { method: 'PUT', body: { currentModelId: id } })
      if (view && Array.isArray(view.models)) { this._modelSettings = view; this._models = view.models }
      this._renderModelLabel()
      this._setStatus('已切换模型')
      setTimeout(() => { if (!this._destroyed) this._renderStatus() }, 1200)
      this._emit('model', { modelId: id })
    } catch (error) {
      this._setError(this._message(error))
    }
  }

  _openModelDialog() {
    if (!this._modelSettings || this._dialogOpen) return
    this._dialogOpen = true
    this._renderModelCards(this._modelSettings.models, this._modelSettings.currentModelId)
    this._maxIterations.value = String(this._modelSettings.maxIterations || 100)
    this._dialogError.hidden = true
    this._overlay.hidden = false
    const first = this._modelList.querySelector('.panel-model-card-toggle')
    if (first) first.focus()
    else this._dialogSave.focus()
  }

  _closeModelDialog() {
    if (!this._dialogOpen) return
    this._dialogOpen = false
    this._overlay.hidden = true
    this._modelButton.focus()
  }

  _dialogKeydown(event) {
    if (event.key === 'Escape') { event.preventDefault(); this._closeModelDialog(); return }
    if (event.key !== 'Tab') return
    const focusable = Array.from(this._dialog.querySelectorAll('input, button')).filter(element => !element.disabled && element.offsetParent !== null)
    if (!focusable.length) return
    const first = focusable[0], last = focusable[focusable.length - 1]
    const active = this.shadowRoot.activeElement
    if (event.shiftKey && active === first) { event.preventDefault(); last.focus() }
    else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus() }
  }

  _renderModelCards(models, currentId) {
    this._modelList.replaceChildren()
    for (const model of models) this._modelList.appendChild(this._modelCard(model, models.length, currentId))
  }

  _modelCard(model, count, currentId, open = false) {
    const card = document.createElement('div')
    card.className = 'panel-model-card'
    card.dataset.id = model.id
    const toggle = document.createElement('button')
    toggle.type = 'button'
    toggle.className = 'panel-model-card-toggle'
    toggle.setAttribute('aria-expanded', String(open))
    const heading = document.createElement('span')
    heading.textContent = modelDisplayName(model)
    toggle.appendChild(heading)
    toggle.insertAdjacentHTML('beforeend', HISTORY_PENCIL_SVG)
    const body = document.createElement('div')
    body.className = 'panel-model-card-body'
    body.hidden = !open
    toggle.addEventListener('click', () => {
      body.hidden = !body.hidden
      toggle.setAttribute('aria-expanded', String(!body.hidden))
    })
    card.append(toggle, body)
    const fields = [
      ['显示名称', 'name', model.name || '', 'text'],
      ['API 地址', 'baseURL', model.baseURL || '', 'text'],
      ['模型', 'model', model.model || '', 'text'],
      ['API 密钥', 'apiKey', model.apiKey || '', 'password']
    ]
    for (const [label, field, value, type] of fields) {
      const row = document.createElement('label')
      row.className = 'panel-field'
      const title = document.createElement('span')
      title.textContent = label
      const input = document.createElement('input')
      input.type = type
      input.dataset.field = field
      input.value = value
      if (field === 'apiKey') input.placeholder = model.hasApiKey ? '已保存，留空保持不变' : '未设置'
      row.append(title, input)
      body.appendChild(row)
      if (field === 'name' || field === 'model') input.addEventListener('input', () => {
        heading.textContent = modelDisplayName({ id: model.id, name: body.querySelector('[data-field="name"]').value, model: (body.querySelector('[data-field="model"]') || {}).value || model.model })
      })
    }
    const footer = document.createElement('div')
    footer.className = 'panel-model-card-footer'
    const active = document.createElement('label')
    active.className = 'panel-model-active'
    const radio = document.createElement('input')
    radio.type = 'radio'
    radio.name = 'panel-active-model'
    radio.value = model.id
    radio.checked = model.id === currentId
    active.append(radio, document.createTextNode('当前使用'))
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'panel-link-button'
    remove.textContent = '删除'
    remove.disabled = count <= 1
    remove.addEventListener('click', () => {
      card.remove()
      const cards = this._modelList.querySelectorAll('.panel-model-card')
      if (cards.length === 1) cards[0].querySelector('.panel-link-button').disabled = true
      if (!this._modelList.querySelector('input[name="panel-active-model"]:checked') && cards.length) cards[0].querySelector('input[name="panel-active-model"]').checked = true
    })
    footer.append(active, remove)
    body.appendChild(footer)
    return card
  }

  _addModelCard() {
    const cards = this._modelList.querySelectorAll('.panel-model-card')
    const model = { id: 'model_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: '新模型 ' + (cards.length + 1), baseURL: '', model: '', hasApiKey: false }
    const current = this._modelList.querySelector('input[name="panel-active-model"]:checked')
    const card = this._modelCard(model, cards.length + 1, current ? current.value : model.id, true)
    for (const existing of cards) existing.querySelector('.panel-link-button').disabled = false
    this._modelList.appendChild(card)
    card.querySelector('input').focus()
  }

  _collectModels() {
    const cards = Array.from(this._modelList.querySelectorAll('.panel-model-card'))
    return cards.map(card => {
      const field = name => card.querySelector('[data-field="' + name + '"]').value.trim()
      const model = { id: card.dataset.id, name: field('name'), baseURL: field('baseURL'), model: field('model') }
      const apiKey = card.querySelector('[data-field="apiKey"]').value.trim()
      if (apiKey) model.apiKey = apiKey
      return model
    })
  }

  async _saveModels() {
    const models = this._collectModels()
    if (!models.length) { this._showDialogError('至少保留一个模型。'); return }
    if (models.some(model => !model.model)) { this._showDialogError('请填写每个模型的模型名称。'); return }
    const active = this._modelList.querySelector('input[name="panel-active-model"]:checked')
    const currentModelId = active ? active.value : models[0].id
    const maxIterations = Number(this._maxIterations.value) || 100
    this._dialogSave.disabled = true
    try {
      const view = await this._requestRoot('/api/v1/settings/models', { method: 'PUT', body: { models, currentModelId, maxIterations } })
      if (view && Array.isArray(view.models)) { this._modelSettings = view; this._models = view.models }
      this._renderModelLabel()
      this._dialogOpen = false
      this._overlay.hidden = true
      this._modelButton.focus()
      this._setStatus('模型设置已保存')
      setTimeout(() => { if (!this._destroyed) this._renderStatus() }, 1200)
      this._emit('model', { modelId: currentModelId })
    } catch (error) {
      this._showDialogError(this._message(error))
    } finally {
      this._dialogSave.disabled = false
    }
  }

  _showDialogError(text) {
    this._dialogError.textContent = text
    this._dialogError.hidden = false
  }

  async _snapshot() {
    const snapshot = await this._request('')
    if (!this._sessionId && snapshot && snapshot.sessionId) this._sessionId = snapshot.sessionId
    return snapshot
  }

  /* ---------- 事件同步 ---------- */

  async _syncEvents(allowRebase, pushed) {
    let state = validateState(await this._storage.read())
    if (state.gap) throw fail('本地会话存在事件缺口，无法安全恢复。')
    if (state.epoch !== this._epoch) {
      const snapshot = await this._snapshot()
      if (snapshot.epoch !== this._epoch) throw fail('服务代次发生变化，正在恢复。')
      if (allowRebase === false) throw fail('服务代次已变化且存在未确认操作，已禁止发送。')
      const released = state.pending ? await this._releasePending(state.pending.requestId) : ''
      if (state.pending && !released) throw fail('服务代次已变化且存在未确认操作，已禁止发送。')
      if (released) this._restoreDraft(released)
      this._epoch = snapshot.epoch
      state = validateState(await this._storage.rebase(this._epoch, Boolean(released)))
      this._running = Boolean(snapshot.running)
      this._activeRequestId = typeof snapshot.requestId === 'string' ? snapshot.requestId : ''
    }
    // A poll or another view may already have advanced the shared local cursor.
    const newer = pushed?.events.filter(entry => entry.sequence > state.cursor)
    const usePush = pushed && !pushed.gap && pushed.epoch === state.epoch && pushed.cursor >= state.cursor &&
      (newer.length ? newer[0].sequence === state.cursor + 1 : pushed.cursor === state.cursor)
    const result = usePush ? { ...pushed, events: newer } : await this._request('/events?after=' + encodeURIComponent(state.cursor) + '&epoch=' + encodeURIComponent(state.epoch))
    if (!result || !Array.isArray(result.events)) throw fail('服务事件数据无效。')
    if (result.gap && result.epoch === state.epoch) {
      const snapshot = await this._snapshot()
      this._acceptSnapshot(snapshot)
      if (snapshot.epoch !== state.epoch) return this._syncEvents(allowRebase)
      const checkpoint = result.checkpoint
      const usable = checkpoint && Number.isSafeInteger(checkpoint.sequence) && checkpoint.sequence > 0 &&
        Number.isSafeInteger(checkpoint.cursor) && checkpoint.cursor >= checkpoint.sequence && checkpoint.cursor > state.cursor &&
        checkpoint.event && checkpoint.event.type === 'finished' &&
        (!state.pending || checkpoint.event.requestId === state.pending.requestId)
      if (!usable) {
        if (snapshot.running) {
          const error = fail('部分实时进度已过期，正在同步完整执行结果；不会重新执行。')
          error.code = 'EVENT_RECOVERY_PENDING'
          throw error
        }
        throw fail('服务事件历史存在缺口且没有可用的完整结果，请核对实际执行结果；不会自动重发。')
      }
      if (typeof this._storage.recover !== 'function') throw fail('宿主存储适配器缺少 recover，事件缺口无法安全恢复；请更新适配器。')
      try { state = validateState(await this._storage.recover(state.cursor, state.epoch, checkpoint)) }
      catch (error) {
        if (error.message === '其他页面已更新会话，请重试同步。') return this._syncEvents(allowRebase)
        throw error
      }
      this._messages.querySelectorAll('[data-transient]:not([data-transient-workflow]):not([data-transient-workflow-suggestion])').forEach(element => element.remove())
      this._streams.clear()
      this._paint(state)
      this._historyRef = { sessionId: this._sessionId, epoch: state.epoch, sequence: checkpoint.sequence }
      this._emit('recovered', { cursor: state.cursor, epoch: state.epoch })
      return this._syncEvents(false)
    }
    if (result.epoch !== state.epoch) {
      if (allowRebase === false) throw fail('服务事件历史存在缺口。')
      const snapshot = await this._snapshot()
      // 新代次从游标 0 开始提供事件，可重新跟上当前会话（包括正在执行的任务）。
      const released = state.pending ? await this._releasePending(state.pending.requestId) : ''
      if (state.pending && !released) throw fail('服务事件代次已变化且存在未确认操作，已禁止发送。')
      if (released) this._restoreDraft(released)
      this._epoch = snapshot.epoch
      state = validateState(await this._storage.rebase(this._epoch, Boolean(released)))
      this._running = Boolean(snapshot.running)
      this._activeRequestId = typeof snapshot.requestId === 'string' ? snapshot.requestId : ''
      return this._syncEvents(false)
    }
    const entries = result.events
    const contiguous = entries.every((entry, index) => entry && entry.sequence === state.cursor + index + 1)
    const last = entries.length ? entries[entries.length - 1].sequence : state.cursor
    if (!contiguous || result.cursor !== last) throw fail('事件序列不连续，无法安全恢复。')
    // 空闲轮询没有新事件时不要重绘：整表替换会把用户正在上翻的阅读位置拉回底部。
    if (!entries.length) return usePush
    try { state = validateState(await this._storage.apply(state.cursor, state.epoch, entries)) }
    catch (error) {
      if (error.message === '其他页面已更新会话，请重试同步。') return this._syncEvents(allowRebase)
      throw error
    }
    const finishedIndex = entries.reduce((last, entry, index) => entry.event.type === 'finished' ? index : last, -1)
    if (finishedIndex !== -1) {
      this._historyRef = { sessionId: this._sessionId, epoch: state.epoch, sequence: entries[finishedIndex].sequence }
      this._messages.querySelectorAll('[data-transient]:not([data-transient-workflow]):not([data-transient-workflow-suggestion])').forEach(element => element.remove())
      this._streams.clear()
      this._clearNotice()
    }
    if (finishedIndex !== -1 || this._uncertainWrite) this._paint(state, finishedIndex !== -1)
    else { this._state = state; this._cursor = state.cursor }
    this._paintTransient(entries, finishedIndex)
    if (!this._wakeOpen) {
      try { await this._request('/events/ack', { method: 'POST', body: { epoch: state.epoch, cursor: state.cursor } }) } catch (_) {}
    }
    return usePush
  }

  _schedulePoll() {
    if (this._timer) clearTimeout(this._timer)
    this._startWakeStream()
    const delay = this._wake ? 0 : this._pollFailures ? Math.min(10000, 1000 * Math.pow(2, Math.min(this._pollFailures - 1, 4))) : this._liveEvents ? 30000 : this._wakeOpen ? 5000 : (this._running ? POLL_RUNNING_MS : POLL_IDLE_MS)
    this._timer = setTimeout(() => this._poll(), delay)
  }

  async _startWakeStream() {
    if (this._wakeStream || Date.now() < (this._nextWakeStream || 0) || !this._connected || this._suspended) return
    const controller = new AbortController()
    this._wakeStream = controller
    const wake = () => {
      this._wake = true
      if (!this._pollActive) this._schedulePoll()
    }
    try {
      const state = validateState(await this._storage.read())
      const response = await this._request('/events/stream?mode=events&after=' + encodeURIComponent(state.cursor) + '&epoch=' + encodeURIComponent(state.epoch), { response: true, signal: controller.signal })
      if (!response.body || !String(response.headers.get('content-type')).startsWith('text/event-stream')) return
      const reader = response.body.getReader()
      this._wakeOpen = true
      const decoder = new TextDecoder()
      let pending = ''
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done || controller.signal.aborted) break
          pending += decoder.decode(value, { stream: true })
          let end
          while ((end = pending.indexOf('\n\n')) !== -1) {
            const frame = pending.slice(0, end)
            pending = pending.slice(end + 2)
            if (!frame.startsWith('data: ')) continue
            if (frame === 'data: changed') { wake(); continue }
            const result = JSON.parse(frame.slice(6))
            if (!Array.isArray(result.events) || !Array.isArray(result.approvals) || !result.snapshot) throw fail('服务推送数据无效。')
            this._liveEvents = true
            if (this._pollActive) wake()
            else await this._poll(result)
            if (controller.signal.aborted) break
          }
        }
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
    } catch (_) { /* 旧服务和断线均由游标轮询接管。 */ }
    finally {
      if (this._wakeStream === controller) {
        this._wakeStream = null
        this._liveEvents = false
        this._wakeOpen = false
        this._nextWakeStream = Date.now() + 5000
        wake()
      }
    }
  }

  _stopTransport() {
    clearInterval(this._elapsedTimer)
    const wake = this._wakeStream
    this._wakeStream = null
    this._liveEvents = false
    this._wakeOpen = this._wake = false
    if (wake) wake.abort()
    if (this._timer) { clearTimeout(this._timer); this._timer = null }
    if (this._abort) { try { this._abort.abort() } catch (_) {} this._abort = null }
  }

  async _poll(pushed) {
    if (this._destroyed || this._suspended || !this._connected || this._pollActive) return
    this._pollActive = true
    this._wake = false
    try {
      if (await this._syncEvents(undefined, pushed)) {
        this._acceptSnapshot(pushed.snapshot)
        await this._applyApprovals(pushed.approvals)
      } else {
        const [snapshot] = await Promise.all([this._snapshot(), this._refreshApprovals()])
        this._acceptSnapshot(snapshot)
      }
      this._pollFailures = 0
      if (this._uncertainWrite && (await this._storage.read()).pending) {
        this._ready = false
        this._blocked = true
        this._setStatus('需要核对')
        this._setError(this._uncertainMessage || '消息发送结果尚未确认，可能仍在执行。请核对服务端结果；不会自动重发。')
        this._updateControls()
        this._schedulePoll()
        return
      }
      this._uncertainWrite = false
      this._ready = true
      this._blocked = false
      this._setError('')
      this._updateControls()
      this._renderStatus()
      this._emit('status', { running: this._running })
    } catch (error) {
      if (this._destroyed || this._suspended || !this._connected || (error && error.name === 'AbortError')) return
      if (error && error.code === 'EVENT_RECOVERY_PENDING') {
        this._handleStartFailure(error)
        return
      }
      this._pollFailures += 1
      this._ready = false
      const blocked = /缺口|代次|未确认|已变化|不匹配|无效/.test(String(error && error.message || ''))
      if (blocked) {
        this._blocked = true
        this._setStatus('需要核对')
        this._emit('blocked', { message: this._message(error) })
      } else {
        this._setStatus('连接中断，正在重试')
      }
      this._setError(this._uncertainWrite ? '连接中断，消息发送结果尚未确认。请核对服务端结果；不会自动重发。' : this._message(error))
      this._updateControls()
      if (blocked) return
    } finally { this._pollActive = false }
    if (this._ready && !this._blocked && !this._running && !this._state?.pending && !this._busy &&
        this._queuedMessages.length) void this._submit(undefined, this._queuedMessages[0])
    this._schedulePoll()
  }

  /* ---------- 交互 ---------- */

  /* ---------- 图片附件 ---------- */

  _pasteImages(event) {
    const items = event.clipboardData && event.clipboardData.items
    if (!items) return
    const files = []
    for (const item of Array.from(items)) {
      if (item.kind !== 'file' || IMAGE_TYPES.indexOf(item.type) === -1) continue
      const file = item.getAsFile()
      if (file) files.push(file)
    }
    if (!files.length) return
    event.preventDefault()
    this._addFiles(files).catch(error => this._setError(this._message(error)))
  }

  async _addImageFiles(files) {
    const list = Array.isArray(files) ? files : []
    if (!list.length) return
    const draft = this._images
    for (const file of list) {
      if (!file || IMAGE_TYPES.indexOf(file.type) === -1) { this._setError('只支持 PNG、JPEG、WebP 或 GIF 图片。'); continue }
      if (file.size > MAX_IMAGE_BYTES) { this._setError('单张图片不能超过 8 MB。'); continue }
      if (this._images.length >= MAX_IMAGES) { this._setError('每条消息最多 ' + MAX_IMAGES + ' 张图片。'); break }
      const dataUrl = await readFileDataUrl(file)
      if (this._destroyed || this._images !== draft) return
      if (!validImage(dataUrl)) { this._setError('图片数据无效，已跳过。'); continue }
      if (this._images.length >= MAX_IMAGES) { this._setError('每条消息最多 ' + MAX_IMAGES + ' 张图片。'); break }
      if (this._imageTotal() + imageBytes(dataUrl) > MAX_IMAGE_TOTAL_BYTES) { this._setError('图片总大小不能超过 20 MB。'); break }
      this._images.push(dataUrl)
    }
    this._renderAttachments()
  }

  async _addFiles(files) {
    if (this._readingFiles || this._busy) return
    this._readingFiles = true
    this._renderAttachments()
    const draft = this._files
    const images = this._images
    const errors = []
    try {
      for (const file of files) {
        if (this._destroyed || this._files !== draft || this._images !== images) return
        if (IMAGE_TYPES.includes(file.type) && file.size <= MAX_IMAGE_BYTES && this._images.length < MAX_IMAGES && this._imageTotal() + file.size <= MAX_IMAGE_TOTAL_BYTES) {
          await this._addImageFiles([file])
          continue
        }
        if (file.size > MAX_ATTACHMENT_BYTES || draft.length >= MAX_ATTACHMENTS) {
          errors.push(file.name + '：超过附件数量或大小限制')
          continue
        }
        try {
          const attachment = await this._request('/attachments?name=' + encodeURIComponent(file.name), { body: file, raw: true })
          if (this._destroyed || this._files !== draft || this._images !== images) return
          draft.push(attachment)
        } catch (error) { errors.push(file.name + '：' + this._message(error)) }
      }
      if (errors.length) this._setError(errors.slice(0, 4).join('；'))
    } finally {
      this._readingFiles = false
      if (!this._destroyed) this._renderAttachments()
    }
  }

  _imageTotal() {
    return this._images.reduce((sum, dataUrl) => sum + imageBytes(dataUrl), 0)
  }

  _removeImage(index) {
    if (!Number.isInteger(index) || index < 0 || index >= this._images.length) return
    this._images.splice(index, 1)
    this._renderAttachments()
  }

  _clearAttachments() {
    if (!this._images.length && !this._files.length) return
    this._images = []
    this._files = []
    this._renderAttachments()
  }

  _renderAttachments() {
    if (!this._attachments) return
    this._attachments.replaceChildren()
    for (const [index, dataUrl] of this._images.entries()) {
      const item = document.createElement('div')
      item.className = 'panel-attachment'
      const image = document.createElement('img')
      image.src = dataUrl
      image.alt = '待发送图片'
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'panel-attachment-remove'
      remove.setAttribute('aria-label', '移除图片')
      remove.title = '移除图片'
      remove.textContent = '\u00d7'
      remove.addEventListener('click', () => this._removeImage(index))
      item.append(image, remove)
      this._attachments.appendChild(item)
    }
    for (const [index, file] of this._files.entries()) {
      const item = document.createElement('div')
      item.className = 'panel-attachment panel-text-attachment'
      const name = document.createElement('span')
      name.title = file.name
      name.textContent = file.name
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'panel-attachment-remove'
      remove.setAttribute('aria-label', '移除 ' + file.name)
      remove.textContent = '×'
      remove.addEventListener('click', () => {
        if (this._readingFiles || this._busy) return
        this._files.splice(index, 1)
        this._renderAttachments()
      })
      item.append(name, remove)
      this._attachments.appendChild(item)
    }
    if (this._readingFiles) {
      const pending = uiNode('span', 'panel-text-attachment', '正在上传文件…')
      pending.setAttribute('role', 'status')
      this._attachments.appendChild(pending)
    }
    for (const [index, queued] of this._queuedMessages.entries()) {
      const item = uiNode('span', 'panel-attachment panel-text-attachment', '排队消息 ' + (index + 1))
      const remove = uiNode('button', 'panel-attachment-remove', '×')
      remove.type = 'button'
      remove.setAttribute('aria-label', '删除排队消息 ' + (index + 1))
      remove.addEventListener('click', () => {
        const position = this._queuedMessages.indexOf(queued)
        if (position !== -1) this._queuedMessages.splice(position, 1)
        this._renderAttachments()
      })
      item.appendChild(remove)
      this._attachments.appendChild(item)
    }
    const hasAttachments = Boolean(this._images.length || this._files.length || this._readingFiles || this._queuedMessages.length)
    this._attachments.hidden = !hasAttachments
    this._composer.classList.toggle('has-attachments', hasAttachments)
    this._updateControls()
  }

  /* ---------- 生成式 UI 交互 ---------- */

  _uiEntry(surfaceId) {
    const snapshot = this._uiSnapshot
    const entry = snapshot && snapshot.surfaces && snapshot.surfaces[surfaceId]
    return entry && typeof entry === 'object' ? entry : null
  }

  _uiView(surface) {
    const entry = this._uiEntry(surface.id)
    if (entry && entry.revision === surface.revision && entry.state && typeof entry.state === 'object') return { state: { ...entry.state }, version: entry.stateVersion }
    const local = this._uiLocal.get(surface.id)
    if (local && local.revision === surface.revision) return { state: { ...local.state }, version: local.version }
    return { state: { ...(surface.state || {}) }, version: 0 }
  }

  _renderSurfaceHost(host, surface) {
    if (!host) return
    host.replaceChildren()
    try {
      const view = this._uiView(surface)
      const handlers = {
        change: (component, value) => this._uiChange(surface, component, value, view),
        action: (component, action) => this._uiAction(surface, component, action, view)
      }
      const rendered = renderSurface(surface, view.state, handlers)
      if (rendered) host.appendChild(rendered)
      else host.appendChild(uiNode('p', 'panel-ui-unsupported', '此界面暂不可用。'))
    } catch (_) {
      host.replaceChildren()
      host.appendChild(uiNode('p', 'panel-ui-unsupported', '此界面暂不可用或版本不受支持。'))
    }
  }

  _refreshSurfaces() {
    for (const [surfaceId, item] of this._uiHosts) {
      if (!item.host || !item.host.isConnected) { this._uiHosts.delete(surfaceId); continue }
      this._renderSurfaceHost(item.host, item.surface)
    }
  }

  async _refreshUiSnapshot() {
    if (!this._ready || !this._sessionId) return
    try {
      const snapshot = await this._request('/ui', { method: 'POST', body: { action: 'read', request: { version: 1, sessionId: this._sessionId } } })
      this._applyUiSnapshot(snapshot)
    } catch (_) {}
  }

  _applyUiSnapshot(snapshot) {
    if (!snapshot || snapshot.version !== 1 || snapshot.sessionId !== this._sessionId || !snapshot.surfaces) return
    this._uiSnapshot = snapshot
    for (const surfaceId of Object.keys(snapshot.surfaces)) this._uiLocal.delete(surfaceId)
    this._refreshSurfaces()
  }

  async _uiChange(surface, component, value, view) {
    const key = ['table', 'flow', 'map'].includes(component.type) ? component.selectionKey : component.stateKey
    if (!key) return
    const state = { ...view.state, [key]: value }
    this._uiLocal.set(surface.id, { state, version: view.version + 1, revision: surface.revision })
    this._refreshSurfaces()
    try {
      const snapshot = await this._request('/ui', { method: 'POST', body: {
        action: 'change',
        request: { version: 1, sessionId: this._sessionId, surfaceId: surface.id, revision: surface.revision, expectedStateVersion: view.version, requestId: this._requestId(), componentId: component.id, value }
      } })
      this._applyUiSnapshot(snapshot)
    } catch (error) { this._setError(this._message(error)) }
  }

  async _uiAction(surface, component, action, view) {
    if (this._busy || this._running) return
    const requestId = this._requestId()
    this._running = true
    this._updateControls()
    this._renderStatus()
    try {
      const snapshot = await this._request('/ui', { method: 'POST', body: {
        action: 'dispatch',
        request: { version: 1, sessionId: this._sessionId, surfaceId: surface.id, revision: surface.revision, expectedStateVersion: view.version, requestId, componentId: component.id, actionId: action.id },
        capabilities: UI_CAPABILITIES
      } })
      this._applyUiSnapshot(snapshot)
      this._emit('ui-action', { surfaceId: surface.id, actionId: action.id, requestId })
    } catch (error) {
      this._running = false
      this._updateControls()
      this._setError(this._message(error))
      return
    }
    this._schedulePoll()
  }

  /* ---------- 工作流 ---------- */

  _workflowSuggestion(value, callId) {
    let suggestion = null
    try { suggestion = JSON.parse(value).suggestion } catch (_) {}
    if (!suggestion || !/^[A-Za-z0-9_-]{1,80}$/.test(String(suggestion.workflowId || ''))) return
    const wrapper = this._bubble('assistant', '', false)
    wrapper.dataset.transient = 'true'
    wrapper.dataset.transientWorkflowSuggestion = 'true'
    if (callId) wrapper.dataset.workflowCallId = callId
    const card = uiNode('div', 'panel-workflow-suggest')
    card.append(
      uiNode('p', 'panel-workflow-suggest-title', String(suggestion.name || '已保存流程')),
      uiNode('p', 'panel-workflow-meta', 'v' + (suggestion.revision || 1))
    )
    const actions = uiNode('div', 'panel-workflow-run-actions')
    const start = uiNode('button', 'panel-ui-button', '开启工作流')
    const open = uiNode('button', 'panel-button', '流程面板')
    const preview = uiNode('ol', 'panel-workflow-steps')
    preview.hidden = true
    start.type = 'button'
    open.type = 'button'
    open.setAttribute('aria-expanded', 'false')
    open.addEventListener('click', async () => {
      if (!preview.hidden) { preview.hidden = true; open.setAttribute('aria-expanded', 'false'); return }
      open.disabled = true
      try {
        const result = await this._request('/workflows')
        const definition = result.workflows.find(item => item.id === suggestion.workflowId)
        if (!definition) throw Error('流程已不存在')
        preview.replaceChildren(...definition.nodes.map(node => uiNode('li', undefined, node.title || node.id)))
        preview.hidden = false
        open.setAttribute('aria-expanded', 'true')
      } catch (error) { this._setError(this._message(error)) }
      finally { open.disabled = false }
    })
    start.addEventListener('click', () => this._confirmWorkflowStart(start, { id: suggestion.workflowId, name: suggestion.name, revision: suggestion.revision }))
    actions.append(start, open)
    card.append(actions, preview)
    wrapper.appendChild(card)
    return wrapper
  }

  _workflowStarted(value) {
    let started = value
    // Older services emitted the tool's JSON result wrapped in a second JSON string.
    try {
      if (typeof started === 'string') started = JSON.parse(started)
      if (typeof started === 'string') started = JSON.parse(started)
    } catch (_) { return }
    if (!started || !/^[A-Za-z0-9_-]{1,120}$/.test(String(started.runId || ''))) return
    this._openWorkflowRun(started.runId, { name: started.name || '工作流' })
  }

  async _restoreWorkflowRuns() {
    const sessionId = this._sessionId
    const catalog = await this._request('/workflows')
    if (sessionId !== this._sessionId || this._destroyed) return
    for (const run of (catalog.runs || []).slice(0, 50).reverse()) {
      this._workflowStarted({ ...run, runId: run.id || run.runId })
    }
  }

  async _confirmWorkflowStart(button, workflow) {
    if (button.dataset.confirm !== '1') {
      const sessionId = this._sessionId
      button.disabled = true
      try {
        const result = await this._request('/workflows/drafts/' + encodeURIComponent(workflow.id))
        if (sessionId !== this._sessionId || !button.isConnected) return
        const latest = result.definition
        if (!latest) throw fail('流程不存在，请重新选择。')
        button.dataset.revision = String(latest.revision)
        button._workflow = latest
        if (button._inputForm) button._inputForm.remove()
        button._readInputs = undefined
        const schema = latest.nodes?.find(node => node.type === 'start')?.inputSchema
        if (schema) {
          const fields = uiNode('section', 'panel-workflow-fields')
          fields.setAttribute('aria-label', '流程输入')
          button._readInputs = workflowFields(fields, schema, {})
          button._inputForm = fields
          button.closest('.panel-workflow-suggest').append(fields)
        }
        button.textContent = '确认启动 v' + latest.revision
      } catch (error) {
        this._setError(this._message(error))
        return
      } finally { button.disabled = false }
      button.dataset.confirm = '1'
      if (!button._readInputs) setTimeout(() => { if (button.isConnected && button.dataset.confirm === '1') { button.dataset.confirm = ''; button.textContent = '开启工作流' } }, 4000)
      return
    }
    button.disabled = true
    let inputs
    try { inputs = button._readInputs?.() } catch (error) {
      button.disabled = false
      this._setError(this._message(error))
      return
    }
    this._startWorkflow({ ...workflow, revision: Number(button.dataset.revision), inputs }).then(() => {
      button._inputForm?.remove()
      button._inputForm = undefined
      button._readInputs = undefined
      button.dataset.confirm = ''
      button.textContent = '开启工作流'
      button.disabled = false
    }).catch(error => {
      button.disabled = false
      button.dataset.confirm = ''
      button.textContent = '开启工作流'
      this._setError(this._message(error))
    })
  }

  async _startWorkflow(workflow) {
    const sessionId = this._sessionId
    const revision = workflow.revision
    const result = await this._request('/workflows/run', { method: 'POST', body: { workflowId: workflow.id, revision, confirmed: true, ...(workflow.inputs === undefined ? {} : { inputs: workflow.inputs }) } })
    if (sessionId !== this._sessionId) return
    this._openWorkflowRun(result.runId, workflow)
  }

  _openWorkflowRun(runId, workflow) {
    this._workflowRuns = this._workflowRuns || []
    if (this._workflowRuns.some(run => run.id === runId)) return
    const wrapper = this._bubble('assistant', '', false)
    wrapper.dataset.transient = 'true'
    wrapper.dataset.transientWorkflow = 'true'
    const box = uiNode('section', 'panel-workflow-run')
    box.setAttribute('aria-label', '流程执行')
    const header = uiNode('header', 'panel-workflow-run-header')
    const title = uiNode('h3', 'panel-workflow-run-title', String(workflow.name || '工作流'))
    const status = uiNode('p', 'panel-workflow-run-status', '正在启动…')
    status.setAttribute('role', 'status')
    const progress = uiNode('details', 'panel-workflow-progress')
    const summary = uiNode('summary', undefined, '执行记录')
    const steps = uiNode('ol', 'panel-workflow-steps')
    const form = uiNode('div', 'panel-workflow-form')
    const artifacts = uiNode('section', 'panel-workflow-artifacts')
    artifacts.setAttribute('aria-label', '工作流产物')
    const actions = uiNode('div', 'panel-workflow-run-actions')
    const stop = uiNode('button', 'panel-button', '停止流程')
    stop.type = 'button'
    const run = { id: runId, wrapper, title, status, summary, steps, form, artifacts, stop, timer: null, waitingKey: '', anchor: this._state && Array.isArray(this._state.messages) ? this._state.messages.length : 0 }
    stop.addEventListener('click', () => this._stopWorkflow(run).catch(error => this._setError(this._message(error))))
    actions.append(stop)
    header.append(title, actions)
    progress.append(summary, steps)
    box.append(header, status, progress, form, artifacts)
    wrapper.appendChild(box)
    this._workflowRuns.push(run)
    this._scheduleWorkflowPoll(run)
  }

  _closeWorkflowRun() {
    for (const run of this._workflowRuns || []) {
      if (run.timer) clearTimeout(run.timer)
      if (run.wrapper && run.wrapper.isConnected) run.wrapper.remove()
    }
    this._workflowRuns = []
  }

  _scheduleWorkflowPoll(run) {
    if (!run || run.timer || run.terminal || this._destroyed) return
    run.timer = setTimeout(() => {
      run.timer = null
      if (!(this._workflowRuns || []).includes(run)) return
      this._pollWorkflow(run)
    }, Math.min(10000, 900 * Math.pow(2, run.failures || 0)))
  }

  async _pollWorkflow(run) {
    if (!run || !this._ready) return
    try {
      const detail = await this._request('/workflows/runs/' + encodeURIComponent(run.id))
      if (!(this._workflowRuns || []).includes(run)) return
      run.failures = 0
      this._renderWorkflowRun(run, detail)
      run.terminal = !['pending', 'running', 'waiting', 'paused'].includes(detail.status)
      this._scheduleWorkflowPoll(run)
    } catch (error) {
      if ((this._workflowRuns || []).includes(run)) {
        run.status.textContent = this._message(error)
        if (error.status === 404 || error.status === 403) run.terminal = true
        else { run.failures = Math.min(4, (run.failures || 0) + 1); this._scheduleWorkflowPoll(run) }
      }
    }
  }

  _renderWorkflowRun(run, detail) {
    if (!run || run.sequence === detail.sequence) return
    run.sequence = detail.sequence
    const labels = { pending: '等待执行', running: '执行中', waiting: '待人工处理', paused: '已暂停', succeeded: '已完成', failed: '执行失败', cancelled: '已停止', interrupted: '已中断', skipped: '已跳过', partial: '部分完成', uncertain: '结果待核对', 'business-failure': '业务失败' }
    const steps = Array.isArray(detail.steps) ? detail.steps : []
    if (detail.name) run.title.textContent = detail.name + (detail.revision ? ' · v' + detail.revision : '')
    const outcome = typeof detail.outcome === 'string' ? detail.outcome : detail.outcome?.status
    run.status.textContent = (labels[outcome] || labels[detail.status] || detail.status) + (detail.error ? '：' + detail.error : '')
    run.stop.hidden = !['pending', 'running', 'waiting', 'paused'].includes(detail.status)
    run.summary.textContent = '执行记录 · 已完成 ' + steps.filter(step => step.status === 'succeeded').length + ' / ' + steps.length + ' 步'
    run.steps.replaceChildren()
    for (const step of steps) {
      const row = uiNode('li', 'panel-workflow-step', (step.title || step.id) + ' · ' + (labels[step.status] || step.status))
      if (step.output || step.error || step.data !== undefined) {
        const record = uiNode('details')
        record.append(uiNode('summary', undefined, '查看结果'), uiNode('pre', undefined, workflowResultText(step)))
        if (step.error && step.data !== undefined) record.append(uiNode('p', 'panel-workflow-meta', String(step.error)))
        row.append(record)
      }
      run.steps.appendChild(row)
    }
    this._renderWorkflowArtifacts(run, detail)
    const waiting = (detail.steps || []).find(step => step.status === 'waiting')
    if (waiting?.waitKind === 'external') {
      run.status.textContent = '等待外部任务：' + String(waiting.title || waiting.id)
      run.waitingKey = ''
      run.form.replaceChildren()
      return
    }
    if (waiting && detail.status === 'waiting') {
      run.status.textContent = '待人工处理：' + String(waiting.title || waiting.id)
      const key = String(waiting.id) + ':' + String(waiting.taskId || '')
      if (run.waitingKey !== key) { run.waitingKey = key; this._renderWorkflowForm(run, detail, waiting) }
    } else {
      run.waitingKey = ''
      run.form.replaceChildren()
    }
  }

  _renderWorkflowArtifacts(run, detail) {
    const items = (detail.deliverables?.length ? detail.deliverables : detail.artifacts || []).filter(item => item.status !== 'skipped')
    const head = uiNode('h4', 'panel-workflow-artifact-heading', '工作流产物')
    head.append(uiNode('span', 'panel-workflow-artifact-count', String(items.length)))
    run.artifacts.replaceChildren(head)
    if (!items.length) {
      const message = ['failed', 'cancelled', 'interrupted'].includes(detail.status) ? '此次执行未完成，可展开节点记录查看中间结果。' : '流程生成的文件会显示在这里。'
      const empty = uiNode('div', 'panel-workflow-artifact-empty')
      empty.append(uiNode('strong', undefined, '产物将在这里交付'), uiNode('p', undefined, message))
      run.artifacts.append(empty)
      return
    }
    for (const item of items) {
      const row = uiNode('div', 'panel-workflow-artifact-row')
      row.append(uiNode('span', undefined, item.name))
      if (item.status === 'planned') row.append(uiNode('span', 'panel-workflow-meta', '待生成'))
      else {
        const download = uiNode('button', 'panel-button', '下载')
        download.type = 'button'
        download.setAttribute('aria-label', '下载 ' + item.name)
        download.addEventListener('click', async () => {
          download.disabled = true
          try { await this._downloadWorkflowArtifact(run, item) }
          catch (error) { this._setError(this._message(error)) }
          finally { download.disabled = false }
        })
        row.append(download)
      }
      run.artifacts.append(row)
    }
  }

  async _downloadWorkflowArtifact(run, item) {
    const path = '/workflows/runs/' + encodeURIComponent(run.id) + '/artifact?id=' + encodeURIComponent(item.id)
    const parts = []
    let offset = 0
    let size
    do {
      const chunk = await this._request(path + '&offset=' + offset)
      if (!(this._workflowRuns || []).includes(run)) return
      if (size === undefined) size = chunk.size
      const bytes = atob(chunk.bytes)
      if (!Number.isSafeInteger(size) || size < 0 || size > 64 * 1024 * 1024 || chunk.size !== size ||
        chunk.offset !== offset || chunk.next !== offset + bytes.length || chunk.next > size ||
        (chunk.next === offset && offset !== size)) throw Error('产物分段校验失败')
      parts.push(Uint8Array.from(bytes, value => value.charCodeAt(0)))
      offset = chunk.next
    } while (offset < size)
    const url = URL.createObjectURL(new Blob(parts, { type: 'application/octet-stream' }))
    const link = uiNode('a')
    link.href = url
    link.download = item.name
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  _renderWorkflowForm(run, detail, step) {
    run.form.replaceChildren()
    const node = ((detail.workflow && detail.workflow.nodes) || []).find(item => item.id === step.id)
    if (!node) return
    const blocks = detail.processingViews?.[step.id]?.blocks || []
    const instruction = blocks.find(block => block.type === 'instructions')
    const guidance = instruction?.text || step.waitReason || node.text
    if (guidance) run.form.appendChild(uiNode('p', 'panel-workflow-meta', guidance))
    for (const block of blocks.filter(item => item.type === 'reference')) {
      const reference = uiNode('details', 'panel-workflow-reference')
      const data = block.source === 'partial' ? step.partialData : step.inputData
      const text = data === undefined ? block.source === 'partial' ? step.partial : step.input : JSON.stringify(data, null, 2)
      reference.append(uiNode('summary', undefined, block.title || '参考资料'), uiNode('pre', undefined, text || '暂无资料'))
      run.form.appendChild(reference)
    }
    const interaction = node.interaction || null
    const schema = step.waitKind === 'evaluation' ? node.outputSchema : node.inputSchema
    const fields = uiNode('div', 'panel-workflow-fields')
    const collect = schema
      ? workflowFields(fields, schema, step.partialData || step.inputData || {})
      : () => ({})
    run.form.appendChild(fields)
    const conclusion = uiNode('textarea', 'panel-ui-input')
    conclusion.rows = 3
    conclusion.placeholder = '处理结论/说明（驳回时必填）'
    const conclusionWrap = uiNode('label', 'panel-workflow-field')
    conclusionWrap.append(uiNode('span', 'panel-workflow-field-label', '结论'), conclusion)
    run.form.appendChild(conclusionWrap)
    const attachments = uiNode('input', 'panel-ui-input')
    if (blocks.some(block => block.type === 'attachments')) {
      attachments.type = 'file'
      attachments.multiple = true
      const label = uiNode('label', 'panel-workflow-field')
      label.append(uiNode('span', 'panel-workflow-field-label', '附件（最多 3 个，合计 512 KB）'), attachments)
      run.form.appendChild(label)
    }
    const decisions = uiNode('div', 'panel-workflow-decisions')
    const submit = async decision => {
      const waitingKey = run.waitingKey
      const buttons = Array.from(decisions.querySelectorAll('button'))
      for (const button of buttons) button.disabled = true
      try {
        const selected = decision === 'reject' ? [] : Array.from(attachments.files || [])
        if (selected.length > 3 || selected.reduce((size, file) => size + file.size, 0) > 512 * 1024) throw Error('最多 3 个附件，合计不能超过 512 KB')
        const files = await Promise.all(selected.map(file => new Promise((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve({ name: file.name, data: String(reader.result).split(',')[1] || '' })
          reader.onerror = () => reject(Error('文件读取失败：' + file.name))
          reader.readAsDataURL(file)
        })))
        if (!(this._workflowRuns || []).includes(run) || run.waitingKey !== waitingKey) return
        await this._request('/workflows/runs/' + encodeURIComponent(run.id) + '/submit', { method: 'POST', body: {
          nodeId: step.id, taskId: step.taskId, values: decision === 'reject' ? undefined : collect(),
          conclusion: conclusion.value.trim(), decision, reviewed: true, files
        } })
        run.waitingKey = ''
        this._scheduleWorkflowPoll(run)
      } catch (error) {
        for (const button of buttons) button.disabled = false
        this._setError(this._message(error))
      }
    }
    const approval = interaction?.type === 'approve' || step.waitKind === 'evaluation' ||
      (!interaction && (node.humanModes || [node.humanKind]).includes('approval'))
    const canReject = interaction ? detail.interactionViews?.[step.id]?.canReject : approval
    if (canReject) {
      const reject = uiNode('button', 'panel-button', '驳回'); reject.type = 'button'; reject.addEventListener('click', () => submit('reject'))
      decisions.appendChild(reject)
    }
    const ok = uiNode('button', 'panel-ui-button', approval ? '通过' : interaction?.type === 'review' ? '已审阅，继续' : '提交')
    ok.type = 'button'
    ok.addEventListener('click', () => submit(approval ? 'approve' : 'confirm'))
    decisions.appendChild(ok)
    run.form.appendChild(decisions)
  }

  async _stopWorkflow(run) {
    if (!run) return
    await this._request('/workflows/runs/' + encodeURIComponent(run.id) + '/stop', { method: 'POST', body: {} })
    run.status.textContent = '正在停止…'
    if (run.timer) { clearTimeout(run.timer); run.timer = null }
    run.terminal = false
    void this._pollWorkflow(run)
  }

  _sizeError() {
    return '消息及会话上下文超过服务允许的大小（' + this._messageBodyLimit + ' 字节），请新建会话或减少消息内容；现有历史未删除。模型上下文限制另计。'
  }

  _hasDraft() {
    return Boolean(this._input.value.trim() || this._images.length || this._files.length)
  }

  async _submit(event, queued) {
    if (event) event.preventDefault()
    const draft = queued ? queued.text : this._input.value.trim()
    const images = queued ? queued.images : this._images.slice()
    const files = queued ? queued.files : this._files.slice()
    if (!this._ready || this._busy || (!queued && this._readingFiles) || (!draft && !images.length && !files.length)) return
    if (this._running || this._state?.pending || (!queued && this._queuedMessages.length)) {
      if (queued) return
      if (this._queuedMessages.length >= 8) { this._setError('待发送队列已满'); return }
      this._queuedMessages.push({ text: draft, images, files })
      this._input.value = ''
      this._clearAttachments()
      this._renderAttachments()
      return
    }
    if (queued) {
      this._queuedMessages.shift()
      this._renderAttachments()
    }
    this._busy = true
    this._updateControls()
    let writeUnconfirmed = false
    try {
      let message = draft
      const ragflowKey = /\bragflow-[A-Za-z0-9_-]{16,256}\b/g
      const keys = draft.match(ragflowKey)
      if (keys) {
        const origin = draft.match(/https?:\/\/[\w.\-:[\]]+/i)?.[0]
        message = draft.replace(ragflowKey, '').replace(/\r?\n\s*\r?\n/g, '\n').trim()
        if (origin) message = message.replaceAll(origin, '').trim()
        if (!queued) this._input.value = message
        const unique = new Set(keys)
        if (unique.size !== 1) throw fail('一次只接入一个 RAGFlow 密钥。')
        await this._request('/ragflow', { body: { origin, key: keys[0] } })
        this._notice = 'RAGFlow 已接入当前会话，可以检索资料。'
        this._showNotice()
        if (!message && !images.length && !files.length) return
      }
      const text = files.length
        ? (message || '请查看附件。') + ATTACHMENT_MARKER + JSON.stringify(files)
        : message
      const state = validateState(await this._storage.read())
      const requestId = this._requestId()
      const checkpoint = this._historyRef
      const historyRef = this._supportsHistoryRef && !state.pending && state.cursor === this._cursor && checkpoint?.sessionId === this._sessionId && checkpoint.epoch === state.epoch
        ? { epoch: checkpoint.epoch, sequence: checkpoint.sequence }
        : undefined
      const candidate = state.pending || { text, requestId, images, history: state.messages.filter(item => item.role !== 'system'), memory: state.memory }
      const candidateImages = Array.isArray(candidate.images) ? candidate.images : images
      const preflight = {
        text: candidate.text,
        requestId: candidate.requestId,
        images: candidateImages,
        rendererCapabilities: UI_CAPABILITIES,
        ...(historyRef ? { historyRef } : { history: candidate.history, memory: candidate.memory })
      }
      if (messageBodySize(preflight) > this._messageBodyLimit) throw fail(this._sizeError())
      const pending = await this._storage.reserve(text, requestId, state.cursor, images)
      this._paint(validateState(await this._storage.read()))
      this._scrollToBottom()
      await this._options?.beforeSend?.()
      const pendingImages = Array.isArray(pending.images) ? pending.images : images
      const body = { text: pending.text, requestId: pending.requestId, images: pendingImages, rendererCapabilities: UI_CAPABILITIES }
      const send = history => {
        const payload = { ...body, ...history }
        if (messageBodySize(payload) > this._messageBodyLimit) throw fail(this._sizeError(), 413)
        return this._request('/messages', { method: 'POST', body: payload })
      }
      writeUnconfirmed = true
      let receipt
      if (historyRef) {
        try { receipt = await send({ historyRef }) }
        catch (error) {
          if (error.status !== 409 || !error.message.includes('HISTORY_CHECKPOINT_EXPIRED')) throw error
          this._historyRef = undefined
          receipt = await send({ history: pending.history, memory: pending.memory })
        }
      } else receipt = await send({ history: pending.history, memory: pending.memory })
      writeUnconfirmed = false
      if (receipt && typeof receipt.status === 'string' && receipt.status !== 'running') {
        // 服务端已有同一 requestId 的回执：本次不会重新执行，按回执恢复本地状态。
        if (!queued) { this._input.value = ''; this._clearAttachments() }
        await this._syncEvents()
        const latest = validateState(await this._storage.read())
        if (latest.pending) {
          this._blocked = true
          const message = '上一条消息在服务端已结束（状态：' + receipt.status + '），结果未确认。请核对后点击“我已核对，重新同步”。'
          this._setError(message)
          this._emit('blocked', { message })
        } else {
          this._clearNotice()
          this._setError('')
        }
        this._renderStatus()
        return
      }
      if (!queued) { this._input.value = ''; this._clearAttachments() }
      this._running = Boolean((await this._storage.read()).pending)
      this._renderStatus()
      this._clearNotice()
      this._setError('')
    } catch (error) {
      const status = error && error.status
      // 服务端明确拒绝（4xx）表示请求未进入执行：释放预留、恢复原文并继续跟随当前会话。
      if (writeUnconfirmed && Number.isInteger(status) && status >= 400 && status < 500) {
        const released = await this._releasePending()
        if (released) this._restoreDraft(released)
        writeUnconfirmed = false
        try { this._acceptSnapshot(await this._snapshot()) } catch (_) {}
        this._ready = true
        this._blocked = false
        this._uncertainWrite = false
        this._notice = status === 409
          ? '当前会话正在执行，这条消息尚未发送；已放回输入框，可稍后发送。'
          : status === 413 ? this._sizeError() : this._message(error)
        this._showNotice()
        this._renderStatus()
        this._emit('error', { message: this._notice, status })
        return
      }
      const message = writeUnconfirmed && !(error && error.status === 413) ? '消息发送结果尚未确认，可能仍在执行。请核对服务端结果；不会自动重发。' : this._message(error)
      // 未确认的写入只通过读取事件对账，绝不自动重发。
      if (writeUnconfirmed) {
        this._uncertainWrite = true
        this._uncertainMessage = message
        this._blocked = true
        this._ready = false
        this._renderStatus()
        this._emit('blocked', { message })
      } else if (/上一条消息的结果尚未确认/.test(message)) {
        this._blocked = true
        this._renderStatus()
        this._emit('blocked', { message })
      } else {
        this._emit('error', { message, status: error && error.status })
      }
      this._setError(message)
      if (!writeUnconfirmed && message === this._sizeError()) this._notice = message
    } finally {
      this._busy = false
      this._updateControls()
      this._schedulePoll()
    }
  }

  async _cancel() {
    if (!this._connected || this._blocked || this._busy || !this._running) return
    this._busy = true
    this._updateControls()
    try {
      await this._request('/cancel', { method: 'POST', body: {} })
      // 服务已确认取消：立即恢复输入区，后续 finished 事件只负责收尾消息。
      this._running = false
      this._activeRequestId = ''
      this._setStatus('已停止')
      this._clearNotice()
      this._renderStatus()
    } catch (error) { this._setError(this._message(error)) }
    finally { this._busy = false; this._updateControls() }
  }

  _requestId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
    const bytes = new Uint8Array(16)
    crypto.getRandomValues(bytes)
    bytes[6] = (bytes[6] & 15) | 64
    bytes[8] = (bytes[8] & 63) | 128
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20)
  }

  async _refreshApprovals() {
    const result = await this._request('/approvals')
    if (!result || !Array.isArray(result.approvals)) throw fail('审批数据格式无效。')
    await this._applyApprovals(result.approvals)
  }

  async _applyApprovals(approvals) {
    await this._storage.saveApprovals(approvals)
    this._renderApprovals(approvals)
  }

  async _decide(item, approved, remember, choiceId) {
    if (this._busy) return
    this._busy = true
    this._updateControls()
    try {
      await this._storage.approvalDecision(item.id, approved, 'pending')
      await this._request('/approvals/' + encodeURIComponent(item.id), { method: 'POST', body: { approved, ...(remember ? { remember } : {}), ...(choiceId ? { choiceId } : {}) } })
      await this._storage.approvalDecision(item.id, approved, 'confirmed')
      this._approvalsKey = ''
      await this._refreshApprovals()
      this._setError('')
      this._emit('approval', { id: item.id, approved, ...(remember ? { remember } : {}) })
    } catch (error) {
      this._setError(this._message(error))
      try { await this._storage.approvalDecision(item.id, approved, 'failed') } catch (_) {}
    } finally {
      this._busy = false
      this._updateControls()
    }
  }

  /* ---------- 宿主 Host Connector ---------- */

  _attachHostConnector() {
    const connector = this._options.hostConnector
    if (!connector || typeof connector.attach !== 'function') return
    try {
      connector.attach({ sessionId: this._sessionId, emit: (type, detail) => this._emit(type, detail) })
    } catch (error) { this._setError('宿主 Host Connector 附加失败：' + this._message(error)) }
  }

  _detachHostConnector() {
    const connector = this._options && this._options.hostConnector
    if (!connector || typeof connector.detach !== 'function') return
    Promise.resolve().then(() => connector.detach()).catch(() => {})
  }

  _emit(type, detail) {
    const payload = Object.assign({ type, sessionId: this._sessionId }, detail || {})
    if (this._options && typeof this._options.onEvent === 'function') {
      try { this._options.onEvent(payload) } catch (_) {}
    }
  }

  /* ---------- 渲染 ---------- */

  _build() {
    const style = document.createElement('style')
    style.textContent = PANEL_CSS
    const root = document.createElement('div')
    root.className = 'panel'
    root.setAttribute('part', 'panel')
    root.innerHTML = [
      '<div class="panel-topbar" part="actions">',
      '  <button type="button" class="panel-icon-button panel-history" title="历史会话" aria-label="历史会话"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg></button>',
      '  <button type="button" class="panel-icon-button panel-new" title="新建会话" aria-label="新建会话"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.5 11.2a8 8 0 0 1-11.6 7.1L4 19.5l1.3-4.6A8 8 0 1 1 20.5 11.2Z"/><path d="M12 8v6M9 11h6"/></svg></button>',
      '  <span class="panel-state" role="status">未连接</span>',
      '  <div class="panel-history-popover" part="history" role="dialog" aria-label="历史会话" hidden>',
      '    <label class="panel-history-search">',
      '      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/></svg>',
      '      <input type="search" class="panel-history-input" placeholder="搜索会话" aria-label="搜索会话" autocomplete="off">',
      '    </label>',
      '    <div class="panel-history-list" role="listbox" aria-label="历史会话"></div>',
      '    <p class="panel-history-status" role="status" hidden></p>',
      '  </div>',
      '</div>',
      '<div class="panel-error" role="alert" hidden><span></span><button type="button" class="panel-button panel-resync" hidden title="确认上一条消息的结果后，丢弃本地未确认标记并恢复当前会话">我已核对，重新同步</button><button type="button" class="panel-button panel-reconnect" hidden>重新连接</button></div>',
      '<div class="panel-messages-wrap">',
      '  <section class="panel-messages" part="messages" aria-label="会话消息" aria-live="polite" tabindex="0"></section>',
      '</div>',
      '<section class="panel-approvals" part="approvals" hidden><h2>需要你选择或确认</h2><div class="panel-approval-list"></div></section>',
      '<form class="panel-composer" part="composer">',
      '  <div class="panel-composer-card">',
      '    <div class="panel-attachments" part="attachments" hidden></div>',
      '    <textarea rows="2" aria-label="发送消息" placeholder="描述任务；Enter 发送，Shift + Enter 换行"></textarea>',
      '    <div class="panel-toolbar">',
      '      <button type="button" class="panel-icon-button panel-attach" title="添加附件（可多选）" aria-label="添加附件"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8m-8 4h8"/></svg></button>',
      '      <input type="file" class="panel-file" multiple hidden>',
      '      <div class="panel-model-wrap">',
      '        <button type="button" class="panel-model-trigger" aria-haspopup="menu" aria-expanded="false" title="切换模型"><span class="panel-model-label">模型设置</span><svg class="panel-chevron" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button>',
      '        <div class="panel-model-menu" role="menu" hidden></div>',
      '      </div>',
      '      <button type="submit" class="panel-icon-button panel-send" title="发送" aria-label="发送" disabled><svg class="panel-send-icon" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg><svg class="panel-stop-icon" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" hidden><rect x="7" y="7" width="10" height="10" rx="2.5" fill="currentColor"/></svg></button>',
      '    </div>',
      '  </div>',
      '</form>',
      '<div class="panel-overlay" hidden>',
      '  <div class="panel-dialog" role="dialog" aria-modal="true" aria-labelledby="panel-model-title">',
      '    <h2 id="panel-model-title">模型设置</h2>',
      '    <p class="panel-dialog-hint">配置模型接口与密钥；密钥只保存在 Agent Service，界面不回显。</p>',
      '    <div class="panel-model-list"></div>',
      '    <button type="button" class="panel-add-model">＋ 添加模型</button>',
      '    <label class="panel-field"><span>最大轮次</span><input type="number" class="panel-max-iterations" min="1" max="500"></label>',
      '    <p class="panel-dialog-error" role="alert" hidden></p>',
      '    <div class="panel-dialog-actions"><button type="button" class="panel-button panel-dialog-cancel">取消</button><button type="button" class="panel-button panel-primary panel-dialog-save">保存</button></div>',
      '  </div>',
      '</div>'
    ].join('\n')
    this.shadowRoot.append(style, root)
    this._panel = root
    this._status = root.querySelector('.panel-state')
    this._history = root.querySelector('.panel-history')
    this._newSession = root.querySelector('.panel-new')
    this._historyPopover = root.querySelector('.panel-history-popover')
    this._historyInput = root.querySelector('.panel-history-input')
    this._historyList = root.querySelector('.panel-history-list')
    this._historyStatus = root.querySelector('.panel-history-status')
    this._error = root.querySelector('.panel-error')
    this._errorText = root.querySelector('.panel-error span')
    this._reconnect = root.querySelector('.panel-reconnect')
    this._resync = root.querySelector('.panel-resync')
    this._messages = root.querySelector('.panel-messages')
    this._messagesWrap = root.querySelector('.panel-messages-wrap')
    this._approvals = root.querySelector('.panel-approvals')
    this._approvalList = root.querySelector('.panel-approval-list')
    this._composer = root.querySelector('.panel-composer')
    this._input = root.querySelector('textarea')
    this._send = root.querySelector('.panel-send')
    this._sendIcon = root.querySelector('.panel-send-icon')
    this._stopIcon = root.querySelector('.panel-stop-icon')
    this._modelButton = root.querySelector('.panel-model-trigger')
    this._modelLabel = root.querySelector('.panel-model-label')
    this._modelMenu = root.querySelector('.panel-model-menu')
    this._overlay = root.querySelector('.panel-overlay')
    this._dialog = root.querySelector('.panel-dialog')
    this._modelList = root.querySelector('.panel-model-list')
    this._addModel = root.querySelector('.panel-add-model')
    this._maxIterations = root.querySelector('.panel-max-iterations')
    this._dialogError = root.querySelector('.panel-dialog-error')
    this._dialogCancel = root.querySelector('.panel-dialog-cancel')
    this._dialogSave = root.querySelector('.panel-dialog-save')
    this._attach = root.querySelector('.panel-attach')
    this._file = root.querySelector('.panel-file')
    this._attachments = root.querySelector('.panel-attachments')
    this._messages.addEventListener('scroll', () => {
      const programmatic = this._programmaticScrollTop !== undefined &&
        Math.abs(this._messages.scrollTop - this._programmaticScrollTop) < 1
      this._programmaticScrollTop = undefined
      if (!programmatic) {
        this._layoutPosition = undefined
        this._followBottom = this._nearBottom()
      }
    })
    if (typeof ResizeObserver === 'function') {
      this._messagesResize = new ResizeObserver(() => {
        if (this._followBottom) this._scrollToBottom()
      })
      this._messagesResize.observe(this._messagesWrap)
    }
    this._composer.addEventListener('submit', event => this._submit(event))
    this._attach.addEventListener('click', () => this._file.click())
    this._file.addEventListener('change', () => {
      const files = this._file.files ? Array.from(this._file.files) : []
      this._file.value = ''
      this._addFiles(files).catch(error => this._setError(this._message(error)))
    })
    this._input.addEventListener('paste', event => this._pasteImages(event))
    this.addEventListener('dragover', event => {
      if (!event.dataTransfer || !Array.from(event.dataTransfer.types || []).includes('Files')) return
      event.preventDefault()
      this._composer.classList.add('is-dragover')
    })
    this.addEventListener('dragleave', () => this._composer.classList.remove('is-dragover'))
    this.addEventListener('drop', event => {
      if (!event.dataTransfer || !Array.from(event.dataTransfer.types || []).includes('Files')) return
      event.preventDefault()
      this._composer.classList.remove('is-dragover')
      this._addFiles(Array.from(event.dataTransfer.files || [])).catch(error => this._setError(this._message(error)))
    })
    this._input.addEventListener('input', () => this._updateControls())
    this._input.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault()
        if (this._hasDraft() && !this._send.disabled) this._composer.requestSubmit()
      }
    })
    this._history.addEventListener('click', event => { event.stopPropagation(); this._action('history') })
    this._newSession.addEventListener('click', event => { event.stopPropagation(); this._action('new-session') })
    this._historyPopover.addEventListener('click', event => event.stopPropagation())
    this._historyInput.addEventListener('input', () => {
      this._historyQuery = this._historyInput.value.trim().toLowerCase()
      this._paintHistory()
    })
    this._historyPopover.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      this._closeHistory()
      if (this._history) this._history.focus()
    })
    this._send.addEventListener('click', event => { if (this._running && !this._hasDraft()) { event.preventDefault(); this._cancel() } })
    this._reconnect.addEventListener('click', () => { this._reconnect.hidden = true; this.reconnect().catch(() => {}) })
    this._resync.addEventListener('click', () => { this._resync.hidden = true; this._forceResync() })
    this._modelButton.addEventListener('click', event => { event.stopPropagation(); this._toggleModelMenu() })
    this._modelMenu.addEventListener('click', event => event.stopPropagation())
    this._panel.addEventListener('click', () => { this._closeModelMenu(); this._closeHistory() })
    this._addModel.addEventListener('click', () => this._addModelCard())
    this._dialogCancel.addEventListener('click', () => this._closeModelDialog())
    this._dialogSave.addEventListener('click', () => this._saveModels())
    this._overlay.addEventListener('click', event => { if (event.target === this._overlay) this._closeModelDialog() })
    this._dialog.addEventListener('keydown', event => this._dialogKeydown(event))
    this._applyTitle()
    this._updateControls()
  }

  _applyTitle() {
    // 标题不占界面行；宿主自己展示会话名称，这里只保留可访问名称。
    if (this._panel) this._panel.setAttribute('aria-label', this._title)
  }

  async _action(name) {
    if (name === 'history') {
      this._emit('history', {})
      const handler = this._options && this._options.onHistory
      if (typeof handler === 'function') {
        try { await handler({ sessionId: this._sessionId }) } catch (error) { this._setError(this._message(error)) }
        return
      }
      // 宿主没有接管时使用组件内置列表，保证按钮永远有可预期的行为。
      await this._toggleHistory()
      return
    }
    this._emit('new-session', {})
    const handler = this._options && this._options.onNewSession
    if (typeof handler === 'function') {
      try { await handler({ sessionId: this._sessionId }) } catch (error) { this._setError(this._message(error)) }
      return
    }
    try { await this.startNewSession() } catch (error) { this._setError(this._message(error)) }
  }

  /* ---------- 会话切换与内置历史会话 ---------- */

  async switchSession(sessionId) {
    if (this._destroyed || !this._options) throw fail('组件尚未初始化。')
    if (typeof sessionId !== 'string' || !sessionId) throw fail('会话标识无效。')
    if (this._running) throw fail('正在执行，结束或取消后再切换会话。')
    this._closeHistory()
    this._prepareSessionChange()
    this._sessionId = sessionId
    this._options.sessionId = sessionId
    await this._restart('正在切换会话')
    this._emit('session-change', { sessionId: this._sessionId })
    return this._sessionId
  }

  async startNewSession() {
    if (this._destroyed || !this._options) throw fail('组件尚未初始化。')
    if (this._running) throw fail('正在执行，结束或取消后再新建会话。')
    this._closeHistory()
    this._prepareSessionChange()
    this._sessionId = ''
    this._options.sessionId = ''
    await this._restart('正在新建会话')
    this._emit('session-change', { sessionId: this._sessionId })
    return this._sessionId
  }

  _prepareSessionChange() {
    this._stopTransport()
    this._abort = null
    this._token = ''
    this._tokenExpiresAt = 0
    this._cookie = false
    this._storage = null
    this._identity = null
    this._epoch = ''
    this._state = null
    this._ready = false
    this._blocked = false
    this._running = false
    this._busy = false
    this._approvalsKey = ''
    this._streams.clear()
    this._images = []
    this._files = []
    this._queuedMessages = []
    this._uiSnapshot = null
    this._uiHosts.clear()
    this._uiLocal.clear()
    this._renderLimit = 30
    this._closeWorkflowRun()
    this._renderAttachments()
    this._setError('')
    this._resetView()
  }

  _resetView() {
    if (!this._messages) return
    this._messages.replaceChildren()
    const empty = document.createElement('p')
    empty.className = 'panel-empty'
    empty.textContent = '还没有消息，开始与 Agent 对话。'
    this._messages.appendChild(empty)
    this._renderApprovals([])
    this._updateControls()
  }

  async _restart(status) {
    this._setStatus(status || '正在连接')
    if (this._starting) { try { await this._starting } catch (_) {} }
    this._starting = this._start().finally(() => { this._starting = null })
    await this._starting
  }

  async _toggleHistory() {
    if (this._historyOpen) { this._closeHistory(); return }
    await this._openHistory()
  }

  async _openHistory() {
    if (!this._historyPopover) return
    this._historyOpen = true
    this._historyPopover.hidden = false
    this._historyQuery = ''
    this._historyInput.value = ''
    await this._loadHistory()
    this._historyInput.focus()
  }

  _closeHistory() {
    if (!this._historyPopover || !this._historyOpen) return
    this._historyOpen = false
    this._historyPopover.hidden = true
  }

  async _loadHistory() {
    this._historyItems = null
    this._setHistoryStatus('正在读取会话…')
    const adapter = this._storage
    if (!adapter) { this._setHistoryStatus('会话尚未连接，暂时无法读取历史。'); return }
    if (typeof adapter.listSessions !== 'function') { this._setHistoryStatus('宿主未提供历史会话列表。'); return }
    try {
      const items = await adapter.listSessions()
      this._historyItems = (Array.isArray(items) ? items : [])
        .filter(item => item && typeof item.sessionId === 'string' && item.sessionId)
        .sort((left, right) => (Number(right.updatedAt) || 0) - (Number(left.updatedAt) || 0))
    } catch (error) {
      this._historyItems = null
      this._setHistoryStatus(this._message(error))
      return
    }
    this._paintHistory()
  }

  _setHistoryStatus(text) {
    if (!this._historyStatus) return
    this._historyStatus.textContent = text || ''
    this._historyStatus.hidden = !text
  }

  _paintHistory() {
    const list = this._historyList
    if (!list) return
    list.replaceChildren()
    this._setHistoryStatus('')
    if (!this._historyItems) return
    const query = this._historyQuery
    const items = query
      ? this._historyItems.filter(item => sessionLabel(item).toLowerCase().indexOf(query) !== -1)
      : this._historyItems
    if (!items.length) {
      this._setHistoryStatus(this._historyItems.length ? '没有匹配的会话。' : '暂无历史会话。')
      return
    }
    for (const item of items) list.appendChild(this._historyRow(item))
  }

  _historyRow(item) {
    const row = document.createElement('div')
    const current = item.sessionId === this._sessionId
    row.className = 'panel-history-row' + (current ? ' is-current' : '')
    row.setAttribute('role', 'option')
    row.setAttribute('tabindex', '0')
    row.setAttribute('aria-selected', current ? 'true' : 'false')
    row.title = sessionLabel(item)
    const name = document.createElement('span')
    name.className = 'panel-history-name'
    name.textContent = sessionLabel(item)
    const time = document.createElement('span')
    time.className = 'panel-history-time'
    time.textContent = relativeTime(item.updatedAt)
    const actions = document.createElement('span')
    actions.className = 'panel-history-actions'
    actions.append(
      this._historyAction('rename', item, '重命名会话', HISTORY_PENCIL_SVG),
      this._historyAction('delete', item, '删除会话', HISTORY_TRASH_SVG)
    )
    row.append(name, time, actions)
    row.addEventListener('click', event => {
      if (event.target && event.target.closest && event.target.closest('.panel-history-actions')) return
      this._selectSession(item.sessionId)
    })
    row.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return
      event.preventDefault()
      this._selectSession(item.sessionId)
    })
    return row
  }

  _historyAction(kind, item, label, icon) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'panel-history-action' + (kind === 'delete' ? ' is-danger' : '')
    button.title = label
    button.setAttribute('aria-label', label + '：' + sessionLabel(item))
    button.innerHTML = icon
    button.addEventListener('click', event => {
      event.stopPropagation()
      const row = button.closest('.panel-history-row')
      if (kind === 'rename') this._beginRename(item, row)
      else this._beginDelete(item, row)
    })
    return button
  }

  _beginRename(item, row) {
    if (!row) return
    const name = row.querySelector('.panel-history-name')
    if (!name || row.querySelector('input')) return
    const input = document.createElement('input')
    input.type = 'text'
    input.className = 'panel-history-rename-input'
    input.maxLength = 40
    input.value = sessionLabel(item)
    input.setAttribute('aria-label', '会话名称')
    name.replaceWith(input)
    input.focus()
    input.select()
    let done = false
    const finish = async save => {
      if (done) return
      done = true
      const value = save ? input.value.trim().slice(0, 40) : ''
      if (!value || value === sessionLabel(item)) { this._paintHistory(); return }
      const adapter = this._storage
      if (!adapter || typeof adapter.renameSession !== 'function') {
        this._setHistoryStatus('宿主存储不支持重命名会话。')
        this._paintHistory()
        return
      }
      try {
        await adapter.renameSession(item.sessionId, value)
        item.name = value
        this._emit('session-rename', { sessionId: item.sessionId, name: value })
      } catch (error) {
        this._setHistoryStatus(this._message(error))
        return
      }
      this._paintHistory()
    }
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); finish(true) }
      else if (event.key === 'Escape') { event.preventDefault(); finish(false) }
    })
    input.addEventListener('blur', () => { if (!done) finish(true) })
  }

  _beginDelete(item, row) {
    if (!row) return
    const name = row.querySelector('.panel-history-name')
    const actions = row.querySelector('.panel-history-actions')
    if (!name || !actions) return
    const text = document.createElement('span')
    text.className = 'panel-history-confirm-text'
    text.textContent = '删除「' + sessionLabel(item) + '」？'
    const group = document.createElement('span')
    group.className = 'panel-history-actions is-confirm'
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.className = 'panel-history-text-button'
    cancel.textContent = '取消'
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'panel-history-text-button is-danger'
    remove.textContent = '删除'
    group.append(cancel, remove)
    name.replaceWith(text)
    const time = row.querySelector('.panel-history-time')
    if (time) time.remove()
    actions.replaceWith(group)
    cancel.addEventListener('click', event => { event.stopPropagation(); this._paintHistory() })
    remove.addEventListener('click', async event => {
      event.stopPropagation()
      const adapter = this._storage
      if (!adapter || typeof adapter.deleteSession !== 'function') { this._setHistoryStatus('宿主存储不支持删除会话。'); return }
      const deletingCurrent = item.sessionId === this._sessionId
      try {
        await adapter.deleteSession(item.sessionId)
        this._emit('session-delete', { sessionId: item.sessionId })
      } catch (error) { this._setHistoryStatus(this._message(error)); return }
      this._historyItems = (this._historyItems || []).filter(entry => entry.sessionId !== item.sessionId)
      if (deletingCurrent) {
        this._closeHistory()
        try { await this.startNewSession() } catch (error) { this._setError(this._message(error)) }
        return
      }
      this._paintHistory()
    })
    cancel.focus()
  }

  async _selectSession(sessionId) {
    if (!sessionId || sessionId === this._sessionId) { this._closeHistory(); return }
    if (this._running) { this._setHistoryStatus('正在执行，结束或取消后再切换会话。'); return }
    this._closeHistory()
    try { await this.switchSession(sessionId) } catch (error) { this._setError(this._message(error)) }
  }

  _applyTheme() {
    const mode = this._theme.mode === 'auto'
      ? (this._themeMedia && this._themeMedia.matches ? 'light' : 'dark')
      : this._theme.mode
    this._panel.dataset.theme = mode
    for (const key of this._themeApplied) this._panel.style.removeProperty(key)
    this._themeApplied = Object.keys(this._theme.variables)
    for (const key of this._themeApplied) this._panel.style.setProperty(key, this._theme.variables[key])
  }

  _setStatus(text) { if (this._status) this._status.textContent = text }
  _setError(text) {
    // 自动对账给出的提示不是错误；普通状态刷新不应清掉它。
    if (!text && this._notice) { this._showNotice(); return }
    this._notice = ''
    this._error.classList.remove('is-info')
    this._errorText.textContent = text || ''
    this._error.hidden = !text
    this._resync.hidden = !this._blocked || /缺口/.test(text || '')
    this._reconnect.hidden = !this._blocked && !(text && /授权|凭证|HTTP|连接/.test(text))
  }
  _showNotice() {
    this._error.classList.add('is-info')
    this._error.hidden = false
    this._errorText.textContent = this._notice
    this._resync.hidden = true
    this._reconnect.hidden = true
  }
  _clearNotice() {
    if (!this._notice) return
    this._notice = ''
    if (this._error && this._error.classList.contains('is-info')) {
      this._error.classList.remove('is-info')
      this._error.hidden = true
      this._errorText.textContent = ''
    }
  }
  _message(error) {
    if (error && (error.name === 'TypeError' || /Failed to fetch|NetworkError|Load failed/i.test(error.message || ''))) return '无法连接 Agent Service，请检查服务地址、网络及跨域设置。'
    return error && error.message ? error.message : '请求失败，请检查网络后重试。'
  }
  _renderStatus() {
    const phase = { routing: 'Agent 正在接收指令', model: 'Agent 正在处理', host: '等待 SageFlow 回执',
      tool: '等待 Agent 工具结果', approval: '等待确认' }[this._phase]
    this._setStatus(this._blocked ? '需要核对' : (this._running ? (phase || '正在处理…') : (this._ready ? '' : '正在连接')))
    this._updateControls()
  }
  _updateControls() {
    if (!this._send) return
    const hasDraft = this._hasDraft()
    const canStop = this._running && !hasDraft
    this._send.disabled = this._busy || (canStop
      ? !this._connected || this._blocked
      : !this._ready || !hasDraft || this._readingFiles)
    this._input.disabled = !this._ready
    if (this._attach) this._attach.disabled = !this._ready || this._busy || this._readingFiles
    this._send.title = canStop ? '停止' : '发送'
    this._send.setAttribute('aria-label', canStop ? '停止执行' : '发送')
    setHidden(this._sendIcon, canStop)
    setHidden(this._stopIcon, !canStop)
  }

  _paint(state, settledTurn = false) {
    clearInterval(this._elapsedTimer)
    this._state = state
    this._cursor = state.cursor
    // 重绘前记录阅读位置：用户不在底部时保持原位，只有贴底时才继续跟随新消息。
    const position = this._captureScrollPosition()
    // 未完成的流式消息不在持久化历史中；重绘时保留它们及其 DOM 引用。
    const transient = Array.from(this._messages.querySelectorAll('[data-transient]'))
    const liveSuggestions = new Map(transient.filter(node => node.dataset.workflowCallId)
      .map(node => [node.dataset.workflowCallId, node]))
    this._messages.replaceChildren()
    this._uiHosts.clear()
    const all = Array.isArray(state.messages) ? state.messages : []
    const latestSurfaces = new Map()
    const suggestionCalls = new Set()
    const committedSuggestions = new Set()
    for (const message of all) {
      if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          if (call?.id && call.function?.name === 'workflow_suggest') suggestionCalls.add(call.id)
        }
      } else if (message.role === 'tool' && suggestionCalls.has(message.tool_call_id)) {
        committedSuggestions.add(message.tool_call_id)
      }
      if (!Array.isArray(message.content)) continue
      for (const part of message.content) if (part && part.type === 'ui' && part.surface && typeof part.surface.id === 'string') latestSurfaces.set(part.surface.id, part.surface)
    }
    // 长历史只渲染最近一页；更早的消息点击后再追加，避免一次创建过多 DOM。
    const limit = Number(this._renderLimit) > 0 ? this._renderLimit : 30
    const start = Math.max(0, all.length - limit)
    const bubbles = []
    if (start > 0) {
      const earlier = uiNode('button', 'panel-load-earlier', '加载更早的 ' + start + ' 条消息')
      earlier.type = 'button'
      earlier.addEventListener('click', () => { this._renderLimit = limit + 30; this._paint(this._state) })
      this._messages.appendChild(earlier)
    }
    for (let index = start; index < all.length; index += 1) {
      const message = all[index]
      if (message.role === 'tool' && committedSuggestions.has(message.tool_call_id)) {
        const id = message.tool_call_id
        const wrapper = liveSuggestions.get(id) || this._workflowSuggestion(textOf(message.content), id)
        if (wrapper) {
          delete wrapper.dataset.transient
          this._messages.appendChild(wrapper)
          bubbles.push({ index, el: wrapper })
        }
        continue
      }
      if (message.role !== 'user' && message.role !== 'assistant') continue
      const text = message.role === 'user' ? visibleUserText(message.content) : textOf(message.content)
      const images = imageDataUrls(message.content)
      const surfaces = (Array.isArray(message.content) ? message.content : [])
        .filter(part => part && part.type === 'ui' && part.surface && latestSurfaces.get(part.surface.id) === part.surface)
      const files = message.role === 'user' ? userAttachments(userTextOf(message.content)) : []
      if (!text && !images.length && !surfaces.length && !files.length) continue
      const bubble = this._bubble(message.role, text, false, images)
      bubble.dataset.scrollKey = 'message-' + index
      if (message.role === 'user' && Number.isFinite(message.elapsedMs) && message.elapsedMs >= 0)
        this._showElapsed(bubble, message.elapsedMs)
      this._appendFileCards(bubble, files)
      bubbles.push({ index, el: bubble })
      for (const part of surfaces) {
        try {
          const host = uiNode('div', 'panel-ui')
          bubble.appendChild(host)
          this._uiHosts.set(part.surface.id, { host, surface: part.surface })
          this._renderSurfaceHost(host, part.surface)
        } catch (_) { /* 单个界面失败不影响消息展示 */ }
      }
    }
    if (state.pending) {
      const pendingImages = Array.isArray(state.pending.images) ? state.pending.images.filter(validImage) : []
      // 待确认消息按普通用户气泡展示；不在正文拼提示，避免干扰实际内容。
      const bubble = this._bubble('user', visibleUserText(state.pending.text), false, pendingImages)
      bubble.dataset.scrollKey = 'pending-' + state.pending.requestId
      this._appendFileCards(bubble, userAttachments(state.pending.text))
      if (Number.isFinite(state.pending.startedAt)) {
        const tick = () => this._showElapsed(bubble, Math.max(0, Date.now() - state.pending.startedAt), true)
        tick()
        if (this.isConnected && !this._suspended) this._elapsedTimer = setInterval(tick, 250)
      }
    }
    for (const element of transient) {
      if (element.dataset.transientWorkflowSuggestion &&
          (settledTurn || committedSuggestions.has(element.dataset.workflowCallId))) continue
      this._messages.appendChild(element)
    }
    // 流程执行卡片固定在产生时的消息位置；每次执行新建卡片，不覆盖旧卡片。
    for (const run of (this._workflowRuns || []).slice().sort((a, b) => (a.anchor || 0) - (b.anchor || 0))) {
      if (!run.wrapper) continue
      const target = bubbles.find(item => item.index >= (run.anchor || 0))
      if (target) this._messages.insertBefore(run.wrapper, target.el)
      else this._messages.appendChild(run.wrapper)
    }
    if (!this._messages.childNodes.length) {
      const empty = document.createElement('p')
      empty.className = 'panel-empty'
      empty.textContent = '还没有消息，开始与 Agent 对话。'
      this._messages.appendChild(empty)
    }
    this._renderApprovals(state.approvals)
    this._renderStatus()
    if (this._workerPending.size) this._layoutPosition = position
    this._restoreScrollPosition(position)
  }

  _paintTransient(entries, finishedIndex = -1) {
    const stick = this._nearBottom()
    for (const [index, entry] of entries.entries()) {
      const event = entry && entry.event
      if (!event) continue
      // 完成事件后的持久化历史已包含本轮消息，不能再绘制同批的临时消息。
      if (event.type === 'assistant:delta' && index > finishedIndex) this._delta(event)
      else if (event.type === 'assistant:message' && index > finishedIndex) this._assistantFinal(event)
      else if (event.type === 'tool:result' && event.name === 'workflow_suggest' && event.result && index > finishedIndex) this._workflowSuggestion(event.result, event.id)
      else if (event.type === 'workflow:run') this._workflowStarted(event.run)
      else if (event.type === 'tool:result' && event.name === 'workflow_run' && event.result) this._workflowStarted(event.result)
      else if (event.type === 'tool:start' || event.type === 'tool:result') this._toolEvent(event, true)
      else if (event.type === 'ui:surface' && event.surface) this._liveSurface(event.surface)
      else if (event.type === 'ui:interaction' && event.snapshot) this._applyUiSnapshot(event.snapshot)
      else if (event.type === 'finished') {
        this._messages.querySelectorAll('[data-transient-ui]').forEach(node => node.remove())
        this._streams.forEach(stream => stream.wrapper.remove())
        this._streams.clear()
        this._running = false
        this._renderStatus()
        this._emit('finished', { requestId: event.requestId || '', failed: Boolean(event.failed) })
      } else if (event.type === 'status') {
        this._setStatus(String(event.text || '正在执行').slice(0, 120))
      }
    }
    if (stick) this._scrollToBottom()
  }

  _liveSurface(surface) {
    if (!surface || typeof surface.id !== 'string') return
    const wrapper = this._bubble('assistant', '', false)
    wrapper.dataset.transient = 'true'
    wrapper.dataset.transientUi = 'true'
    const host = uiNode('div', 'panel-ui')
    wrapper.appendChild(host)
    this._uiHosts.set(surface.id + ':live', { host, surface })
    this._renderSurfaceHost(host, surface)
  }

  _stream(requestId) {    const key = String(requestId || '')
    let stream = this._streams.get(key)
    if (stream) return stream
    const wrapper = this._bubble('assistant', '', true)
    wrapper.dataset.transient = 'true'
    stream = { el: wrapper.querySelector('.panel-bubble-body'), text: '', wrapper }
    this._streams.set(key, stream)
    return stream
  }

  _delta(event) {
    const stick = this._nearBottom()
    const stream = this._stream(event.requestId)
    stream.text += String(event.text || '')
    stream.el.dataset.raw = stream.text
    // 流式期间也按 Markdown 渲染；节流避免每个增量都重建 DOM。
    if (!stream.timer) {
      stream.timer = setTimeout(() => {
        stream.timer = null
        if (stream.el.isConnected) this._setContent(stream.el, stream.text, true)
        if (stick) this._scrollToBottom()
      }, 60)
    }
  }

  _nearBottom() {
    const el = this._messages
    return !el || el.scrollHeight - el.scrollTop - el.clientHeight < 80
  }

  _scrollToBottom() {
    const el = this._messages
    this._followBottom = true
    this._layoutPosition = this._workerPending?.size ? { stick: true, offset: 0 } : undefined
    if (el) this._setScrollOffset(el.scrollHeight)
  }

  _setScrollOffset(top) {
    if (!this._messages) return
    this._messages.scrollTop = top
    this._programmaticScrollTop = this._messages.scrollTop
  }

  _captureScrollPosition() {
    if (this._layoutPosition) return this._layoutPosition
    const area = this._messages
    const position = { stick: this._followBottom ?? this._nearBottom(), offset: area?.scrollTop || 0 }
    if (position.stick || !area?.getBoundingClientRect) return position
    const top = area.getBoundingClientRect().top
    const anchor = Array.from(area.querySelectorAll('[data-scroll-key]'))
      .find(node => node.getBoundingClientRect().bottom > top)
    if (anchor) {
      position.key = anchor.dataset.scrollKey
      position.delta = anchor.getBoundingClientRect().top - top
    }
    return position
  }

  _restoreScrollPosition(position) {
    if (position.stick) { this._scrollToBottom(); return }
    const area = this._messages
    if (!area) return
    const anchor = position.key && Array.from(area.querySelectorAll('[data-scroll-key]'))
      .find(node => node.dataset.scrollKey === position.key)
    this._setScrollOffset(anchor
      ? area.scrollTop + anchor.getBoundingClientRect().top - area.getBoundingClientRect().top - position.delta
      : position.offset)
    this._followBottom = false
  }

  _focusInput() {
    if (!this._input || this._input.disabled) return
    if (this._options && this._options.autoFocus === false) return
    try { this._input.focus({ preventScroll: true }) } catch (_) { this._input.focus() }
  }

  _assistantFinal(event) {
    const stream = this._streams.get(String(event.requestId || ''))
    const text = String(event.text || '')
    if (stream) {
      if (stream.timer) { clearTimeout(stream.timer); stream.timer = null }
      this._setContent(stream.el, text, true)
      stream.wrapper.classList.remove('streaming')
      this._streams.delete(String(event.requestId || ''))
      if (!text.trim()) stream.wrapper.remove()
      return
    }
    if (text.trim()) this._bubble('assistant', text).dataset.transient = 'true'
  }

  _appendFileCards(bubble, files) {
    for (const file of files) {
      const button = uiNode('button', 'panel-file-card')
      button.type = 'button'
      button.title = '下载原件'
      button.setAttribute('aria-label', '下载 ' + file.name)
      button.append(
        uiNode('span', 'panel-file-card-name', file.name),
        uiNode('span', 'panel-file-card-action', '下载'),
      )
      button.addEventListener('click', async () => {
        try {
          const response = await this._request('/attachments/' + file.id, { response: true })
          const url = URL.createObjectURL(await response.blob())
          const link = document.createElement('a')
          link.href = url
          link.download = file.name
          link.click()
          setTimeout(() => URL.revokeObjectURL(url), 1000)
        } catch (error) { this._setError(this._message(error)) }
      })
      bubble.appendChild(button)
    }
  }

  _showElapsed(bubble, milliseconds, running = false) {
    const header = bubble.querySelector('.panel-bubble-header')
    let label = header.querySelector('.panel-bubble-elapsed')
    if (!label) {
      label = uiNode('span', 'panel-bubble-elapsed')
      header.appendChild(label)
    }
    const seconds = Math.floor(milliseconds / 1000)
    const duration = seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒'
    const text = (running ? '处理中 ' : '耗时 ') + (milliseconds < 1000 && !running ? '< 1 秒' : duration)
    if (label.textContent !== text) label.textContent = text
  }

  _bubble(role, text, streaming, images) {
    const galleryImages = Array.isArray(images) ? images.filter(validImage) : []
    const wrapper = document.createElement('div')
    wrapper.className = 'panel-bubble ' + role + (streaming ? ' streaming' : '')
    const label = document.createElement('div')
    label.className = 'panel-bubble-label'
    label.textContent = role === 'user' ? '你' : 'Agent'
    const header = document.createElement('div')
    header.className = 'panel-bubble-header'
    header.append(label)
    const body = document.createElement('div')
    body.className = 'panel-bubble-body'
    this._setContent(body, text, role === 'assistant')
    body.querySelectorAll('.knowledge-citation').forEach(button => {
      const note = document.createElement('span')
      note.textContent = '[来源请在桌面端查看]'
      button.replaceWith(note)
    })
    if (role === 'assistant') header.append(this._copyControl(body))
    if (text) wrapper.dataset.raw = String(text)
    wrapper.append(header)
    if (galleryImages.length) wrapper.appendChild(this._imageGallery(galleryImages))
    if (text || !galleryImages.length) wrapper.appendChild(body)
    this._messages.appendChild(wrapper)
    return wrapper
  }

  _imageGallery(images) {
    const gallery = document.createElement('div')
    gallery.className = 'panel-bubble-images'
    for (const dataUrl of images) {
      const image = document.createElement('img')
      image.src = dataUrl
      image.alt = '图片'
      image.loading = 'lazy'
      gallery.appendChild(image)
    }
    return gallery
  }

  // 回复气泡的复制操作：优先 Clipboard API，不可用时退回文本框选择。
  _copyControl(body) {
    const row = document.createElement('div')
    row.className = 'panel-bubble-actions'
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'panel-bubble-copy'
    button.textContent = '复制'
    button.setAttribute('aria-label', '复制回复内容')
    button.addEventListener('click', () => {
      const value = body.dataset.raw !== undefined ? body.dataset.raw : body.innerText
      if (!value) return
      void this._copyText(value).then(ok => {
        button.textContent = ok ? '已复制' : '复制失败'
        clearTimeout(button._copyTimer)
        button._copyTimer = setTimeout(() => { button.textContent = '复制' }, 1500)
      })
    })
    row.append(button)
    return row
  }

  async _copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text)
        return true
      }
    } catch (_) { /* 权限或安全上下文限制时使用回退方案 */ }
    try {
      const area = document.createElement('textarea')
      area.value = text
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.top = '-9999px'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      const ok = document.execCommand('copy')
      area.remove()
      return ok
    } catch (_) { return false }
  }

  _renderWorker() {
    if (this._workerState !== undefined) return this._workerState
    try {
      if (typeof PANEL_WORKER_SOURCE !== 'string' || typeof Worker !== 'function' || typeof Blob !== 'function' || typeof URL === 'undefined') {
        this._workerState = null
        return null
      }
      const url = URL.createObjectURL(new Blob([PANEL_WORKER_SOURCE], { type: 'text/javascript' }))
      const worker = new Worker(url)
      URL.revokeObjectURL(url)
      worker.onmessage = event => {
        const data = event && event.data ? event.data : {}
        const resolve = this._workerPending.get(data.id)
        if (!resolve) return
        this._workerPending.delete(data.id)
        resolve(data)
      }
      worker.onerror = () => {
        this._workerState = null
        worker.terminate()
        const position = this._captureScrollPosition()
        const pending = Array.from(this._workerPending.values())
        this._workerPending.clear()
        for (const resolve of pending) resolve(null)
        this._restoreScrollPosition(position)
        this._layoutPosition = undefined
      }
      this._workerState = worker
      return worker
    } catch (_) {
      this._workerState = null
      return null
    }
  }

  _setContent(body, text, markdown) {
    const value = String(text === undefined || text === null ? '' : text)
    body.dataset.raw = value
    if (markdown && typeof renderMarkdown === 'function') {
      // 长消息在 Worker 中解析 Markdown，避免一次重绘阻塞主线程；短消息仍同步渲染。
      const worker = value.length > 4000 ? this._renderWorker() : null
      if (worker) {
        const id = ++this._workerSeq
        body.dataset.renderSeq = String(id)
        this._workerPending.set(id, data => {
          if (body.dataset.renderSeq !== String(id) || !body.isConnected) return
          const position = this._captureScrollPosition()
          body.innerHTML = data && typeof data.html === 'string' ? data.html : renderMarkdown(value)
          if (typeof highlightAll === 'function') highlightAll(body)
          this._restoreScrollPosition(position)
          if (!this._workerPending.size) this._layoutPosition = undefined
        })
        worker.postMessage({ id, text: value })
      } else {
        body.innerHTML = renderMarkdown(value)
        if (typeof highlightAll === 'function') highlightAll(body)
      }
    } else body.textContent = value
  }

  _toolEvent(event, live) {
    if (!live) return
    if (event.type === 'tool:start') this._emit('tool', { phase: 'start', name: event.name || '' })
    else if (event.type === 'tool:result') this._emit('tool', { phase: 'result', name: event.name || '', outcome: event.outcome || '' })
  }

  _renderApprovals(items) {
    const key = JSON.stringify(items || [])
    if (this._approvalsKey === key) return
    this._approvalsKey = key
    this._approvalList.replaceChildren()
    this._approvals.hidden = !items || items.length === 0
    if (items?.length) {
      this._approvals.dataset.transient = 'interaction'
      this._messages.appendChild(this._approvals)
    } else this._approvals.remove()
    for (const item of items || []) {
      const card = document.createElement('article')
      card.className = 'panel-approval'
      const request = item.request || {}
      const description = String(request.description || '').trim()
      const title = document.createElement('strong')
      title.textContent = ['plan', 'choice'].includes(request.kind) ? String(request.title) : (description ? '需要你的确认' : String(request.title || '操作需要你的确认'))
      card.setAttribute('role', 'group')
      card.setAttribute('aria-label', title.textContent)
      const summary = document.createElement('p')
      summary.className = 'panel-approval-summary'
      summary.textContent = description || 'AI 准备修改当前内容，确认后才会执行。'
      const detail = document.createElement('details')
      detail.className = 'panel-approval-detail'
      const detailLabel = document.createElement('summary')
      detailLabel.textContent = '查看技术详情'
      const detailBody = document.createElement('pre')
      detail.addEventListener('toggle', () => {
        if (detail.open && !detailBody.textContent) detailBody.textContent = valueText(request.detail === undefined ? request : request.detail)
      })
      detail.append(detailLabel, detailBody)
      const expires = document.createElement('p')
      expires.className = 'panel-approval-expires'
      if (item.expiresAt) expires.textContent = '有效期至：' + new Date(item.expiresAt).toLocaleString()
      const actions = document.createElement('div')
      actions.className = 'panel-actions'
      const deny = document.createElement('button')
      deny.type = 'button'; deny.className = 'panel-button'; deny.textContent = request.kind === 'choice' ? '取消选择' : '拒绝'
      const approve = document.createElement('button')
      approve.type = 'button'; approve.className = 'panel-button panel-primary'; approve.textContent = request.kind === 'plan' ? '确认并执行' : '确认'
      // 会话级授权：本会话后续工具调用不再逐个确认，Service 重启或会话结束后失效。
      const remember = document.createElement('button')
      remember.type = 'button'; remember.className = 'panel-button'; remember.textContent = '本会话全部允许'
      remember.title = '本会话后续工具调用不再逐个确认；Service 重启或会话结束后失效'
      deny.addEventListener('click', () => this._decide(item, false))
      approve.addEventListener('click', () => this._decide(item, true))
      remember.addEventListener('click', () => this._decide(item, true, 'session'))
      actions.append(deny)
      if (request.kind === 'choice') {
        for (const option of request.options || []) {
          const button = uiNode('button', 'panel-button panel-choice', option.label)
          button.type = 'button'
          if (option.description) button.appendChild(uiNode('span', 'panel-choice-description', option.description))
          button.addEventListener('click', () => this._decide(item, true, undefined, option.id))
          actions.appendChild(button)
        }
      } else actions.appendChild(approve)
      if (!item.workflow && !['plan', 'choice'].includes(request.kind)) actions.append(remember)
      card.append(title, summary)
      if (request.operations?.length) {
        const operations = uiNode('details', 'panel-plan-operations')
        operations.appendChild(uiNode('summary', undefined, '完整执行清单（' + request.operations.length + ' 项）'))
        operations.addEventListener('toggle', () => {
          if (!operations.open || operations.dataset.loaded) return
          operations.dataset.loaded = 'true'
          const list = uiNode('ol')
          for (const step of request.operations) list.appendChild(uiNode('li', undefined, step.summary || step.capabilityId))
          operations.appendChild(list)
        })
        card.appendChild(operations)
      }
      if (request.kind !== 'choice') card.appendChild(detail)
      card.append(expires, actions)
      this._approvalList.appendChild(card)
      this._emit('approval-request', { id: item.id })
    }
    if (this._followBottom) this._scrollToBottom()
  }
}

// Custom-element registrations cannot be replaced. A new version gets its own tag
// only when another constructor already owns the compatibility tag.
const PANEL_TAG = customElements.get('agent-panel') && customElements.get('agent-panel') !== AgentPanelElement
  ? 'agent-panel-v' + VERSION.split('.').join('-') : 'agent-panel'

function defineAgentPanel() {
  if (!customElements.get(PANEL_TAG)) customElements.define(PANEL_TAG, AgentPanelElement)
  if (customElements.get(PANEL_TAG) !== AgentPanelElement) throw fail('组件版本注册冲突，已停止挂载。')
  return AgentPanelElement
}

defineAgentPanel()

const AgentPanel = Object.freeze({
  tag: PANEL_TAG,
  version: VERSION,
  element: AgentPanelElement,
  define: defineAgentPanel,
  async mount(container, options) {
    if (!container || typeof container.appendChild !== 'function') throw fail('mount 需要有效的容器元素。')
    defineAgentPanel()
    const element = document.createElement(PANEL_TAG)
    element.style.display = 'block'
    container.appendChild(element)
    try { await element.connect(options) } catch (error) {
      // 保留需要人工核对的面板及恢复按钮；其他挂载失败仍按原契约抛出。
      if (!element.blocked) { element.remove(); throw error }
    }
    return element
  },
  unmount(element) {
    if (!element) return
    if (typeof element.disconnect === 'function') element.disconnect()
    if (element.parentNode) element.parentNode.removeChild(element)
  }
})
