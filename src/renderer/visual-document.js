;(function () {
  'use strict'

  const HTML = 'http://www.w3.org/1999/xhtml'
  const SVG = 'http://www.w3.org/2000/svg'
  const htmlTags = new Set('address article aside b bdi bdo blockquote br caption cite code col colgroup dd del details div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hgroup hr i img ins kbd main mark nav ol p pre q rp rt ruby s samp section small span strong sub summary sup table tbody td tfoot th thead time tr u ul var wbr'.split(' '))
  htmlTags.add('li')
  const svgTags = new Set('svg g defs symbol use rect circle ellipse line path polygon polyline text tspan textpath image marker title desc lineargradient radialgradient stop clippath mask pattern'.split(' '))
  const attributes = new Set('id class style title role lang dir alt width height start reversed value open datetime colspan rowspan scope span viewbox preserveaspectratio version d points x y x1 x2 y1 y2 dx dy cx cy r rx ry text-anchor dominant-baseline textlength lengthadjust font-family font-size font-style font-weight transform fill fill-opacity fill-rule stroke stroke-width stroke-opacity stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin opacity clip-path clip-rule mask marker-start marker-mid marker-end markerunits markerwidth markerheight orient refx refy offset stop-color stop-opacity gradientunits gradienttransform spreadmethod fx fy fr patternunits patterncontentunits patterntransform clippathunits maskunits maskcontentunits startoffset'.split(' '))
  const imageSource = /^data:image\/(?:png|jpe?g|webp|gif|bmp|x-icon|svg\+xml)[;,]/i
  const csp = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
  const baseStyle = 'html,body{margin:0;padding:0;background:#fff;color:#1f2328;font:14px/1.4 system-ui,sans-serif;}*,*::before,*::after{box-sizing:border-box}img,svg{display:block;max-width:100%;}'

  const motionTags = new Set(['animate', 'animatetransform', 'animatemotion', 'mpath'])
  const lengths = new Set('x y x1 x2 y1 y2 dx dy cx cy r rx ry width height opacity fill-opacity stroke-opacity stroke-width stroke-dashoffset offset stop-opacity'.split(' '))
  const numbers = /^[\d+\-.eE,\s]+$/
  const pathData = /^[MmZzLlHhVvCcSsQqTtAa\d+\-.eE,\s]+$/
  const time = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:ms|s|min|h)?$/
  const baseMotionValues = new Set(['from', 'to', 'by', 'values'])

  function motionAttribute(element, name, value) {
    const tag = element.localName.toLowerCase()
    if (tag === 'mpath') return element.parentElement?.localName === 'animateMotion' && /^(?:href|xlink:href)$/.test(name) && /^#[\w.-]+$/.test(value)
    if (['begin','end','dur','repeatdur'].includes(name)) return value === 'indefinite' || time.test(value)
    if (name === 'repeatcount') return value === 'indefinite' || /^\d+(?:\.\d+)?$/.test(value)
    if (['keytimes','keysplines','keypoints'].includes(name)) return value.split(';').every(part => numbers.test(part))
    if (name === 'fill') return value === 'freeze' || value === 'remove'
    if (name === 'calcmode') return /^(discrete|linear|paced|spline)$/.test(value)
    if (name === 'additive') return value === 'sum' || value === 'replace'
    if (name === 'accumulate') return value === 'sum' || value === 'none'
    if (tag === 'animatetransform' && name === 'type') return /^(translate|scale|rotate|skewX|skewY)$/.test(value)
    if (tag === 'animatemotion' && name === 'path') return pathData.test(value)
    if (tag === 'animatemotion' && name === 'rotate') return /^(auto|auto-reverse)$/.test(value) || numbers.test(value)
    if (name === 'attributename') return tag !== 'animatemotion'
    if (!baseMotionValues.has(name)) return false
    const attribute = element.getAttribute('attributeName')
    return value.split(';').every(part => {
      const item = part.trim()
      if (tag !== 'animate') return numbers.test(item)
      if (attribute === 'd') return pathData.test(item)
      if (lengths.has(attribute)) return numbers.test(item.replace(/(?:%|px|em|rem|pt)\b|%$/g, ''))
      return /^(?:#[a-f\d]{3,8}|[a-z]+|(?:rgba?|hsla?)\([\d.,%+\-\s]+\))$/i.test(item)
    })
  }

  function sanitizeVisual(html, motion) {
    // Template content is inert during parsing, before the preview CSP applies.
    const template = document.createElement('template')
    template.innerHTML = html
    const content = template.content
    const styles = []
    for (const element of content.querySelectorAll('*')) {
      if (!content.contains(element)) continue
      const tag = element.localName.toLowerCase(), namespace = element.namespaceURI
      if (tag === 'style' && (namespace === HTML || namespace === SVG)) {
        if (!element.hasAttribute('media')) styles.push(element.textContent)
        else if (/^[a-z\d\s(),:./%-]+$/i.test(element.getAttribute('media'))) {
          styles.push('@media ' + element.getAttribute('media') + '{' + element.textContent + '}')
        }
        element.remove()
        continue
      }
      const svg = namespace === SVG
      const animated = svg && motionTags.has(tag)
      if (animated) {
        const attribute = element.getAttribute('attributeName')
        if (!motion || tag === 'animate' && !(lengths.has(attribute) || ['d', 'fill', 'stroke', 'stop-color'].includes(attribute)) || tag === 'animatetransform' && attribute !== 'transform') {
          element.remove()
          continue
        }
        for (const attr of Array.from(element.attributes)) {
          if (!motionAttribute(element, attr.name.toLowerCase(), attr.value.trim())) element.removeAttributeNode(attr)
        }
        continue
      }
      if (!(svg ? svgTags.has(tag) : namespace === HTML && htmlTags.has(tag))) {
        element.remove()
        continue
      }
      for (const attribute of Array.from(element.attributes)) {
        const name = attribute.name.toLowerCase()
        const value = attribute.value.trim()
        const image = (namespace === HTML && tag === 'img' && name === 'src') ||
          (svg && tag === 'image' && (name === 'href' || name === 'xlink:href'))
        const svgReference = svg && (name === 'href' || name === 'xlink:href') && /^#[^\s#]+$/.test(value)
        if (attributes.has(name) || /^(aria|data)-[\w-]+$/.test(name) || svgReference || (image && imageSource.test(value))) continue
        element.removeAttributeNode(attribute)
      }
    }
    return { template, styles }
  }

  function visualDocument({ template, styles }, extraStyle = '') {
    const css = styles.join('\n').replace(/<\/style/gi, '<\\/style')
    return '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + csp + '"><style>'
      + baseStyle + '</style><style>' + css + '</style><style>' + extraStyle + '</style></head><body>' + template.innerHTML + '</body></html>'
  }

  const reduceMotionStyle = '*,*::before,*::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}'

  function buildVisualDocument(html) {
    return visualDocument(sanitizeVisual(html, false))
  }

  function buildArtifactPreview(source, kind, reducedMotion) {
    const reduced = reducedMotion ? reduceMotionStyle : ''
    if (kind === 'html') return { html: visualDocument(sanitizeVisual(source, !reducedMotion), reduced), ratio: 0 }
    const parsed = new DOMParser().parseFromString(source, 'image/svg+xml')
    if (parsed.querySelector('parsererror') || parsed.documentElement.localName !== 'svg') throw new Error('SVG 格式无效')
    const view = sanitizeVisual(new XMLSerializer().serializeToString(parsed.documentElement), !reducedMotion)
    const svg = view.template.content.firstElementChild
    if (svg?.namespaceURI !== SVG || svg.localName !== 'svg') throw new Error('SVG 格式无效')
    const box = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number)
    if (box.length !== 4 || !box.every(Number.isFinite) || box[2] <= 0 || box[3] <= 0) {
      const dimension = (key, fallback) => {
        const value = svg.getAttribute(key) || ''
        return /^(?:\d+(?:\.\d+)?|\.\d+)(?:px)?$/.test(value) && parseFloat(value) > 0 ? parseFloat(value) : fallback
      }
      box.splice(0, box.length, 0, 0, dimension('width', 300), dimension('height', 150))
    }
    svg.setAttribute('viewBox', box.join(' '))
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet')
    for (const key of ['width', 'height']) svg.style.setProperty(key, '100%', 'important')
    svg.style.setProperty('max-width', '100%', 'important')
    const ratio = Math.max(0.001, Math.min(1000, box[2] / box[3]))
    const sizing = 'html,body{width:100%!important;height:100%!important;margin:0!important;padding:0!important;overflow:hidden!important}'
    return { html: visualDocument(view, sizing + reduced), ratio }
  }

  const api = { buildVisualDocument, buildArtifactPreview }
  if (typeof module === 'object' && module.exports) module.exports = api
  else window.agentVisualDocument = api
})()
