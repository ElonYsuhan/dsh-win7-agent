'use strict'

const { posix: path } = require('path')
const { TextDecoder } = require('util')
const { readZip } = require('./zip')
const { parse } = require('./xml')

const MiB = 1024 * 1024
const MAX_SLIDES = 300
const MAX_BOXES = 128
const MAX_IMAGE_BYTES = 2 * MiB
const MAX_IMAGE_PIXELS = 8_000_000
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const OPC = 'http://schemas.openxmlformats.org/package/2006/relationships'
const TRANSITIONAL = 'http://schemas.openxmlformats.org/'
const STRICT = 'http://purl.oclc.org/ooxml/'
const NS = [TRANSITIONAL, STRICT].map((base, i) => ({
  w: base + 'wordprocessingml/' + (i ? '' : '2006/') + 'main',
  p: base + 'presentationml/' + (i ? '' : '2006/') + 'main',
  a: base + 'drawingml/' + (i ? '' : '2006/') + 'main',
  wp: base + 'drawingml/' + (i ? '' : '2006/') + 'wordprocessingDrawing',
  pic: base + 'drawingml/' + (i ? '' : '2006/') + 'picture',
  r: base + 'officeDocument/' + (i ? '' : '2006/') + 'relationships',
}))

function is(node, local, uri) { return node && node.local === local && node.uri === uri }
function child(node, local, uri = node && node.uri) {
  return node && node.children.find(c => is(c, local, uri))
}
function attr(node, local, uri) {
  if (!node) return undefined
  if (!uri) return node.attrs[local]
  const key = Object.keys(node.attrs).find(name => {
    const colon = name.indexOf(':')
    return colon > 0 && name.slice(colon + 1) === local && node.ns[name.slice(0, colon)] === uri
  })
  return key === undefined ? undefined : node.attrs[key]
}
function integer(value) {
  return typeof value === 'string' && /^-?\d{1,12}$/.test(value) ? Number(value) : undefined
}
function limited() { return new Error('OFFICE_PREVIEW_LIMIT: 文件内容超过预览上限，请打开原文件') }
function invalid() { return new Error('OFFICE_PREVIEW_INVALID: 文件损坏或无法读取，请打开原文件') }

function partReader(files) {
  let bytesLeft = 12 * MiB, workLeft = 8_000_000
  return function read(name, local, uri) {
    const bytes = files.get(name)
    if (!bytes) throw invalid()
    if (bytes.length > 6 * MiB || (bytesLeft -= bytes.length) < 0) throw limited()
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8'
    let node
    try {
      const xml = new TextDecoder(encoding, { fatal: true }).decode(bytes)
      // The shared parser copies in-scope namespace bindings for each tag.
      // Bound that work as well as inputs and output, including across slides.
      const prefixes = new Set()
      for (const declaration of xml.matchAll(/\sxmlns(?::([\w:.-]+))?\s*=/g)) prefixes.add(declaration[1] || '')
      const tag = /</g
      while (tag.test(xml)) {
        workLeft -= 1 + prefixes.size
        if (workLeft < 0) throw limited()
      }
      node = parse(xml)
    } catch (error) {
      if (isLimit(error)) throw limited()
      throw invalid()
    }
    if (node.local !== local || (uri && node.uri !== uri)) throw invalid()
    return node
  }
}
function isLimit(error) { return /^(?:OFFICE_PREVIEW_LIMIT:|XML_COMPLEXITY_LIMIT$)/.test(error.message) }

function budget() {
  let items = 6000, text = 320_000, visuals = 2400
  return {
    truncated: false,
    visualTruncated: false,
    visual() {
      if (visuals > 0) { visuals--; return true }
      this.visualTruncated = true
      return false
    },
    item() {
      if (items > 0) { items--; return true }
      this.truncated = true
      return false
    },
    text(value) {
      if (value.length > text) {
        this.truncated = true
        // Don't leave half a supplementary code point at the boundary.
        value = value.slice(0, text).replace(/[\uD800-\uDBFF]$/, '')
      }
      text -= value.length
      return value
    },
  }
}

