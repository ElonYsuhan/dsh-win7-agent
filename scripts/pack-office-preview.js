'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { inspect, pack, sha } = require('../src/main/extensions/archive')
const { createHash } = require('node:crypto')

const source = path.join(__dirname, '../examples/extensions/office-preview')
const archiveDigest = 'F/YVEyBPsDSOmcbR7aNqZm08D+yN29AjKypEDi2I9lRumWZYgL3zCF5QYijf+leYQx91cf/QHF0+4Sur5flJxA=='
const engines = {
  docx: { view: 'word', factory: 'render-worker-host-CSDD1YWg.js', worker: 'assets/render-worker-Cx8ks4zu.js', global: 'officeWordWorkerUrl' },
  pptx: { view: 'slides', factory: 'render-worker-host-z8nFlOhL.js', worker: 'assets/render-worker-Cpp5_MeT.js', global: 'officePptxWorkerUrl' },
  xlsx: { view: 'sheets', factory: 'render-worker-host-DmPscNuo.js', worker: 'assets/render-worker-wXMZSIIO.js', global: 'officeXlsxWorkerUrl' },
}
const engineAssets = Object.entries(engines).flatMap(([format, { worker }]) => [worker, `${format}_parser_bg.wasm`])
const notices = ['LICENSE', 'THIRD_PARTY_NOTICES.md']

async function assets(archive) {
  const input = fs.readFileSync(archive)
  assert.equal(createHash('sha512').update(input).digest('base64'), archiveDigest, 'Expected official @silurus/ooxml 0.91.0 archive')
  const files = new Map()
  await new Promise((resolve, reject) => {
    const listing = require('tar').t({ onentry(entry) {
      const name = entry.path.slice('package/dist/'.length)
      const vendor = entry.path.startsWith('package/dist/') && (/^[^/]+\.m?js$/.test(name) || engineAssets.includes(name))
      const notice = notices.find(file => entry.path === 'package/' + file)
      if (entry.type !== 'File' || (!vendor && !notice)) { entry.resume(); return }
      const chunks = []
      entry.on('data', chunk => chunks.push(chunk))
      entry.on('end', () => files.set(notice || name, Buffer.concat(chunks)))
    } })
    listing.once('error', reject)
    listing.once('end', resolve)
    listing.end(input)
  })
  for (const name of [...engineAssets, ...notices]) assert.ok(files.has(name), name)
  return files
}

async function bundleView(format, { view, factory, worker, global }, files) {
  let adapted = false
  const build = await require('esbuild').build({
    entryPoints: [path.join(source, `client/${view}.mjs`)],
    bundle: true, write: false, platform: 'browser', format: 'esm', target: 'chrome108',
    define: { 'import.meta.url': 'location.href' }, ignoreAnnotations: true, minify: true, logLevel: 'silent',
    plugins: [{ name: 'pinned-silurus-' + format, setup(build) {
      build.onResolve({ filter: /^@silurus\/ooxml\/(?:docx|pptx|xlsx)$/ }, item => {
        assert.equal(item.path, '@silurus/ooxml/' + format)
        return { path: format + '.mjs', namespace: 'silurus' }
      })
      build.onResolve({ filter: /.*/, namespace: 'silurus' }, item => {
        const name = path.posix.normalize(path.posix.join(path.posix.dirname(item.importer), item.path))
        assert.ok(item.path.startsWith('./') && files.has(name), `Undeclared Silurus import ${item.path}`)
        return { path: name, namespace: 'silurus' }
      })
      build.onLoad({ filter: /.*/, namespace: 'silurus' }, item => {
        const file = files.get(item.path)
        assert.ok(file, item.path)
        if (item.path !== factory) return { contents: file.toString('utf8') }
        assert.ok(file.includes(worker), 'Worker factory no longer matches fixed asset')
        adapted = true
        return { contents: `export function createRenderWorker() { return new Worker(globalThis.${global}) }` }
      })
    } }],
  })
  assert.ok(adapted, `Worker factory for ${format} was not bundled`)
  assert.deepEqual(build.warnings.map(item => item.text), [])
  return build.outputFiles[0].contents
}

async function packOfficePreview(archive, output) {
  const pinned = await assets(archive)
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'office-preview-pack-'))
  try {
    const stage = path.join(scratch, 'extension')
    fs.mkdirSync(path.join(stage, 'client'), { recursive: true })
    for (const file of ['manifest.json', 'index.cjs', 'client/index.js', 'client/word.css', 'client/directory.css']) {
      fs.copyFileSync(path.join(source, file), path.join(stage, file))
    }
    for (const [format, engine] of Object.entries(engines)) {
      const wasm = `${format}_parser_bg.wasm`
      fs.writeFileSync(path.join(stage, 'client', `${engine.view}.mjs`), await bundleView(format, engine, pinned))
      fs.writeFileSync(path.join(stage, 'client', `${format}-worker.js`), pinned.get(engine.worker))
      fs.writeFileSync(path.join(stage, 'client', wasm), pinned.get(wasm))
    }
    for (const file of notices) fs.writeFileSync(path.join(stage, file), pinned.get(file))
    fs.writeFileSync(path.join(stage, 'browser-assets.json'), JSON.stringify({ name: '@silurus/ooxml', version: '0.91.0', sha512: archiveDigest, formats: Object.keys(engines), worker: 'classic Blob Worker', target: 'chrome108' }, null, 2))
    const archivePath = path.join(scratch, 'office-preview.plugin.pgk')
    pack(stage, archivePath)
    const data = fs.readFileSync(archivePath), report = inspect(data)
    fs.copyFileSync(archivePath, output, fs.constants.COPYFILE_EXCL)
    return { id: report.manifest.id, bytes: data.length, expanded: report.bytes, sha256: sha(data) }
  } finally { fs.rmSync(scratch, { recursive: true, force: true }) }
}

if (require.main === module) {
  const [archive, output] = process.argv.slice(2)
  if (!archive || !output || !output.endsWith('.plugin.pgk')) {
    console.error('Usage: node scripts/pack-office-preview.js <ooxml-0.91.0.tgz> <output.plugin.pgk>')
    process.exitCode = 1
  } else packOfficePreview(archive, output).then(report => console.log(JSON.stringify(report)), error => { console.error(error); process.exitCode = 1 })
}
module.exports = { packOfficePreview }
