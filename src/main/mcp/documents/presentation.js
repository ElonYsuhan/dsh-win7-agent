'use strict'

const { PPTX_LIMITS } = require('../../contracts/document-tools')
const { parts, xml } = require('./ooxml')
const { escape } = require('./xml')

const P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PR = 'http://schemas.openxmlformats.org/package/2006/relationships'
const NS = `xmlns:p="${P}" xmlns:a="${A}" xmlns:r="${R}"`
const MASTER_ID = 2147483648
const W = 12192000, H = 6858000 // 13⅓ × 7½ inches (16:9), in EMUs.

function relationships(entries) {
  return xml(`<Relationships xmlns="${PR}">${entries.map(([id, type, target]) =>
    `<Relationship Id="rId${id}" Type="${R}/${type}" Target="${target}"/>`).join('')}</Relationships>`)
}

const colorMap = '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>'
const useMasterColors = '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>'
const zero = '<a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/>'

function slideContent(name, shapes = '') {
  return `<p:cSld name="${name}"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
    `<p:grpSpPr><a:xfrm>${zero}</a:xfrm></p:grpSpPr>${shapes}</p:spTree></p:cSld>`
}

function theme() {
  const palette = { dk1: '202632', lt1: 'FFFFFF', dk2: '283651', lt2: 'F2F5F8', accent1: '204A87', accent2: '277F78', accent3: '93622C', accent4: '645590', accent5: '376E94', accent6: '905470', hlink: '18569B', folHlink: '644787' }
  const colors = Object.entries(palette).map(([key, value]) => `<a:${key}><a:srgbClr val="${value}"/></a:${key}>`).join('')
  const fonts = '<a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface="Arial"/>'
  const fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'
  const lines = [9525, 25400, 38100].map(width => `<a:ln w="${width}">${fill}</a:ln>`).join('')
  // The DrawingML format matrix requires three entries of each kind.
  return xml(`<a:theme xmlns:a="${A}" name="Agent"><a:themeElements><a:clrScheme name="Agent">${colors}</a:clrScheme>` +
    `<a:fontScheme name="Agent"><a:majorFont>${fonts}</a:majorFont><a:minorFont>${fonts}</a:minorFont></a:fontScheme>` +
    `<a:fmtScheme name="Agent"><a:fillStyleLst>${fill.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${lines}</a:lnStyleLst>` +
    `<a:effectStyleLst>${'<a:effectStyle><a:effectLst/></a:effectStyle>'.repeat(3)}</a:effectStyleLst>` +
    `<a:bgFillStyleLst>${fill.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`)
}

function editableText(title, paragraphs) {
  const id = title ? 2 : 3, name = title ? 'Title' : 'Body'
  const x = 548640, y = title ? 457200 : 2095500, w = W - 2 * x, h = title ? 1524000 : H - y - 457200
  const size = title ? 3200 : 1800, color = title ? 'accent1' : 'tx1'
  const style = `<a:defRPr sz="${size}" b="${title ? 1 : 0}"><a:solidFill><a:schemeClr val="${color}"/></a:solidFill></a:defRPr>`
  const runs = paragraphs.map(text => `<a:p><a:pPr>${style}</a:pPr><a:r><a:t>${escape(text)}</a:t></a:r></a:p>`).join('')
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>` +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr>' +
    '<p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0"><a:normAutofit/></a:bodyPr>' +
    `<a:lstStyle/>${runs}</p:txBody></p:sp>`
}

function checkText(value, max) {
  if (typeof value !== 'string' || value.length > 2 * max || [...value].length > max || !value.trim() || /[\r\n\t\uD800-\uDFFF]/u.test(value)) {
    throw new Error(`INVALID_PPTX_TEXT: expected a non-blank single line of at most ${max} characters, without tabs`)
  }
}

function createPresentation({ slides }) {
  // The shared schema validator checks structure, not length constraints.
  if (!Array.isArray(slides) || !slides.length || slides.length > PPTX_LIMITS.slides) {
    throw new Error(`PPTX_SLIDE_LIMIT: expected 1–${PPTX_LIMITS.slides} slides`)
  }
  const main = 'ppt/presentation.xml'
  const extraParts = [
    ['ppt/slideMasters/slideMaster1.xml', 'presentationml.slideMaster'],
    ['ppt/slideLayouts/slideLayout1.xml', 'presentationml.slideLayout'],
    ['ppt/theme/theme1.xml', 'theme']
  ]
  const slideEntries = [], slideIds = [], slideParts = new Map()
  for (const [index, { title, text = [] }] of slides.entries()) {
    checkText(title, PPTX_LIMITS.title)
    if (!Array.isArray(text) || text.length > PPTX_LIMITS.paragraphs) {
      throw new Error(`PPTX_PARAGRAPH_LIMIT: maximum ${PPTX_LIMITS.paragraphs} body paragraphs per slide`)
    }
    for (const paragraph of text) checkText(paragraph, PPTX_LIMITS.paragraph)
    const n = index + 1, id = n + 1, name = `slide${n}.xml`
    const shapes = editableText(true, [title]) + (text.length ? editableText(false, text) : '')
    slideIds.push(`<p:sldId id="${256 + index}" r:id="rId${id}"/>`)
    slideEntries.push([id, 'slide', `slides/${name}`])
    extraParts.push([`ppt/slides/${name}`, 'presentationml.slide'])
    slideParts.set(`ppt/slides/${name}`, xml(`<p:sld ${NS}>${slideContent(`Slide ${n}`, shapes)}${useMasterColors}</p:sld>`))
    slideParts.set(`ppt/slides/_rels/${name}.rels`, relationships([[1, 'slideLayout', '../slideLayouts/slideLayout1.xml']]))
  }
  const overrides = extraParts.map(([part, type]) => `<Override PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`).join('')
  const files = parts('presentationml.presentation', main, overrides)
  files.set(main, xml(`<p:presentation ${NS}><p:sldMasterIdLst><p:sldMasterId id="${MASTER_ID}" r:id="rId1"/></p:sldMasterIdLst>` +
    `<p:sldIdLst>${slideIds.join('')}</p:sldIdLst><p:sldSz cx="${W}" cy="${H}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`))
  files.set('ppt/_rels/presentation.xml.rels', relationships([[1, 'slideMaster', 'slideMasters/slideMaster1.xml'], ...slideEntries]))
  files.set('ppt/slideMasters/slideMaster1.xml', xml(`<p:sldMaster ${NS}>${slideContent('Master')}${colorMap}` +
    `<p:sldLayoutIdLst><p:sldLayoutId id="${MASTER_ID + 1}" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`))
  files.set('ppt/slideMasters/_rels/slideMaster1.xml.rels', relationships([[1, 'slideLayout', '../slideLayouts/slideLayout1.xml'], [2, 'theme', '../theme/theme1.xml']]))
  files.set('ppt/slideLayouts/slideLayout1.xml', xml(`<p:sldLayout ${NS} type="blank" preserve="1">${slideContent('Blank')}${useMasterColors}</p:sldLayout>`))
  files.set('ppt/slideLayouts/_rels/slideLayout1.xml.rels', relationships([[1, 'slideMaster', '../slideMasters/slideMaster1.xml']]))
  files.set('ppt/theme/theme1.xml', theme())
  for (const [name, body] of slideParts) files.set(name, body)
  return files
}

module.exports = { createPresentation }