function* wordContents(node, w, wrappers) {
  for (const entry of node.children) {
    if (entry.uri !== w) continue
    if (entry.local === 'sdt') {
      const content = child(entry, 'sdtContent')
      if (content) yield* wordContents(content, w, wrappers)
    } else if (wrappers.includes(entry.local)) yield* wordContents(entry, w, wrappers)
    else yield entry
  }
}

function hidden(node) { return ['1', 'true'].includes(attr(node, 'hidden')) }

function altText(...nodes) {
  for (const node of nodes) {
    const value = attr(node, 'descr') || attr(node, 'title')
    if (value) return value.slice(0, 256).replace(/[\uD800-\uDBFF]$/, '')
  }
  return ''
}

function imageId(fill, ns) {
  const { a, r } = ns
  // Don't present an uncropped image in place of a crop or a tiled fill.
  if (child(fill, 'tile', a)) return undefined
  for (const rect of [child(fill, 'srcRect', a), child(child(fill, 'stretch', a), 'fillRect', a)]) {
    if (['l', 't', 'r', 'b'].some(edge => attr(rect, edge) !== undefined && !/^0+(?:\.0+)?%?$/.test(attr(rect, edge)))) return undefined
  }
  return attr(child(fill, 'blip', a), 'embed', r)
}

function wordImage(drawing, ns, image) {
  const { wp, a, pic } = ns
  const inline = child(drawing, 'inline', wp)
  const properties = child(inline, 'docPr', wp)
  const graphic = child(child(inline, 'graphic', a), 'graphicData', a)
  if (attr(graphic, 'uri') !== pic) return undefined
  const picture = child(graphic, 'pic', pic)
  const metadata = child(child(picture, 'nvPicPr', pic), 'cNvPr', pic)
  if (hidden(properties) || hidden(metadata)) return undefined
  const src = image(imageId(child(picture, 'blipFill', pic), ns))
  if (!src) return undefined
  const alt = altText(properties, metadata)
  const cx = integer(attr(child(inline, 'extent', wp), 'cx'))
  const width = cx > 0 ? Math.max(1, Math.min(4096, Math.round(cx / 9525))) : undefined
  return { type: 'image', src, alt, ...(width ? { width } : {}) }
}

function wordParagraph(node, out, b, ns, image) {
  const { w } = ns
  const props = child(node, 'pPr')
  const val = (local) => attr(child(props, local), 'val', w)
  const outline = integer(val('outlineLvl'))
  const style = /^(?:heading\s*([1-9])|(title))$/i.exec(val('pStyle') || '')
  const level = outline !== undefined ? (outline >= 0 && outline < 9 ? Math.min(6, outline + 1) : 0)
    : style ? Math.min(6, Number(style[1]) || 1) : 0
  const pageBreak = () => {
    if (!b.item()) return false
    out.push({ type: 'page-break' })
    return true
  }
  if (child(props, 'pageBreakBefore') && !['0', 'false', 'off'].includes(val('pageBreakBefore')) && !pageBreak()) return
  let text = '', separated = false
  const flush = () => {
    if (!b.item()) return false
    out.push(level ? { type: 'heading', level, text } : { type: 'paragraph', text })
    text = ''
    return true
  }
  // Include visible run text and inline pictures, not field instructions,
  // deleted text, floating drawings or hyperlinks as links.
  for (const run of wordContents(node, w, ['hyperlink', 'fldSimple', 'customXml', 'smartTag', 'ins', 'moveTo'])) {
    if (run.local !== 'r') continue
    for (const part of run.children) {
      if (part.uri !== w) continue
      if (part.local === 't') text += b.text(part.text)
      if (part.local === 'tab') text += b.text('\t')
      if (part.local === 'cr') text += b.text('\n')
      if (part.local === 'drawing') {
        const picture = wordImage(part, ns, image)
        if (picture) {
          if ((text && !flush()) || !b.item()) return
          out.push(picture)
          separated = true
        }
      }
      if (part.local === 'br') {
        const type = attr(part, 'type', w)
        if (type === 'page') {
          if ((text && !flush()) || !pageBreak()) return
          separated = true
        } else if (type !== 'column') text += b.text('\n')
      }
    }
    if (b.truncated) break
  }
  if ((text || !separated) && !flush()) return
  const section = child(props, 'sectPr')
  if (section && [undefined, 'nextPage', 'oddPage', 'evenPage'].includes(attr(child(section, 'type'), 'val', w))) pageBreak()
}

