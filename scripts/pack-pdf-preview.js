'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { inspect, pack, sha } = require('../src/main/extensions/archive')

const source = path.join(__dirname, '../examples/extensions/pdf-preview')
const sharedCss = path.join(source, '../office-preview/client/directory.css')

const version = '6.5.438'
const upstream = '0a4153349dc473ba950fc17941c5ca7eda43c1de'
const sha512 = 'vg8Pw1x+AFKy4AMDvhuWl5cOYV8d698UoEANoFFhc79hqXDnZQqnOXoxw3HG907WHOg1JYOvLhP756boddFxpA=='
const base = 'https://pdf-assets.invalid/'
const display = 'legacy/build/pdf.mjs'
const worker = 'legacy/build/pdf.worker.mjs'
const fallbacks = ['wasm/openjpeg_nowasm_fallback.js', 'wasm/jbig2_nowasm_fallback.js']
const binaries = ['wasm/openjpeg.wasm', 'wasm/jbig2.wasm', 'wasm/qcms_bg.wasm', 'iccs/CGATS001Compat-v2-micro.icc']
const resource = /^(?:cmaps\/[A-Za-z0-9_.-]+\.bcmap|standard_fonts\/[A-Za-z0-9_.-]+\.(?:pfb|ttf))$/
const license = /^(?:LICENSE|(?:cmaps|standard_fonts|iccs|wasm)\/LICENSE(?:_[A-Z0-9_]+)?)$/

async function readDistribution(archive) {
  const input = fs.readFileSync(archive)
  assert.equal(createHash('sha512').update(input).digest('base64'), sha512, 'Unexpected PDF.js distribution archive')
  const files = new Map()
  await new Promise((resolve, reject) => {
    const listing = require('tar').t({ onentry(entry) {
      const name = entry.path.slice('package/'.length)
      if (entry.type !== 'File' || !entry.path.startsWith('package/') ||
          !(name === display || name === worker || fallbacks.includes(name) || binaries.includes(name) || resource.test(name) || license.test(name))) return entry.resume()
      const chunks = []
      entry.on('data', chunk => chunks.push(chunk))
      entry.on('end', () => files.set(name, Buffer.concat(chunks)))
    } })
    listing.once('error', reject)
    listing.once('end', resolve)
    listing.end(input)
  })
  for (const name of [display, worker, ...fallbacks, ...binaries, 'LICENSE', 'cmaps/LICENSE', 'standard_fonts/LICENSE_FOXIT', 'standard_fonts/LICENSE_LIBERATION', 'iccs/LICENSE']) assert.ok(files.has(name), name)
  return files
}

function replaceExact(source, pattern, replacement, count = 1) {
  assert.equal([...source.matchAll(pattern)].length, count, `PDF.js build anchor changed: ${pattern}`)
  return source.replace(pattern, replacement)
}

