'use strict'

const assert = require('assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { deflateSync } = require('zlib')
const { writeZip } = require('../src/main/mcp/documents/zip')
const { escape } = require('../src/main/mcp/documents/xml')
const { previewOffice } = require('../src/main/mcp/documents/office-preview')
const { previewWorkspaceOffice } = require('../server/file-api')

const base = 'http://schemas.openxmlformats.org/'
const W = base + 'wordprocessingml/2006/main'
const P = base + 'presentationml/2006/main'
const A = base + 'drawingml/2006/main'
const R = base + 'officeDocument/2006/relationships'
const OPC = base + 'package/2006/relationships'
const WP = base + 'drawingml/2006/wordprocessingDrawing'
const PIC = base + 'drawingml/2006/picture'
const literal = '<b id="not-markup">原样显示 & 保留</b>'
const word = body => `<w:document xmlns:w="${W}" xmlns:wp="${WP}" xmlns:a="${A}" xmlns:pic="${PIC}" xmlns:rel="${R}"><w:body>${body}</w:body></w:document>`
const para = text => `<w:p><w:r><w:t>${escape(text)}</w:t></w:r></w:p>`
const docx = (xml, parts = []) => writeZip(new Map([['word/document.xml', xml], ...parts]))
const pptNs = `xmlns:p="${P}" xmlns:a="${A}" xmlns:rel="${R}"`
const slide = shapes => `<p:sld ${pptNs}><p:cSld><p:spTree>${shapes}</p:spTree></p:cSld></p:sld>`
const xfrm = (x, y, w, h) => `<a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>`
const txt = text => `<a:r><a:rPr sz="2000"/><a:t>${escape(text)}</a:t></a:r>`
const shape = (text, geometry = '', ph = '') => `<p:sp>${ph}<p:spPr>${geometry}</p:spPr><p:txBody><a:p><a:pPr algn="ctr"/>${txt(text)}<a:br/>${txt('下一行')}</a:p></p:txBody></p:sp>`
const ph = '<p:nvSpPr><p:nvPr><p:ph type="title" idx="2"/></p:nvPr></p:nvSpPr>'
const rel = (id, type, target, extra = '') => `<Relationship Id="${id}" Type="${R}/${type}" Target="${target}" ${extra}/>`
const rels = entries => `<Relationships xmlns="${OPC}">${entries}</Relationships>`
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAAFElEQVR4nGP81C/4nwEKmGAMEA0APMkClcZ9Y64AAAAASUVORK5CYII=', 'base64')
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAACAAIBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/AOKr/9k=', 'base64')
const dataImage = (format, buffer) => `data:image/${format};base64,${buffer.toString('base64')}`
const embed = id => `<a:blip rel:embed="${id}"/><a:stretch><a:fillRect/></a:stretch>`
const docImage = (id, alt = literal) => `<w:drawing><wp:inline><wp:extent cx="952500" cy="952500"/><wp:docPr id="1" name="Picture" descr="${escape(alt)}"/><a:graphic><a:graphicData uri="${PIC}"><pic:pic><pic:blipFill>${embed(id)}</pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>`
const picture = (id, alt = literal) => `<p:pic><p:nvPicPr><p:cNvPr id="1" name="Picture" descr="${escape(alt)}"/></p:nvPicPr><p:blipFill>${embed(id)}</p:blipFill><p:spPr>${xfrm(1000000, 500000, 2000000, 1000000)}<a:prstGeom prst="rect"/></p:spPr></p:pic>`
const solid = color => `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>`
const geometry = (name, color, border) => `${xfrm(1000000, 500000, 3000000, 1500000)}<a:prstGeom prst="${name}"/>${solid(color)}${border ? `<a:ln>${solid(border)}</a:ln>` : ''}`
const badImageIds = ['outside', 'external', 'fake', 'jpegFake', 'social', 'animated', 'wrongType', 'missing']
const badImageRelations = rel('outside', 'image', '%2e%2e/%2e%2e/hidden.png')
  + rel('external', 'image', 'https://invalid.example/image.png', 'TargetMode="External"')
  + rel('fake', 'image', 'media/markup.png') + rel('jpegFake', 'image', 'media/broken.jpg')
  + rel('social', 'image', '//invalid.example/file') + rel('animated', 'image', 'media/animated.png')
  + rel('wrongType', 'oleObject', 'media/photo.jpg') + rel('missing', 'image', 'media/absent.png')
const badMedia = [
  ['media/markup.png', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
  ['media/broken.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xd9])],
  ['media/animated.png', Buffer.concat([png.subarray(0, 33), Buffer.from('000000086163544c000000010000000000000000', 'hex'), png.subarray(33)])],
  ['media/photo.jpg', jpeg],
]

const docBytes = docx(word(`
  <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>阶段标题</w:t></w:r></w:p>
  <w:p><w:r><w:t>左</w:t><w:tab/></w:r><w:hyperlink><w:r><w:t>${escape(literal)}</w:t></w:r></w:hyperlink>
    <w:r><w:instrText>隐藏指令</w:instrText><w:br w:type="page"/><w:t>右</w:t><w:br/><w:t>新行</w:t></w:r>
    <w:del><w:r><w:delText>隐藏删除</w:delText></w:r></w:del></w:p>
  <w:tbl><w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr>${para('表头')}</w:tc></w:tr>
    <w:tr><w:tc>${para('甲')}</w:tc><w:tc>${para('乙')}</w:tc></w:tr></w:tbl>
  <w:p><w:pPr><w:pageBreakBefore/><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>新章</w:t></w:r></w:p>`))

function deck(count = 2, target = '../slides/second%20page.xml', extra = '', overflow = false) {
  const id = (i, rid) => `<p:sldId id="${256 + i}" rel:id="${rid}"/>`
  const ordered = Array.from({ length: count }, (_, i) => id(i, i === 0 ? 'r2' : 'r1')).join('')
  const group = '<p:grpSp><p:grpSpPr><a:xfrm><a:off x="500000" y="0"/><a:ext cx="2000000" cy="2000000"/>'
    + '<a:chOff x="0" y="0"/><a:chExt cx="1000000" cy="1000000"/></a:xfrm></p:grpSpPr>'
    + shape('组合文字', xfrm(500000, 500000, 1000000, 500000)) + '</p:grpSp>'
  return writeZip(new Map([
    ['_rels/.rels', rels(rel('root', 'officeDocument', '/deck/main.xml'))],
    ['deck/main.xml', `<p:presentation ${pptNs}><p:sldIdLst>${ordered}</p:sldIdLst><p:sldSz cx="10000000" cy="5000000"/></p:presentation>`],
    ['deck/_rels/main.xml.rels', rels(rel('r1', 'slide', '/slides/first.xml') + rel('r2', 'slide', target, extra))],
    ['slides/first.xml', slide(group)],
    ['slides/second page.xml', slide(shape(literal, '', ph) + shape('无位置') + (overflow ? shape('超额文字').repeat(128) : ''))],
    ['slides/_rels/second page.xml.rels', rels(rel('layout', 'slideLayout', '../layouts/layout.xml')
      + rel('image', 'image', 'https://invalid.example/image.png', 'TargetMode="External"'))],
    ['layouts/layout.xml', `<p:sldLayout ${pptNs}><p:cSld><p:spTree>${shape('模板文案', xfrm(1000000, 1000000, 6000000, 2000000), ph)}</p:spTree></p:cSld></p:sldLayout>`],
    ['slides/unreferenced.xml', 'not XML'],
  ]))
}

const run = value => `<w:p><w:r>${value}</w:r></w:p>`
const inline = id => `<w:t>前</w:t>${docImage(id)}<w:t>后</w:t>`
const mediaParts = [['media/tile.png', png], ...badMedia]
const mediaRels = rel('tile', 'image', '../media/tile.png') + rel('jpeg', 'image', '/media/photo.jpg') + badImageRelations
const docPart = '/custom/document.xml'
const embeddedWord = (body, extraRels = '', extraMedia = []) => writeZip(new Map([
  ['_rels/.rels', rels(rel('root', 'officeDocument', docPart))],
  [docPart.slice(1), word(body)],
  ['custom/_rels/document.xml.rels', rels(mediaRels + extraRels)],
  ...[...mediaParts, ...extraMedia].map(([name, content]) => ['custom/' + name, content]),
  ['media/tile.png', png], ['media/photo.jpg', jpeg],
]))

function embeddedFixtures(shapeCopies = 1) {
  const docBytes = embeddedWord(
    run(inline('tile') + badImageIds.map(id => docImage(id)).join(''))
    + `<w:tbl><w:tr><w:tc>${run(inline('jpeg'))}</w:tc></w:tr></w:tbl>`
    + run(docImage('tile').replace(/wp:inline/g, 'wp:anchor')),
  )
  const master = `<p:presentation ${pptNs}><p:sldIdLst><p:sldId id="256" rel:id="one"/><p:sldId id="257" rel:id="two"/></p:sldIdLst><p:sldSz cx="10000000" cy="5000000"/></p:presentation>`
  const rect = `<p:sp><p:spPr>${geometry('rect', 'C0D0E0', '102030')}</p:spPr></p:sp>`
  const round = shape('图层文字', geometry('roundRect', '102030'))
  const ellipse = `<p:sp><p:spPr>${geometry('ellipse', 'ABCDEF')}</p:spPr></p:sp>`
  const rotated = picture('tile').replace('<a:xfrm>', '<a:xfrm rot="60000">')
  const cropped = picture('tile').replace('<a:stretch>', '<a:srcRect l="25000"/><a:stretch>')
  const hidden = picture('tile').replace('<p:cNvPr ', '<p:cNvPr hidden="1" ')
  const pptBytes = writeZip(new Map([
    ['ppt/presentation.xml', master],
    ['ppt/_rels/presentation.xml.rels', rels(rel('one', 'slide', 'slides/one.xml') + rel('two', 'slide', 'slides/two.xml'))],
    ['ppt/slides/one.xml', slide(rect.repeat(shapeCopies) + picture('tile') + round + ellipse + rotated + cropped + hidden
      + badImageIds.map(id => picture(id)).join('')).replace('<p:spTree>', `<p:bg><p:bgPr>${solid('FEFEFA')}</p:bgPr></p:bg><p:spTree>`)],
    ['ppt/slides/two.xml', slide(picture('jpeg'))],
    ['ppt/slides/_rels/one.xml.rels', rels(mediaRels)],
    ['ppt/slides/_rels/two.xml.rels', rels(mediaRels)],
    ...mediaParts.map(([name, content]) => ['ppt/slides/' + name, content]),
    ['ppt/media/tile.png', png], ['media/photo.jpg', jpeg],
  ]))
  return { docBytes, pptBytes }
}

function imageSmoke() {
  const { docBytes, pptBytes } = embeddedFixtures()
  const docResult = previewOffice(docBytes, 'embedded.docx')
  const block = (format, buffer) => ({ type: 'image', src: dataImage(format, buffer), alt: literal, width: 100 })
  const before = { type: 'paragraph', text: '前' }, after = { type: 'paragraph', text: '后' }
  assert.deepEqual(docResult.blocks, [before, block('png', png), after, {
    type: 'table', rows: [{ header: false, cells: [{ span: 1, blocks: [before, block('jpeg', jpeg), after] }] }],
  }, { type: 'paragraph', text: '' }])
  assert.match(docResult.notice, /图文预览/)
  const repeated = previewOffice(embeddedWord(run(docImage('tile').repeat(40) + '<w:t>保留余下正文</w:t>')), 'embedded.docx')
  assert.equal(repeated.truncated, true)
  assert.equal(repeated.blocks.filter(b => b.type === 'image').length, 32)
  assert.equal(repeated.blocks.at(-1).text, '保留余下正文')

  const hugePixels = sizedPng(3100, 3100), wide = sizedPng(4097, 1), medium = sizedPng(2000, 3500)
  const byteHeavy = sizedPng(2, 2, 1572864), oversized = sizedPng(2, 2, 2 * 1024 * 1024)
  const fixtures = [['hugePixels', hugePixels], ['wide', wide], ['medium', medium], ['byteHeavy', byteHeavy], ['oversized', oversized]]
  const budgeted = previewOffice(embeddedWord(run(['hugePixels', 'wide', 'medium', 'medium', 'medium', 'oversized', 'byteHeavy', 'byteHeavy', 'tile']
    .map(id => docImage(id, id)).join('')), fixtures.map(([id]) => rel(id, 'image', `media/${id}.png`)).join(''),
  fixtures.map(([id, buffer]) => [`media/${id}.png`, buffer])), 'embedded.docx')
  assert.equal(budgeted.truncated, true)
  assert.deepEqual(budgeted.blocks.map(b => b.alt), ['medium', 'medium', 'byteHeavy', 'tile'])

  const first = previewOffice(pptBytes, 'embedded.pptx'), second = previewOffice(pptBytes, 'embedded.pptx', { slide: 1 })
  const position = [0.1, 0.1, 0.2, 0.2], geometryPosition = [0.1, 0.1, 0.3, 0.3]
  assert.equal(first.slideCount, 2)
  assert.equal(first.slides[0].background, '#fefefa')
  assert.deepEqual(first.slides[0].boxes, [
    { type: 'shape', shape: 'rect', fill: '#c0d0e0', stroke: '#102030', position: geometryPosition },
    { type: 'image', src: dataImage('png', png), alt: literal, position },
    { type: 'shape', shape: 'roundRect', fill: '#102030', position: geometryPosition },
    { text: '图层文字\n下一行', role: 'text', align: 'center', font: 2.54, position: geometryPosition },
    { type: 'shape', shape: 'ellipse', fill: '#abcdef', position: geometryPosition },
  ])
  assert.deepEqual(first.slides[1].boxes, [])
  assert.deepEqual(second.slides[0].boxes, first.slides[0].boxes.filter(b => b.type !== 'image'))
  assert.deepEqual(second.slides[1].boxes, [{ type: 'image', src: dataImage('jpeg', jpeg), alt: literal, position }])
  assert(!JSON.stringify(second).includes(dataImage('png', png)))
  assert(!JSON.stringify(first).includes(dataImage('jpeg', jpeg)))
  assert.equal(first.truncated, undefined)
  assert.match(first.notice, /图文预览/)
  const dense = previewOffice(embeddedFixtures(128).pptBytes, 'dense-visuals.pptx')
  assert.equal(dense.truncated, true)
  assert.equal(dense.slides[0].boxes.length, 128)
  assert.deepEqual(dense.slides[0].boxes.slice(-2), [first.slides[0].boxes[1], first.slides[0].boxes[3]])
  console.log('Office preview: embedded PNG/JPEG, draw order, page scoping and raster limits passed')
}

// Synthesize flat grayscale rows without allocating a fixture on disk. An ancillary
// chunk drives the encoded byte limits without inflating decoded pixel dimensions.
function sizedPng(width, height, padding = 0) {
  const chunk = (name, bytes) => {
    const label = Buffer.from(name)
    const out = Buffer.alloc(12 + bytes.length)
    out.writeUInt32BE(bytes.length); label.copy(out, 4); bytes.copy(out, 8)
    let crc = 0xffffffff
    for (const byte of out.subarray(4, out.length - 4)) {
      crc ^= byte
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
    }
    out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, out.length - 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8
  const parts = [png.subarray(0, 8), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.alloc((width + 1) * height)))]
  if (padding) parts.push(chunk('paDd', Buffer.alloc(padding)))
  parts.push(chunk('IEND', Buffer.alloc(0)))
  return Buffer.concat(parts)
}

async function parseSmoke() {
  const deckBytes = deck()
  const doc = previewOffice(docBytes, '文档.DOCX'), ppt = previewOffice(deckBytes, '演示.pptx')
  if (process.argv.includes('--workspace')) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-office-fixture-'))
    try {
      const workspace = { data: { workspacePath: temp } }
      const docFile = path.join(temp, doc.title), deckFile = path.join(temp, ppt.title)
      fs.writeFileSync(docFile, docBytes)
      fs.writeFileSync(deckFile, deckBytes)
      assert.deepEqual(await previewWorkspaceOffice(workspace, docFile), doc)
      assert.deepEqual(await previewWorkspaceOffice(workspace, deckFile), ppt)
      console.log('Office preview: workspace entry passed')
    } finally { fs.rmSync(temp, { recursive: true, force: true }) }
  }
  assert.equal(doc.kind, 'office-document')
  assert.equal(doc.title, '文档.DOCX')
  assert.deepEqual(doc.blocks.map(b => b.type), ['heading', 'paragraph', 'page-break', 'paragraph', 'table', 'page-break', 'heading'])
  assert.deepEqual(doc.blocks[0], { type: 'heading', level: 2, text: '阶段标题' })
  assert.equal(doc.blocks[1].text, '左\t' + literal)
  assert.equal(doc.blocks[3].text, '右\n新行')
  assert.deepEqual(doc.blocks[4].rows[0], { header: true, cells: [{ span: 2, blocks: [{ type: 'paragraph', text: '表头' }] }] })
  assert.equal(doc.blocks[4].rows[1].cells[1].blocks[0].text, '乙')
  assert.equal(doc.blocks[6].level, 1)
  assert.equal(ppt.kind, 'office-presentation')
  assert.equal(ppt.slideCount, 2)
  assert.equal(ppt.aspectRatio, 2)
  assert.deepEqual(ppt.slides[0].boxes[0], {
    text: literal + '\n下一行', role: 'title', align: 'center', font: 2.54, position: [0.1, 0.2, 0.6, 0.4],
  })
  assert.equal(ppt.slides[0].boxes[1].position, undefined)
  assert.equal(ppt.slides[1].boxes[0].text, '组合文字\n下一行')
  assert.deepEqual(ppt.slides[1].boxes[0].position, [0.15, 0.2, 0.2, 0.2])
  assert(!JSON.stringify(ppt).includes('invalid.example'))

  const longDoc = previewOffice(docx(word(para('a'.repeat(319999) + '🟢') + para('之后'))), 'long.docx')
  assert.equal(longDoc.truncated, true)
  assert.equal(longDoc.blocks[0].text, 'a'.repeat(319999))
  const manySlides = previewOffice(deck(305), 'long.pptx')
  assert.equal(manySlides.truncated, true)
  assert.equal(manySlides.slideCount, 305)
  assert.equal(manySlides.slides.length, 300)
  const denseSlide = previewOffice(deck(2, undefined, '', true), 'dense.pptx')
  assert.equal(denseSlide.truncated, true)
  assert.equal(denseSlide.slides[0].boxes.length, 128)
  assert.equal(denseSlide.slides[1].boxes[0].text, '组合文字\n下一行')
  const tooManyBlocks = previewOffice(docx(word('<w:p/>'.repeat(6010))), 'long.docx')
  assert.equal(tooManyBlocks.blocks.length, 6000)
  assert.equal(tooManyBlocks.truncated, true)

  for (const [bytes, title] of [
    [Buffer.from('not a zip'), 'bad.docx'],
    [docx('<w:document'), 'bad.docx'],
    [docx('<!DOCTYPE doc>' + word('')), 'no-dtd.docx'],
    [docx(word('<p xmlns="lookalike"/>').replace(W, A)), 'wrong-namespace.docx'],
    [docBytes, 'mismatched.pptx'],
    [deck(2, 'missing.xml'), 'missing.pptx'],
    [deck(2, 'https://invalid.example/slide.xml', 'TargetMode="External"'), 'external.pptx'],
    [deck(2, '%2E%2E/%2E%2E/out.xml'), 'outside.pptx'],
  ]) assert.throws(() => previewOffice(bytes, title), /^Error: OFFICE_PREVIEW_INVALID:/, title)
  assert.throws(() => previewOffice(Buffer.alloc(8 * 1024 * 1024 + 1), 'large.docx'), /OFFICE_PREVIEW_LIMIT/)
  assert.throws(() => previewOffice(docx(word(para('A'.repeat(6 * 1024 * 1024)))), 'large-part.docx'), /OFFICE_PREVIEW_LIMIT/)
  console.log('Office preview: DOCX structure, PPTX relationship order and layout, limits and invalid inputs passed')
  imageSmoke()
  return { doc, ppt }
}

async function browserSmoke({ doc, ppt }) {
  const { app, BrowserWindow } = require('electron')
  assert.equal(process.versions.electron, '22.3.27')
  assert.equal(process.versions.node, '16.17.1')
  if (process.env.OFFICE_PREVIEW_BROWSER_PROFILE) app.setPath('userData', process.env.OFFICE_PREVIEW_BROWSER_PROFILE)
  else throw new Error('Set OFFICE_PREVIEW_BROWSER_PROFILE to a dedicated temporary directory')
  await app.whenReady()
  const win = new BrowserWindow({ show: false, width: 660, height: 720, webPreferences: { sandbox: true, contextIsolation: true } })
  const renderer = path.join(__dirname, '../src/renderer')
  const read = name => fs.readFileSync(path.join(renderer, name), 'utf8')
  try {
    assert.match(read('index.html'), /<link rel="stylesheet" href="office-preview.css">/)
    await win.loadURL('data:text/html,<!doctype html><meta charset=utf-8><main class=panel-preview></main>')
    await win.webContents.insertCSS(read('typography.css') + '\n' + read('style.css') + '\n' + read('office-preview.css'))
    await win.webContents.executeJavaScript(read('file-preview.js'))
    const result = await win.webContents.executeJavaScript(`(${({ doc, ppt, literal }) => {
      const check = (ok, message) => { if (!ok) throw new Error(message) }
      const host = document.querySelector('main')
      window.filePreview.render(host, doc)
      check(host.querySelector('h2').textContent === '阶段标题', 'heading')
      check(host.querySelectorAll('[role="separator"]').length === 2, 'page breaks')
      check(host.querySelector('th').colSpan === 2 && host.querySelector('td').textContent === '甲', 'table')
      check(host.textContent.includes(literal) && !host.querySelector('#not-markup'), 'DOCX text must be inert')
      const dark = getComputedStyle(host.querySelector('article')).backgroundColor
      document.documentElement.dataset.theme = 'light'
      check(getComputedStyle(host.querySelector('article')).backgroundColor !== dark, 'theme token must respond')
      host.replaceChildren()
      window.filePreview.render(host, ppt)
      const [prev, next] = host.querySelectorAll('button')
      const stage = host.querySelector('.office-slide-stage')
      const box = stage.querySelector('h3')
      check(prev.disabled && !next.disabled && box.textContent.startsWith(literal), 'first slide and controls')
      check(!host.querySelector('#not-markup, img, a, iframe'), 'PPTX text must be inert')
      const slide = stage.getBoundingClientRect()
      const text = box.getBoundingClientRect()
      check(Math.abs(slide.width / slide.height - 2) < 0.04 && Math.abs((text.left - slide.left) / slide.width - 0.1) < 0.02, 'positioned text and slide aspect ratio')
      check(parseFloat(getComputedStyle(box).fontSize) > 0, 'scaled font')
      next.focus(); next.click()
      check(next.disabled && !prev.disabled && document.activeElement === prev && host.textContent.includes('组合文字'), 'advance slide and retain keyboard focus')
      prev.click()
      check(prev.disabled && host.textContent.includes(literal), 'return to first slide')
      host.replaceChildren()
      window.filePreview.render(host, { kind: 'office', text: '原预览' })
      check(host.querySelector('pre code').textContent === '原预览', 'legacy Office preview')
      return true
    }})(${JSON.stringify({ doc, ppt, literal })})`)
    assert.equal(result, true)
    console.log('Office preview: Electron Chromium DOM, layout, light/dark tokens, navigation, inert text and legacy Office passed')
  } finally { win.destroy(); app.quit() }
}

if (require.main === module) {
  parseSmoke().then(values => process.argv.includes('--browser') ? browserSmoke(values) : undefined)
    .catch(error => {
      console.error(error)
      if (process.versions.electron) require('electron').app.exit(1)
      else process.exitCode = 1
    })
}

module.exports = { embeddedFixtures }