function wordBlocks(node, b, ns, image) {
  const { w } = ns
  const out = []
  for (const entry of wordContents(node, w, ['customXml', 'ins', 'moveTo'])) {
    if (b.truncated) break
    if (entry.local === 'p') wordParagraph(entry, out, b, ns, image)
    if (entry.local !== 'tbl' || !b.item()) continue
    const rows = []
    out.push({ type: 'table', rows })
    for (const row of wordContents(entry, w, ['customXml'])) {
      if (row.local !== 'tr') continue
      if (!b.item()) break
      const cells = []
      const header = child(child(row, 'trPr'), 'tblHeader')
      rows.push({ header: !!header && !['0', 'false', 'off'].includes(attr(header, 'val', w)), cells })
      for (const cell of wordContents(row, w, ['customXml'])) {
        if (cell.local !== 'tc') continue
        if (!b.item()) break
        const span = integer(attr(child(child(cell, 'tcPr'), 'gridSpan'), 'val', w))
        cells.push({ span: Math.max(1, Math.min(64, span || 1)), blocks: wordBlocks(cell, b, ns, image) })
        if (b.truncated) break
      }
      if (b.truncated) break
    }
  }
  return out
}

function relationshipMap(read, part) {
  const name = part ? path.join(path.dirname(part), '_rels', path.basename(part) + '.rels') : '_rels/.rels'
  const out = new Map()
  for (const entry of read(name, 'Relationships', OPC).children) {
    if (!is(entry, 'Relationship', OPC)) continue
    const { Id, Target, Type, TargetMode } = entry.attrs
    if (!Id || out.has(Id)) throw invalid()
    out.set(Id, { target: Target, type: Type, external: TargetMode !== undefined && TargetMode !== 'Internal' })
  }
  return out
}