function chrome108(source) {
  const calls = /\bPromise\.withResolvers\(/g
  assert.match(source, calls)
  return 'function dshPdfDeferred(){let resolve,reject; const promise=new Promise((ok,fail)=>{resolve=ok;reject=fail}); return {promise,resolve,reject}}\n' +
    source.replace(calls, 'dshPdfDeferred(')
}

function adaptWorker(source) {
  let out = chrome108(source)
  out = replaceExact(out, /return buffer\.transferToFixedLength\(offset\);/g, 'return buffer.slice(0, offset);', 2)
  out = replaceExact(out, /async function fetchBinaryData\(url\) \{\n[\s\S]*?\n\}/g, 'async function fetchBinaryData(url) { return new Uint8Array(dshPdfResource(url)); }')
  out = replaceExact(out, /function fetchSync\(url\) \{\n[\s\S]*?\n\}/g, 'function fetchSync(url) { return dshPdfResource(url); }')
  out = replaceExact(out, /const \{\n\s+default: instantiate\n\s+\} = await import\(\n\s*\/\*webpackIgnore: true\*\/\n\s*\/\*@vite-ignore\*\/\n\s*`\$\{WasmImage\.#wasmUrl\}\$\{this\._noWasmFilename\}`\);/g,
    'const instantiate = dshPdfDecoders.get(this._noWasmFilename); if (!instantiate) throw new Error("PDF_OFFLINE_DECODER");')
  return `import dshOpenJpegFallback from 'wasm/openjpeg_nowasm_fallback.js';
import dshJbig2Fallback from 'wasm/jbig2_nowasm_fallback.js';
const dshPdfDecoders = new Map([['openjpeg_nowasm_fallback.js', dshOpenJpegFallback], ['jbig2_nowasm_fallback.js', dshJbig2Fallback]]);
let dshPdfData, dshPdfIndex, dshPdfTrace;
self.addEventListener('message', event => {
  event.stopImmediatePropagation();
  const { bytes, trace } = event.data;
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength > 8 * 1024 * 1024 || bytes.byteLength < 5) throw Error('PDF_OFFLINE_ASSETS');
  const end = new DataView(bytes).getUint32(0, true) + 4;
  if (end > 128 * 1024 || end >= bytes.byteLength) throw Error('PDF_OFFLINE_ASSETS');
  const index = new Map();
  let start = end;
  for (const [name, offset, length] of JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 4, end - 4)))) {
    if (typeof name !== 'string' || index.has(name) || !Number.isInteger(offset) || end + offset !== start || !Number.isInteger(length) || length <= 0 || start + length > bytes.byteLength) throw Error('PDF_OFFLINE_ASSETS');
    index.set(name, [start, length]);
    start += length;
  }
  if (start !== bytes.byteLength) throw Error('PDF_OFFLINE_ASSETS');
  dshPdfData = bytes;
  dshPdfIndex = index;
  dshPdfTrace = trace;
}, { capture:true, once:true });
function dshPdfResource(url) {
  if (!url.startsWith(${JSON.stringify(base)})) throw Error('PDF_OFFLINE_RESOURCE');
  const name = url.slice(${base.length});
  const item = dshPdfIndex?.get(name);
  if (!item) throw Error('PDF_OFFLINE_RESOURCE: ' + name);
  const [offset, length] = item;
  if (dshPdfTrace instanceof MessagePort) dshPdfTrace.postMessage(name);
  return dshPdfData.slice(offset, offset + length);
}
` + out
}

function encodeResources(files) {
  let offset = 0
  const index = [], buffers = []
  for (const [name, bytes] of [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (!resource.test(name) && !binaries.includes(name)) continue
    index.push([name, offset, bytes.length]); offset += bytes.length; buffers.push(bytes)
  }
  const metadata = Buffer.from(JSON.stringify(index)), header = Buffer.alloc(4)
  header.writeUInt32LE(metadata.length)
  return Buffer.concat([header, metadata, ...buffers])
}

async function buildPdfEngine(archive) {
  const files = await readDistribution(archive)
  const esbuild = require('esbuild')
  assert.equal(esbuild.version, '0.21.5')
  const options = { target:'chrome108', minify:true, legalComments:'none', define:{ 'import.meta.url':JSON.stringify(base) } }
  const [engine, bundledWorker] = await Promise.all([
    esbuild.transform(chrome108(files.get(display).toString('utf8')), { ...options, format:'esm', sourcefile:'pdf.mjs' }),
    esbuild.build({ ...options, stdin:{ contents:adaptWorker(files.get(worker).toString('utf8')), sourcefile:'pdf-worker.mjs' }, platform:'browser', bundle:true, format:'iife', write:false, plugins:[{name:'pinned-pdf-decoder', setup(build) {
      build.onResolve({filter:/^wasm\//}, ({path}) => {
        assert.ok(fallbacks.includes(path), path)
        return { path, namespace:'pinned-pdf-decoder' }
      })
      build.onLoad({filter:/.*/, namespace:'pinned-pdf-decoder'}, ({path}) => ({ contents:files.get(path).toString('utf8'), loader:'js' }))
    }}] })
  ])
  const notices = [...files].filter(([name]) => license.test(name))
  return {
    engine:Buffer.from(engine.code), worker:Buffer.from(bundledWorker.outputFiles[0].contents), resources:encodeResources(files), notices,
    provenance:{name:'pdfjs-dist',version,upstream,sha512,target:'chrome108',worker:'classic Blob Worker',esbuild:esbuild.version},
  }
}

async function packPdfPreview(archive, output) {
  const { engine, worker, resources, notices, provenance } = await buildPdfEngine(archive)
  const build = await require('esbuild').build({
    entryPoints: [path.join(source, 'client/pdf.mjs')],
    bundle: true, write: false, platform: 'browser', format: 'esm', target: 'chrome108', minify: true,
  })
  assert.deepEqual(build.warnings.map(item => item.text), [])
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-preview-pack-'))
  try {
    const stage = path.join(scratch, 'extension')
    for (const file of ['manifest.json', 'index.cjs', 'client/index.js']) {
      const dest = path.join(stage, file)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.copyFileSync(path.join(source, file), dest)
    }
    const files = new Map([
      ['client/pdf.mjs', Buffer.from(build.outputFiles[0].contents)],
      ['client/pdf.css', Buffer.concat([fs.readFileSync(sharedCss), Buffer.from('\n'), fs.readFileSync(path.join(source, 'client/pdf.css'))])],
      ['client/pdf-engine.mjs', engine], ['client/pdf-worker.js', worker], ['client/pdf-resources.bin', resources],
      ...notices.map(([file, bytes]) => ['licenses/pdfjs/' + file, bytes]),
    ])
    const assets = Object.fromEntries([...files].map(([name, bytes]) => [name, sha(bytes)]))
    files.set('browser-assets.json', JSON.stringify({ ...provenance, assets }, null, 2))
    for (const [file, data] of files) {
      const dest = path.join(stage, file)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      fs.writeFileSync(dest, data, { flag: 'wx' })
    }
    const candidate = path.join(scratch, 'pdf-preview.plugin.pgk')
    pack(stage, candidate)
    const bytes = fs.readFileSync(candidate), report = inspect(bytes)
    fs.copyFileSync(candidate, output, fs.constants.COPYFILE_EXCL)
    return { id: report.manifest.id, version: report.manifest.version, bytes: bytes.length, expanded: report.bytes, sha256: sha(bytes) }
  } finally { fs.rmSync(scratch, { recursive: true, force: true }) }
}

if (require.main === module) {
  const [archive, output] = process.argv.slice(2)
  if (!archive || !output || !output.endsWith('.plugin.pgk')) {
    console.error('Usage: node scripts/pack-pdf-preview.js <pdfjs-dist-6.5.438.tgz> <output.plugin.pgk>')
    process.exitCode = 1
  } else packPdfPreview(archive, output).then(report => console.log(JSON.stringify(report)), error => { console.error(error); process.exitCode = 1 })
}
module.exports = { buildPdfEngine, packPdfPreview }
