'use strict'

const assert = require('assert/strict')
const { promises: fs } = require('fs')
const os = require('os')
const path = require('path')
const { Context } = require('../src/main/runtime/vendor/cordis')
const plugin = require('../src/main/runtime/plugins/workspace-delivery')
const { snapshot } = require('../src/main/runtime/plugins/workspace-layouts')

async function boot(home) {
  const ctx = new Context()
  const tools = new Set()
  ctx.provide('agentConfig', { settings: { file: path.join(home, 'settings.json') } })
  ctx.provide('tools', { register(tool) { tools.add(tool.name); return () => tools.delete(tool.name) } })
  const fiber = ctx.plugin(plugin)
  await fiber
  const service = ctx.get('workspaceLayouts')
  assert(service)
  assert(tools.has('publish_files'))
  return { service, async close() { await fiber.dispose(); assert(!tools.size); assert(!ctx.get('workspaceLayouts')) } }
}

function ref(root, relative) {
  return { root, relative, path: path.join(root, relative) }
}

async function main() {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-layouts-')))
  const hosts = []
  try {
    const home = path.join(base, 'agent-home')
    const root = path.join(base, '项目')
    const other = path.join(base, 'other')
    await Promise.all([home, root, other].map(dir => fs.mkdir(dir)))
    const source = ref(root, '报告.docx')
    const slides = ref(root, 'slides.pptx')
    const pdf = ref(root, '排版.pdf')
    const pdf2 = ref(root, 'slides.PDF')
    const bogus = ref(root, 'not-pdf.pdf')
    const otherSource = ref(other, source.relative)
    const otherPdf = ref(other, pdf.relative)
    const officeBytes = Buffer.from('PK\x03\x04workspace-source')
    const pdfBytes = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(400 * 1024, 0x42), Buffer.from('\n%%EOF\n')])
    await Promise.all([
      ...[source, slides, otherSource].map(file => fs.writeFile(file.path, officeBytes)),
      ...[pdf, pdf2, otherPdf].map(file => fs.writeFile(file.path, pdfBytes)),
      fs.writeFile(bogus.path, 'not a PDF')
    ])
    const first = await boot(home)
    hosts.push(first)
    assert.equal(await first.service.resolve(source), null)
    await assert.rejects(first.service.bind(source, otherPdf), { code: 'WORKSPACE_LAYOUT_ROOT_MISMATCH' })
    await assert.rejects(first.service.bind({ ...source, path: otherSource.path }, pdf), { code: 'WORKSPACE_LAYOUT_OUTSIDE_WORKSPACE' })
    await assert.rejects(first.service.bind(source, bogus), { code: 'WORKSPACE_LAYOUT_INVALID_SIGNATURE' })
    const second = await boot(home)
    hosts.push(second)
    const [bound, boundSlides] = await Promise.all([first.service.bind(source, pdf), second.service.bind(slides, pdf2)])
    assert.equal(bound.path, pdf.path)
    assert.match(bound.revision, /^[a-f0-9]{64}$/)
    const handle = await fs.open(bound.path, 'r')
    try { assert.equal(snapshot(await handle.stat({ bigint: true })), bound.snapshot) } finally { await handle.close() }
    assert.deepEqual(await first.service.resolve(source), bound)
    assert.equal(await first.service.resolve(otherSource), null)
    await first.close()
    await second.close()
    hosts.length = 0
    await assert.rejects(first.service.bind(source, pdf), { code: 'WORKSPACE_LAYOUT_CLOSED' })
    assert.equal(await first.service.resolve(source), null)

    const restarted = await boot(home)
    hosts.push(restarted)
    assert.deepEqual(await restarted.service.resolve(source), bound)
    assert.deepEqual(await restarted.service.resolve(slides), boundSlides)
    // A source edit and a same-byte PDF replacement independently invalidate bindings.
    await fs.appendFile(source.path, '-edited')
    assert.equal(await restarted.service.resolve(source), null)
    assert.deepEqual(await restarted.service.resolve(slides), boundSlides)
    const replacement = path.join(root, 'replacement.pdf')
    await fs.writeFile(replacement, pdfBytes)
    await fs.rename(replacement, pdf2.path)
    assert.equal(await restarted.service.resolve(slides), null)
    const rebound = await restarted.service.bind(slides, pdf2)
    assert.notEqual(rebound.revision, boundSlides.revision)
    await fs.appendFile(pdf2.path, '-edited')
    assert.equal(await restarted.service.resolve(slides), null)

    // Disposal awaits admitted writes and leaves a valid record for the next runtime.
    const pending = restarted.service.bind(source, pdf)
    const [drained] = await Promise.all([pending, restarted.close()])
    hosts.length = 0
    const final = await boot(home)
    hosts.push(final)
    assert.deepEqual(await final.service.resolve(source), drained)
    const records = await fs.readdir(path.join(home, 'workspace-layouts'))
    assert.equal(records.length, 2)
    assert(records.every(name => /^[a-f0-9]{64}\.json$/.test(name)))
    console.log('Workspace layout bindings passed: scope, signature, concurrent persistence, restart, stale source/PDF and Cordis cleanup')
  } finally {
    await Promise.allSettled(hosts.map(host => host.close()))
    await fs.rm(base, { recursive: true, force: true })
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