function relationshipTarget(part, rel) {
  if (!rel || rel.external || !rel.target || rel.target.length > 1024) throw invalid()
  let target
  try { target = decodeURIComponent(rel.target) } catch { throw invalid() }
  if (/[\\:?#\u0000-\u001f]/.test(target) || target.startsWith('//')) throw invalid()
  const name = target.startsWith('/') ? path.normalize(target.slice(1)) : path.join(path.dirname(part), target)
  if (!name || name === '.' || name === '..' || name.startsWith('../') || name.startsWith('/')) throw invalid()
  return name
}

function partRelationships(read, files, part) {
  const name = path.join(path.dirname(part), '_rels', path.basename(part) + '.rels')
  let cached, failure
  return () => {
    if (failure) throw failure
    if (!cached) {
      try { cached = files.has(name) ? relationshipMap(read, part) : new Map() }
      catch (error) { failure = error; throw error }
    }
    return cached
  }
}

function pngDimensions(bytes) {
  if (bytes.length < 45 || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') return
  const colorType = bytes[25], depth = bytes[24]
  const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }
  if (!depths[colorType]?.includes(depth) || bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] > 1) return
  let hasData = false
  for (let pos = 33, chunks = 0; pos + 12 <= bytes.length && chunks < 4096; chunks++) {
    const length = bytes.readUInt32BE(pos), tag = bytes.toString('latin1', pos + 4, pos + 8)
    pos += length + 12
    if (pos > bytes.length || ['IHDR', 'acTL', 'fcTL', 'fdAT'].includes(tag)) return
    if (tag === 'IDAT' && length) hasData = true
    if (tag === 'IEND') return hasData && !length && pos === bytes.length
      ? [bytes.readUInt32BE(16), bytes.readUInt32BE(20)] : undefined
  }
}

function jpegDimensions(bytes) {
  if (bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return
  let pos = 2, size
  while (pos + 4 <= bytes.length && bytes[pos++] === 0xff) {
    while (pos < bytes.length && bytes[pos] === 0xff) pos++
    if (pos + 3 > bytes.length) return
    const marker = bytes[pos++], length = bytes.readUInt16BE(pos)
    if (marker <= 0xbf || marker >= 0xd0 && marker <= 0xd9 || length < 2 || pos + length > bytes.length - 2) return
    if (marker === 0xda) return length >= 8 && pos + length < bytes.length - 2 ? size : undefined
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (size || ![0xc0, 0xc1, 0xc2].includes(marker) || length < 11 || bytes[pos + 2] !== 8) return
      const components = bytes[pos + 7]
      if (![1, 3, 4].includes(components) || length !== 8 + 3 * components) return
      size = [bytes.readUInt16BE(pos + 5), bytes.readUInt16BE(pos + 3)]
    }
    pos += length
  }
}

function raster(bytes) {
  const format = bytes.subarray(0, PNG.length).equals(PNG) ? 'png'
    : bytes[0] === 0xff && bytes[1] === 0xd8 ? 'jpeg' : undefined
  const size = format === 'png' ? pngDimensions(bytes) : format === 'jpeg' ? jpegDimensions(bytes) : undefined
  if (!size || size.some(n => n <= 0)) return
  return { format, size }
}

function images(files, b) {
  let count = 0, byteSize = 0, pixelCount = 0, encodedSize = 0
  const cache = new Map(), read = partReader(files)
  // Optional pictures must not spend the XML budget for other slides' text.
  function image(part, rels, relationshipType, id) {
    if (!id) return undefined
    let name
    try {
      const rel = rels().get(id)
      if (!rel || rel.type !== relationshipType) return undefined
      name = relationshipTarget(part, rel)
    } catch (error) {
      if (isLimit(error)) b.visualTruncated = true
      return undefined
    }
    const bytes = files.get(name)
    if (!bytes) return undefined
    if (bytes.length > MAX_IMAGE_BYTES) { b.visualTruncated = true; return undefined }
    if (!cache.has(name)) cache.set(name, raster(bytes))
    const info = cache.get(name)
    if (!info) return undefined
    const prefix = `data:image/${info.format};base64,`
    const length = prefix.length + 4 * Math.ceil(bytes.length / 3)
    const pixels = info.size[0] * info.size[1]
    // Charge every displayed occurrence, even for repeated relationships to the same part.
    if (info.size.some(n => n > 4096) || pixels > MAX_IMAGE_PIXELS || pixelCount + pixels > 16_000_000
      || byteSize + bytes.length > 3 * MiB || encodedSize + length > 4 * MiB || count >= 32) {
      b.visualTruncated = true
      return undefined
    }
    count++
    byteSize += bytes.length
    pixelCount += pixels
    encodedSize += length
    return info.src || (info.src = prefix + bytes.toString('base64'))
  }
  return (part, ns) => {
    const rels = partRelationships(read, files, part)
    return id => image(part, rels, ns.r + '/image', id)
  }
}

function dimensions(node, x, y) {
  const pair = [integer(attr(node, x)), integer(attr(node, y))]
  return pair.every(v => v !== undefined) ? pair : undefined
}
function transform(props, a) {
  const xfrm = is(props, 'xfrm', a) ? props : child(props, 'xfrm', a)
  const offset = dimensions(child(xfrm, 'off', a), 'x', 'y')
  const size = dimensions(child(xfrm, 'ext', a), 'cx', 'cy')
  return offset && size && size[0] > 0 && size[1] > 0 ? [...offset, ...size] : undefined
}
function placeholder(shape, p) {
  const node = child(child(child(shape, 'nvSpPr', p), 'nvPr', p), 'ph', p)
  return node && { idx: attr(node, 'idx') || '0', role: attr(node, 'type') || 'obj' }
}
function simpleTransform(xfrm) {
  return ['rot', 'flipH', 'flipV'].every(name => {
    const value = attr(xfrm, name)
    return value === undefined || value === '0' || (name !== 'rot' && value === 'false')
  })
}
function* slideShapes(node, ns, project = rect => rect, visualLayout = true) {
  if (!node) return
  const { p, a } = ns
  for (const shape of node.children) {
    if (is(shape, 'sp', p) || is(shape, 'pic', p)) yield { shape, project, visualLayout }
    if (!is(shape, 'grpSp', p)) continue
    const group = child(child(shape, 'grpSpPr', p), 'xfrm', a)
    const rect = transform(group, a)
    const origin = dimensions(child(group, 'chOff', a), 'x', 'y')
    const size = dimensions(child(group, 'chExt', a), 'cx', 'cy')
    const scale = rect && origin && size && size[0] > 0 && size[1] > 0 ? [rect[2] / size[0], rect[3] / size[1]] : undefined
    yield* slideShapes(shape, ns, scale ? ([x, y, width, height]) => project([
      rect[0] + (x - origin[0]) * scale[0], rect[1] + (y - origin[1]) * scale[1],
      width * scale[0], height * scale[1],
    ]) : () => undefined, visualLayout && simpleTransform(group) && !hidden(child(child(shape, 'nvGrpSpPr', p), 'cNvPr', p)))
  }
}
function shapeTree(slide) { return child(child(slide, 'cSld'), 'spTree') }

function slideLayout(read, rels, part, ns, layouts) {
  const rel = [...rels().values()].find(entry => entry.type === ns.r + '/slideLayout' && !entry.external)
  if (!rel) return []
  const target = relationshipTarget(part, rel)
  if (!layouts.has(target)) {
    const placeholders = []
    for (const { shape, project } of slideShapes(shapeTree(read(target, 'sldLayout', ns.p)), ns)) {
      const ph = placeholder(shape, ns.p)
      const rect = transform(child(shape, 'spPr', ns.p), ns.a)
      if (ph && rect) placeholders.push({ ...ph, rect: project(rect) })
      if (placeholders.length === MAX_BOXES) break
    }
    layouts.set(target, placeholders)
  }
  return layouts.get(target)
}

function slideText(body, a) {
  const lines = []
  let size, align
  for (const para of body.children) {
    if (!is(para, 'p', a)) continue
    const props = child(para, 'pPr')
    const alignment = attr(props, 'algn')
    align = align || (alignment === 'l' ? 'left' : alignment === 'ctr' ? 'center' : alignment === 'r' ? 'right' : undefined)
    let text = ''
    for (const span of para.children) {
      if (span.uri !== a) continue
      if (span.local === 'br') text += '\n'
      if (span.local !== 'r' && span.local !== 'fld') continue
      const run = child(span, 't')
      if (!run) continue
      text += run.text
      size = size || integer(attr(child(span, 'rPr'), 'sz')) || integer(attr(child(props, 'defRPr'), 'sz'))
    }
    lines.push(text)
  }
  return { text: lines.join('\n'), size, align }
}

function positionOf(rect, dimensions) {
  if (!rect) return undefined
  const position = rect.map((v, i) => v / dimensions[i % 2])
  return position.every(v => Number.isFinite(v) && Math.abs(v) <= 4) && position[2] > 0 && position[3] > 0
    && position[0] < 1 && position[1] < 1 && position[0] + position[2] > 0 && position[1] + position[3] > 0 ? position : undefined
}
function solidColor(node, a) {
  const color = child(child(node, 'solidFill', a), 'srgbClr', a)
  const value = attr(color, 'val')
  return /^[\da-f]{6}$/i.test(value || '') && !color.children.length ? '#' + value.toLowerCase() : undefined
}
function slidePicture(node, props, position, ns, image) {
  const geom = child(props, 'prstGeom', ns.a)
  if (!image || child(props, 'custGeom', ns.a) || (geom && attr(geom, 'prst') !== 'rect')) return undefined
  const src = image(imageId(child(node, 'blipFill', ns.p), ns))
  if (!src) return undefined
  return { type: 'image', src, alt: altText(child(child(node, 'nvPicPr', ns.p), 'cNvPr', ns.p)), position }
}
function slideGeometry(props, position, ns) {
  const shape = attr(child(props, 'prstGeom', ns.a), 'prst')
  if (!['rect', 'roundRect', 'ellipse'].includes(shape)) return undefined
  const fill = solidColor(props, ns.a)
  if (!fill) return undefined
  const stroke = solidColor(child(props, 'ln', ns.a), ns.a)
  return { type: 'shape', shape, fill, ...(stroke ? { stroke } : {}), position }
}

function readSlide(read, files, part, ns, dimensions, layouts, b, imagesForPart) {
  const slide = read(part, 'sld', ns.p), tree = shapeTree(slide)
  if (!tree) throw invalid()
  const rels = partRelationships(read, files, part)
  const image = imagesForPart && imagesForPart(part, ns)
  const background = solidColor(child(child(child(slide, 'cSld'), 'bg'), 'bgPr'), ns.a)
  const boxes = []
  let layout, textCount = 0, shapeCount = 0, pictureCount = 0, textClipped = false, truncated = false
  for (const { shape, project, visualLayout } of slideShapes(tree, ns)) {
    const picture = is(shape, 'pic', ns.p)
    if (picture && !image) continue
    const props = child(shape, 'spPr')
    const own = transform(props, ns.a)
    let rect = own && project(own)
    const position = positionOf(rect, dimensions)
    const metadata = child(child(shape, picture ? 'nvPicPr' : 'nvSpPr'), 'cNvPr')
    if (position && visualLayout && !hidden(metadata) && simpleTransform(child(props, 'xfrm', ns.a))) {
      const box = picture ? slidePicture(shape, props, position, ns, image) : slideGeometry(props, position, ns)
      if (box) {
        if (picture) { boxes.push(box); pictureCount++ }
        else if (shapeCount === MAX_BOXES) truncated = true
        else { boxes.push(box); shapeCount++ }
      }
    }
    const body = child(shape, 'txBody')
    if (picture || textClipped || !body) continue
    const { text, size, align } = slideText(body, ns.a)
    if (!text.trim()) continue
    if (textCount === MAX_BOXES) { textClipped = truncated = true; continue }
    if (!b.item()) break
    textCount++
    const ph = placeholder(shape, ns.p)
    const role = ph && (ph.role === 'title' || ph.role === 'ctrTitle') ? 'title' : 'text'
    if (!rect && ph) {
      layout = layout || slideLayout(read, rels, part, ns, layouts)
      const match = layout.find(item => item.idx === ph.idx && item.role === ph.role)
        || layout.find(item => item.idx === ph.idx)
      rect = match && match.rect
    }
    const box = { text: b.text(text), role }
    if (['left', 'center', 'right'].includes(align)) box.align = align
    if (size > 0) box.font = Math.max(0.7, Math.min(16, size * 12700 / dimensions[0]))
    const textPosition = position || positionOf(rect, dimensions)
    if (textPosition) box.position = textPosition
    boxes.push(box)
    if (b.truncated) break
  }
  // Keep the original per-slide total cap. Reserve text first, then pictures,
  // retaining document draw order for everything that fits.
  let picturesLeft = Math.min(pictureCount, MAX_BOXES - textCount)
  let shapesLeft = MAX_BOXES - textCount - picturesLeft
  const visible = boxes.filter(box => !box.type || (box.type === 'image' ? picturesLeft-- > 0 : shapesLeft-- > 0 && b.visual()))
  return { boxes: visible, ...(background ? { background } : {}), ...(truncated || visible.length < boxes.length ? { truncated: true } : {}) }
}

function presentation(read, files, part, root, ns, b, selected, imagesForPart) {
  const list = child(root, 'sldIdLst')
  const ids = list ? list.children.filter(node => is(node, 'sldId', ns.p)) : []
  const declared = dimensions(child(root, 'sldSz'), 'cx', 'cy')
  const size = declared && declared.every(d => d > 0) && declared[0] / declared[1] >= 0.2 && declared[0] / declared[1] <= 5 ? declared : [9144000, 6858000]
  const slides = [], layouts = new Map()
  if (ids.length) {
    const rels = relationshipMap(read, part)
    for (const [index, node] of ids.slice(0, MAX_SLIDES).entries()) {
      if (!b.item()) break
      const relationship = rels.get(attr(node, 'id', ns.r))
      if (!relationship || relationship.type !== ns.r + '/slide') throw invalid()
      const target = relationshipTarget(part, relationship)
      try { slides.push(readSlide(read, files, target, ns, size, layouts, b, index === selected ? imagesForPart : undefined)) }
      catch (error) {
        if (!isLimit(error)) throw error
        b.truncated = true
        break
      }
      if (b.truncated) break
    }
  }
  if (slides.length < ids.length || slides.some(slide => slide.truncated)) b.truncated = true
  return { slides, slideCount: ids.length, aspectRatio: size[0] / size[1] }
}

function previewOffice(bytes, title, options = {}) {
  const ext = typeof title === 'string' && /\.(docx|pptx)$/i.exec(title)
  if (!ext) throw new Error('OFFICE_PREVIEW_UNSUPPORTED: 此格式不支持 Office 预览')
  if (!Buffer.isBuffer(bytes)) throw invalid()
  if (bytes.length > 8 * MiB) throw limited()
  let files
  try { files = readZip(bytes) } catch { throw invalid() }
  const read = partReader(files), b = budget()
  const word = ext[1].toLowerCase() === 'docx'
  let part = word ? 'word/document.xml' : 'ppt/presentation.xml'
  if (files.has('_rels/.rels')) {
    const office = [...relationshipMap(read, '').values()].find(rel => NS.some(ns => rel.type === ns.r + '/officeDocument'))
    part = relationshipTarget('', office)
  }
  const root = read(part, word ? 'document' : 'presentation')
  const ns = NS.find(item => root.uri === (word ? item.w : item.p))
  if (!ns) throw invalid()
  const kind = word ? 'office-document' : 'office-presentation'
  const imagesForPart = images(files, b)
  let content, notice
  if (word) {
    const body = child(root, 'body')
    if (!body) throw invalid()
    content = { blocks: wordBlocks(body, b, ns, imagesForPart(part, ns)) }
    notice = '图文预览：显示正文、表格、显式分页和受支持的嵌入图片，不还原原件版式。'
  } else {
    const selected = options && Number.isSafeInteger(options.slide) && options.slide >= 0 ? options.slide : 0
    content = presentation(read, files, part, root, ns, b, selected, imagesForPart)
    notice = '图文预览：显示文字、部分基本形状及当前页受支持的嵌入图片，不还原原件版式或动画。'
  }
  return { kind, title: title.slice(0, 512), ...content, notice, ...(b.truncated || b.visualTruncated ? { truncated: true } : {}) }
}

function wordOutline(bytes) {
  let files
  try { files = readZip(bytes) } catch { throw invalid() }
  const read = partReader(files)
  const part = files.has('_rels/.rels') ? relationshipTarget('', [...relationshipMap(read, '').values()]
    .find(rel => NS.some(ns => rel.type === ns.r + '/officeDocument'))) : 'word/document.xml'
  const root = read(part, 'document')
  const ns = NS.find(item => item.w === root.uri)
  const body = child(root, 'body')
  if (!ns || !body) throw invalid()
  const w = ns.w, val = (node, name) => attr(child(node, name), 'val', w)
  const styles = new Map()
  const rel = [...partRelationships(read, files, part)().values()].find(item => item.type === ns.r + '/styles')
  const stylesPart = rel ? relationshipTarget(part, rel) : path.join(path.dirname(part), 'styles.xml')
  if (files.has(stylesPart)) {
    for (const style of read(stylesPart, 'styles', w).children) {
      if (is(style, 'style', w)) styles.set(attr(style, 'styleId', w), { level: val(child(style, 'pPr'), 'outlineLvl'), parent: val(style, 'basedOn') })
    }
  }
  function styleLevel(id) {
    for (let hops = 0; id && hops < 24; hops++) {
      const style = styles.get(id)
      if (style?.level !== undefined) return style.level
      const heading = /^heading\s*([1-9])$/i.exec(id)
      if (heading) return String(Number(heading[1]) - 1)
      id = style?.parent
    }
  }
  const wrapper = ['sdtContent', 'customXml', 'ins']
  const inline = ['r', 'hyperlink', 'smartTag', ...wrapper]
  const outline = []
  for (const node of wordContents(body, w, wrapper)) {
    if (!is(node, 'p', w)) continue
    const props = child(node, 'pPr')
    const level = integer(val(props, 'outlineLvl') ?? styleLevel(val(props, 'pStyle')))
    if (level === undefined || level < 0 || level >= 9) continue
    let label = ''
    const names = []
    for (const item of wordContents(node, w, inline)) {
      if (is(item, 't', w)) label += item.text.slice(0, 160 - label.length)
      if (is(item, 'bookmarkStart', w) && names.length < 4) {
        const name = attr(item, 'name', w)
        if (name && name.length <= 100) names.push(name)
      }
    }
    const anchor = attr(node, 'paraId', 'http://schemas.microsoft.com/office/word/2010/wordml')
    if (label.trim()) outline.push({ label: label.trim(), level, anchor: /^[0-9a-f]{8}$/i.test(anchor) ? anchor.toUpperCase() : '', bookmarks: names })
    if (outline.length === 320) break
  }
  return outline
}

function presentationOutline(bytes) {
  let files
  try { files = readZip(bytes) } catch { throw invalid() }
  const read = partReader(files)
  const part = files.has('_rels/.rels') ? relationshipTarget('', [...relationshipMap(read, '').values()]
    .find(rel => NS.some(ns => rel.type === ns.r + '/officeDocument'))) : 'ppt/presentation.xml'
  const root = read(part, 'presentation')
  const ns = NS.find(item => item.p === root.uri)
  if (!ns) throw invalid()
  const list = child(root, 'sldIdLst')
  const ids = list?.children.filter(node => is(node, 'sldId', ns.p)) || []
  if (!ids.length) return []
  const rels = relationshipMap(read, part), titles = []
  for (const id of ids.slice(0, MAX_SLIDES)) {
    const rel = rels.get(attr(id, 'id', ns.r))
    if (!rel || rel.type !== ns.r + '/slide') throw invalid()
    try {
      const slide = read(relationshipTarget(part, rel), 'sld', ns.p)
      let title
      for (const { shape } of slideShapes(shapeTree(slide), ns)) {
        if (!['title', 'ctrTitle'].includes(placeholder(shape, ns.p)?.role)) continue
        const body = child(shape, 'txBody', ns.p)
        if (body) title = slideText(body, ns.a).text.replace(/\s+/g, ' ').trim().slice(0, 160)
        if (title) break
      }
      titles.push(title || null)
    } catch (error) {
      if (!isLimit(error)) throw error
      break
    }
  }
  return titles
}

module.exports = { previewOffice, wordOutline, presentationOutline }
