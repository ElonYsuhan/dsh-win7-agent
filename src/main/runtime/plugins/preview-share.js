'use strict'

const crypto = require('crypto')
const fs = require('fs')
const http = require('http')
const net = require('net')
const path = require('path')
const { lanInterfaces } = require('../../agent-service')

const TTL = 24 * 60 * 60 * 1000
const MAX_SOURCE = 256 * 1024
const MAX_SHARES = 16
const CSP = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; font-src data:; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
const RENDERER = path.join(__dirname, '../../../renderer/visual-document.js')
const BOOT = `
;(() => {
  const data = JSON.parse(document.getElementById('snapshot').textContent)
  const frame = document.querySelector('iframe')
  try {
    const preview = window.agentVisualDocument.buildArtifactPreview(data.source, data.kind, matchMedia('(prefers-reduced-motion: reduce)').matches)
    if (preview.ratio) frame.style.setProperty('--ratio', String(preview.ratio))
    frame.srcdoc = preview.html
  } catch (_) {
    frame.remove()
    document.body.textContent = '此内容无法预览。'
  }
})()
`

function snapshotPage(token, snapshot) {
  const json = JSON.stringify({ kind: snapshot.kind, source: snapshot.source }).replace(/</g, '\\u003c')
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>局域网预览</title>'
    + '<style>html,body{margin:0;background:#fff}iframe{display:block;width:100%;height:100vh;border:0}iframe[data-svg]{width:min(100%,calc(100vh * var(--ratio,2)));margin:auto;aspect-ratio:var(--ratio,2);height:auto}</style>'
    + '</head><body><iframe title="分享的静态预览" sandbox referrerpolicy="no-referrer"' + (snapshot.kind === 'svg' ? ' data-svg' : '') + '></iframe>'
    + '<script id="snapshot" type="application/json">' + json + '</script><script src="/preview/' + token + '/viewer.js" defer></script></body></html>'
}

function ipv4Number(address) {
  return address.split('.').reduce((value, part) => (value << 8) | Number(part), 0)
}

function sameNetwork(peer, lan) {
  if (!net.isIPv4(peer)) return false
  const mask = ipv4Number(lan.netmask)
  return (ipv4Number(peer) & mask) === (ipv4Number(lan.address) & mask)
}

function createPreviewShare({ interfaces = lanInterfaces, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, enabled = () => true } = {}) {
  const snapshots = new Map()
  let listener = null, timer = null, closed = false, work = Promise.resolve()
  function queue(action) {
    const next = work.then(action)
    work = next.catch(() => {})
    return next
  }
  async function stop() {
    const running = listener
    listener = null
    if (!running) return
    await new Promise(resolve => {
      running.server.close(resolve)
      for (const socket of running.sockets) socket.destroy()
    })
  }
  async function expire() {
    if (timer !== null) clearTimer(timer)
    timer = null
    const at = now()
    for (const [token, item] of snapshots) if (!enabled() || closed || item.expiresAt <= at) snapshots.delete(token)
    if (!snapshots.size) await stop()
  }
  function arm() {
    if (timer !== null) clearTimer(timer)
    const earliest = Math.min(...Array.from(snapshots.values(), item => item.expiresAt))
    timer = setTimer(() => {
      timer = null
      void queue(async () => { await expire(); if (snapshots.size) arm() })
    }, Math.max(1, earliest - now()))
  }
  async function start(lan) {
    const viewer = fs.readFileSync(RENDERER, 'utf8') + BOOT
    const sockets = new Set()
    const server = http.createServer({ maxHeaderSize: 8192 }, (req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Content-Security-Policy', CSP)
      res.setHeader('Referrer-Policy', 'no-referrer')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('X-Frame-Options', 'DENY')
      res.setHeader('Connection', 'close')
      if (!listener || listener.server !== server || !sameNetwork(req.socket.remoteAddress, lan) || req.headers.host !== listener.host) { res.writeHead(404).end(); return }
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, HEAD' }).end(); return }
      const match = /^\/preview\/([a-f0-9]{48})(\/viewer\.js)?$/.exec(req.url)
      const item = match && snapshots.get(match[1])
      if (!item || closed || !enabled() || item.expiresAt <= now()) { res.writeHead(404).end(); return }
      const js = Boolean(match[2])
      res.setHeader('Content-Type', (js ? 'text/javascript' : 'text/html') + '; charset=utf-8')
      res.end(req.method === 'HEAD' ? undefined : js ? viewer : snapshotPage(match[1], item))
    })
    server.maxConnections = 32
    server.headersTimeout = 5000
    server.requestTimeout = 5000
    server.setTimeout(5000, socket => socket.destroy())
    server.on('connection', socket => {
      if (!sameNetwork(socket.remoteAddress, lan)) { socket.destroy(); return }
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, lan.address, () => { server.removeListener('error', reject); resolve() })
    })
    const host = lan.address + ':' + server.address().port
    listener = { server, sockets, host, address: lan.address }
  }
  function request(input) {
    return queue(async () => {
      await expire()
      try {
        if (closed || !enabled()) throw new Error('预览分享已停用')
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('无效的分享请求')
        const candidates = interfaces().filter(item => net.isIPv4(item.address) && net.isIPv4(item.netmask) && ipv4Number(item.netmask) !== 0)
        if (input.action === 'addresses' && Object.keys(input).length === 1) return { addresses: candidates.filter(item => !listener || item.address === listener.address).map(item => item.address) }
        if (input.action !== 'create' || Object.keys(input).length !== 4 || !['html', 'svg'].includes(input.kind) || typeof input.source !== 'string' || !input.source.trim() || Buffer.byteLength(input.source, 'utf8') > MAX_SOURCE) throw new Error('无效的预览内容或超过 256 KiB')
        if (snapshots.size >= MAX_SHARES) throw new Error('同时最多分享 16 个预览')
        const lan = candidates.find(item => item.address === input.address)
        if (!lan || listener && listener.address !== lan.address) throw new Error('当前局域网地址不可用于分享')
        if (!listener) await start(lan)
        if (closed || !enabled()) { await stop(); throw new Error('预览分享已停用') }
        const token = crypto.randomBytes(24).toString('hex')
        const expiresAt = now() + TTL
        snapshots.set(token, { kind: input.kind, source: input.source, expiresAt })
        return { url: 'http://' + listener.host + '/preview/' + token, expiresAt }
      } finally { if (snapshots.size) arm() }
    })
  }
  return {
    request,
    close() {
      closed = true
      return queue(expire)
    }
  }
}

module.exports = {
  name: 'core/preview-share',
  inject: ['agentConfig', 'licensing'],
  apply(ctx) {
    const enabled = () => !ctx.agentConfig.settings?.data?.disabledPlugins?.includes('core/preview-share')
    const share = createPreviewShare({ enabled })
    ctx.provide('previewShare', {
      request(input) {
        ctx.licensing.assert('all')
        return share.request(input)
      }
    })
    ctx.effect(() => () => share.close())
  },
  createPreviewShare
}
