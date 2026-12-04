'use strict'

const assert = require('assert').strict
const fs = require('fs')
const http = require('http')
const net = require('net')
const os = require('os')
const path = require('path')
const { createPreviewShare } = require('../src/main/runtime/plugins/preview-share')
const { PluginHost } = require('../src/main/plugins/plugin-host')

const day = 24 * 60 * 60 * 1000
const address = '127.0.0.1'
const request = (url, options) => new Promise((resolve, reject) => {
  const req = http.request(url, options, res => {
    let body = ''
    res.setEncoding('utf8')
    res.on('data', chunk => { body += chunk })
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
    res.on('error', reject)
  })
  req.on('error', reject)
  req.end()
})

async function main() {
  let now = 1000, pending, enabled = true, enumerations = 0
  const share = createPreviewShare({
    interfaces: () => { enumerations++; return [{ address, netmask: '255.255.255.255' }] },
    now: () => now,
    setTimer(fn, delay) { pending = { fn, delay }; return pending },
    clearTimer(handle) { if (pending === handle) pending = null },
    enabled: () => enabled
  })
  const fire = () => { const firing = pending; pending = null; firing.fn() }
  const input = { action: 'create', address, kind: 'html', source: '<h2>仅限快照</h2><style>h2{color:red}</style>' }
  try {
    assert.equal(enumerations, 0)
    assert.deepEqual(await share.request({ action: 'addresses' }), { addresses: [address] })
    assert.equal(pending, undefined)
    await assert.rejects(share.request({ ...input, address: '0.0.0.0' }), /地址/)
    await assert.rejects(share.request({ ...input, source: 'x'.repeat(256 * 1024 + 1) }), /256 KiB/)
    const first = await share.request(input)
    assert.equal(first.expiresAt, now + day)
    assert.equal(pending.delay, day)
    now += 500
    const second = await share.request({ ...input, kind: 'svg', source: '<svg><circle r="2"/></svg>' })
    assert.equal(new URL(first.url).origin, new URL(second.url).origin)
    assert.notEqual(first.url, second.url)
    assert.equal(second.expiresAt - first.expiresAt, 500)
    const page = await request(first.url)
    assert.equal(page.status, 200)
    assert.match(page.body, /<iframe[^>]+ sandbox/)
    assert.match(page.body, /\\u003ch2>仅限快照/)
    assert(!page.body.includes('<h2>'))
    assert.match(page.headers['content-security-policy'], /default-src 'none'.*frame-ancestors 'none'/)
    assert.equal(page.headers['cache-control'], 'no-store')
    assert.equal(page.headers['referrer-policy'], 'no-referrer')
    assert.match((await request(first.url + '/viewer.js')).body, /buildArtifactPreview/)
    assert.equal((await request(second.url, { method: 'HEAD' })).body, '')
    assert.equal((await request(second.url, { method: 'POST' })).status, 405)
    assert.equal((await request(second.url, { headers: { Host: 'elsewhere.local' } })).status, 404)
    assert.equal((await request(new URL('/api/health', first.url))).status, 404)
    assert.equal((await request(new URL('/preview/' + 'f'.repeat(48), first.url))).status, 404)
    assert.equal((await request(new URL('/server/index.js', first.url))).status, 404)
    assert(!((await request(second.url)).body.includes('仅限快照')))
    now = first.expiresAt
    assert.equal((await request(first.url)).status, 404)
    assert.equal((await request(first.url + '/viewer.js')).status, 404)
    assert.equal((await request(second.url)).status, 200)
    fire()
    await share.request({ action: 'addresses' })
    assert.equal(pending.delay, 500)
    const socket = net.connect(Number(new URL(second.url).port), address)
    const socketClosed = new Promise((resolve, reject) => { socket.once('close', resolve); socket.once('error', reject) })
    await new Promise(resolve => socket.once('connect', resolve))
    now = second.expiresAt
    fire()
    await share.request({ action: 'addresses' })
    await socketClosed
    assert.equal(pending, null)
    await assert.rejects(request(second.url), { code: 'ECONNREFUSED' })
    const again = await share.request(input)
    enabled = false
    assert.equal((await request(again.url)).status, 404)
    await assert.rejects(share.request(input), /已停用/)
    await assert.rejects(request(again.url), { code: 'ECONNREFUSED' })
    enabled = true
    const latest = await share.request(input)
    const queued = assert.rejects(share.request(input), /已停用/)
    await share.close()
    await queued
    await assert.rejects(request(latest.url), { code: 'ECONNREFUSED' })
  } finally { await share.close() }

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-preview-share-'))
  const settings = { file: path.join(temp, 'settings.json'), data: { workspacePath: temp }, all() { return this.data } }
  const host = new PluginHost({ workspaceRoot: temp, settings })
  try {
    await host.ready()
    const plugin = host.requireService('previewShare')
    assert(Array.isArray((await plugin.request({ action: 'addresses' })).addresses))
    assert(!host.getToolDefinitions({}).some(tool => /preview.?share/i.test(tool.function.name)))
    assert.equal(await host.unload('core/preview-share'), true)
    assert.throws(() => plugin.request({ action: 'addresses' }), /inactive context/)
  } finally {
    await host.dispose()
    fs.rmSync(temp, { recursive: true, force: true })
  }
  console.log('Preview share: scoped HTTP, opaque snapshots, expiration and socket cleanup, disabled state, disposal, and Cordis registration passed. Node ' + process.versions.node)
}
main().catch(error => { console.error(error); process.exitCode = 1 })
