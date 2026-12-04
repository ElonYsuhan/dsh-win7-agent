'use strict'

const { escape } = require('./xml')

const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const packageNs = 'http://schemas.openxmlformats.org/package/2006/'
const type = 'application/vnd.openxmlformats-officedocument.presentationml.'
const ns = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="' + office + '"'
const slideWidth = 12192000
const slideHeight = 6858000
const fonts = '<a:latin typeface="Arial"/><a:ea typeface="Microsoft YaHei"/>'
const palette = {
  dk1: '142534', lt1: 'FFFFFF', dk2: '294657', lt2: 'F1F6F7',
  accent1: '12685D', accent2: '337982', accent3: 'CC8C48', accent4: '4A626F',
  accent5: 'BD6556', accent6: '66845F', hlink: '15619B', folHlink: '764980'
}
const solid = (hex) => `<a:solidFill><a:srgbClr val="${hex}"/></a:solidFill>`
const xml = (body) => '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + body
const rels = (items) => xml(`<Relationships xmlns="${packageNs}relationships">${items.map(([kind, target], n) => `<Relationship Id="rId${n + 1}" Type="${office}/${kind}" Target="${target}"/>`).join('')}</Relationships>`)
const grp = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
const shapeTree = (shapes = '') => `<p:cSld><p:spTree>${grp}${shapes}</p:spTree></p:cSld>`
const mapping = '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>'
const masterMap = '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>'

function shape(id, name, x, y, w, h, body = '', fill) {
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr${body ? ' txBox="1"' : ''}/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fill ? solid(fill) : '<a:noFill/>'}<a:ln><a:noFill/></a:ln></p:spPr>${body}</p:sp>`
}

function textBody(value, size, color, { bold = false, bullet = false } = {}) {
  const prop = bullet ? '<a:pPr marL="405000" indent="-322000"><a:buChar char="•"/></a:pPr>' : ''
  return '<p:txBody><a:bodyPr lIns="0" rIns="0" tIns="0" bIns="0" wrap="none"><a:noAutofit/></a:bodyPr><a:lstStyle/>' +
    `<a:p>${prop}<a:r><a:rPr lang="zh-CN" sz="${size}" b="${bold ? 1 : 0}">${solid(color)}${fonts}</a:rPr><a:t>${escape(value)}</a:t></a:r></a:p></p:txBody>`
}

function createSlide({ layout, title, lines }, index, total) {
  const cover = layout === 'cover'
  const mainWidth = 10550000
  const left = 805000
  const shapes = [
    shape(2, 'Accent', left, cover ? 1800000 : 650000, 800000, 72000, '', palette.accent1),
    shape(3, 'Title', left, cover ? 2470000 : 900000, mainWidth, 850000, textBody(title, 3200, palette.dk1, { bold: true })),
    ...lines.map((line, n) => shape(n + 4, 'Line ' + (n + 1), left, (cover ? 3650000 : 2030000) + n * 725000, mainWidth, 640000, textBody(line, 2400, palette.dk2, { bullet: !cover }))),
    shape(30, 'Page', left, 6110000, mainWidth, 460000, textBody(`${String(index + 1).padStart(2, '0')} / ${String(total).padStart(2, '0')}`, 1500, palette.accent1, { bold: true }))
  ]
  return xml(`<p:sld ${ns}>${shapeTree(shapes.join(''))}${mapping}</p:sld>`)
}

function theme() {
  const colors = Object.entries(palette).map(([k, v]) => `<a:${k}><a:srgbClr val="${v}"/></a:${k}>`).join('')
  const variant = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'
  const fontCollection = (name) => `<a:${name}>${fonts}<a:cs typeface=""/></a:${name}>`
  return xml('<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office Pilot"><a:themeElements>' +
    `<a:clrScheme name="Office Pilot">${colors}</a:clrScheme><a:fontScheme name="Office Pilot">${fontCollection('majorFont')}${fontCollection('minorFont')}</a:fontScheme>` +
    `<a:fmtScheme name="Office Pilot"><a:fillStyleLst>${variant.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${[6350, 12700, 19050].map(w => `<a:ln w="${w}">${variant}</a:ln>`).join('')}</a:lnStyleLst>` +
    `<a:effectStyleLst>${'<a:effectStyle><a:effectLst/></a:effectStyle>'.repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${variant.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`)
}

function createPresentation(slides) {
  const slidePaths = slides.map((_, i) => `slides/slide${i + 1}.xml`)
  const masterPath = 'slideMasters/slideMaster1.xml'
  const layoutPath = 'slideLayouts/slideLayout1.xml'
  const themePath = 'theme/theme1.xml'
  const contentTypes = [
    ['presentation.xml', type + 'presentation.main+xml'], [masterPath, type + 'slideMaster+xml'],
    [layoutPath, type + 'slideLayout+xml'], [themePath, 'application/vnd.openxmlformats-officedocument.theme+xml'],
    ...slidePaths.map(part => [part, type + 'slide+xml'])
  ].map(([part, t]) => `<Override PartName="/ppt/${part}" ContentType="${t}"/>`).join('')
  const ids = slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join('')
  const files = new Map([
    ['[Content_Types].xml', xml(`<Types xmlns="${packageNs}content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${contentTypes}</Types>`)],
    ['_rels/.rels', rels([['officeDocument', 'ppt/presentation.xml']])],
    ['ppt/presentation.xml', xml(`<p:presentation ${ns}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${ids}</p:sldIdLst><p:sldSz cx="${slideWidth}" cy="${slideHeight}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`)],
    ['ppt/_rels/presentation.xml.rels', rels([['slideMaster', masterPath], ...slidePaths.map(part => ['slide', part])])],
    ['ppt/' + masterPath, xml(`<p:sldMaster ${ns}>${shapeTree()}${masterMap}<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`)],
    ['ppt/slideMasters/_rels/slideMaster1.xml.rels', rels([['slideLayout', '../' + layoutPath], ['theme', '../' + themePath]])],
    ['ppt/' + layoutPath, xml(`<p:sldLayout ${ns} type="blank" preserve="1">${shapeTree()}${mapping}</p:sldLayout>`)],
    ['ppt/slideLayouts/_rels/slideLayout1.xml.rels', rels([['slideMaster', '../' + masterPath]])],
    ['ppt/' + themePath, theme()]
  ])
  for (const [i, entry] of slidePaths.entries()) {
    files.set('ppt/' + entry, createSlide(slides[i], i, slides.length))
    files.set(`ppt/slides/_rels/slide${i + 1}.xml.rels`, rels([['slideLayout', '../' + layoutPath]]))
  }
  return files
}

module.exports = { createPresentation }
