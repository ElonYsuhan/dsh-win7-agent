'use strict'

const assert = require('assert')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const { handleFileApi, resolveWorkspaceAction, previewWorkspaceOffice, readDocumentOriginal } = require('../server/file-api')
const { writeZip } = require('../src/main/mcp/documents/zip')
const { createWord, createSheet } = require('../src/main/mcp/documents/ooxml')
const { createWorkspaceLayouts } = require('../src/main/runtime/plugins/workspace-layouts')
const { twoPagePdf } = require('./office-layout-pdf-smoke')

async function main() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'office-file-actions-')))
  const root = path.join(home, '工作区')
  const outside = path.join(home, '其它项目')
  const doc = path.join(root, '交付样章.docx')
  const unrelated = path.join(outside, '交付样章.docx')
  const script = path.join(root, 'source.js')
  const oversize = path.join(root, '超限.docx')
  const broken = path.join(root, '损坏.pptx')
  const layoutFile = path.join(root, '版式验收.pdf')
  const outsideLayout = path.join(outside, '版式验收.pdf')
  const workspaceLayouts = createWorkspaceLayouts(home)
  const settingsStore = { data: { workspacePath: root, currentProjectId: 'one', projects: [
    { id: 'one', folders: [root] }, { id: 'two', folders: [outside] }
  ] } }
  let server
  try {
    fs.mkdirSync(root)
    fs.mkdirSync(outside)
    const original = writeZip(createWord({ paragraphs: [{ text: '回归样章', heading: 1 }], tables: [[['栏目', '内容']]] }))
    fs.writeFileSync(doc, original)
    fs.writeFileSync(unrelated, original)
    fs.writeFileSync(script, '// not opened by native association')
    fs.writeFileSync(broken, 'not a PPTX')
    const layoutBytes = twoPagePdf()
    fs.writeFileSync(layoutFile, layoutBytes)
    fs.writeFileSync(outsideLayout, layoutBytes)
    fs.closeSync(fs.openSync(oversize, 'wx'))
    fs.truncateSync(oversize, 8 * 1024 * 1024 + 1)
    assert.deepStrictEqual(await resolveWorkspaceAction(settingsStore, doc, 'open'), { path: doc })
    for (const file of [doc, root]) assert.deepStrictEqual(await resolveWorkspaceAction(settingsStore, file, 'folder'), { path: root })
    await assert.rejects(resolveWorkspaceAction(settingsStore, script, 'open'), /FS_NATIVE_OPEN_UNSUPPORTED/)
    await assert.rejects(resolveWorkspaceAction(settingsStore, unrelated, 'open'), /PATH_ESCAPE/)
    await assert.rejects(resolveWorkspaceAction(settingsStore, doc, 'other'), /FS_ACTION_INVALID/)
    await assert.rejects(resolveWorkspaceAction(settingsStore, 'https://example.invalid/a.docx', 'open'), /PATH_ESCAPE/)
    const link = path.join(root, 'other-project')
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    for (const action of ['open', 'folder']) await assert.rejects(resolveWorkspaceAction(settingsStore, path.join(link, path.basename(unrelated)), action), /PATH_ESCAPE/)
    await assert.rejects(previewWorkspaceOffice(settingsStore, path.join(link, path.basename(unrelated))), /PATH_ESCAPE/)

    const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    server = http.createServer((req, res) => {
      res.setHeader('X-Frame-Options', 'DENY')
      res.setHeader('Content-Security-Policy', "frame-ancestors 'none'")
      handleFileApi(new URL(req.url, 'http://127.0.0.1'), req, res, { json, settingsStore, workspaceLayouts })
        .then(handled => { if (!handled) json(res, 404, {}) }).catch(error => json(res, 500, { error: error.message }))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const fetchFile = (method, route, file, params = {}, body, headers) => new Promise((resolve, reject) => {
      const req = http.request({ method, headers, host: '127.0.0.1', port: server.address().port, path: '/api/fs/' + route + '?' + new URLSearchParams({ path: file, ...params }) }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) }))
      })
      req.on('error', reject)
      req.end(body && JSON.stringify(body))
    })
    const get = (route, file, params, headers) => fetchFile('GET', route, file, params, undefined, headers)
    const linkPdf = (pdf, confirmed) => fetchFile('POST', 'office-layout', doc, {}, { path: doc, pdf, confirmed })
    assert.strictEqual(JSON.parse((await get('office-layout', doc)).bytes), null)
    assert.strictEqual((await linkPdf('版式验收.pdf', false)).status, 400)
    assert.strictEqual((await linkPdf(outsideLayout, true)).status, 403)
    const largePdf = path.join(root, '过大.pdf')
    fs.closeSync(fs.openSync(largePdf, 'wx'))
    fs.truncateSync(largePdf, 64 * 1024 * 1024 + 1)
    assert.strictEqual((await linkPdf(largePdf, true)).status, 413)
    const linked = await linkPdf('版式验收.pdf', true)
    assert.strictEqual(linked.status, 200, linked.bytes.toString())
    const layout = JSON.parse(linked.bytes).revision
    assert.match(layout, /^[a-f0-9]{64}$/)
    assert.strictEqual((await get('raw', layoutFile)).headers['x-frame-options'], 'DENY')
    const embedded = await get('raw', doc, { layout }, { range: 'bytes=0-6' })
    assert.strictEqual(embedded.status, 206)
    assert.strictEqual(embedded.bytes.toString(), '%PDF-1.')
    assert.strictEqual(embedded.headers['x-frame-options'], 'SAMEORIGIN')
    assert.match(embedded.headers['content-security-policy'], /frame-ancestors 'self'/)
    const layoutDownload = await get('raw', doc, { layout, download: '1' })
    assert.deepStrictEqual(layoutDownload.bytes, layoutBytes)
    assert.strictEqual(layoutDownload.headers['x-frame-options'], 'DENY')
    const preview = await get('office', doc)
    assert.strictEqual(preview.status, 200, preview.bytes.toString())
    assert.strictEqual(JSON.parse(preview.bytes).kind, 'office-document')
    assert.match(preview.bytes.toString(), /回归样章/)
    assert.strictEqual((await get('office', unrelated)).status, 403)
    assert.strictEqual((await get('office', oversize)).status, 413)
    assert.strictEqual((await get('office', broken)).status, 400)
    assert.strictEqual((await get('native-target', script, { action: 'open' })).status, 400)
    assert.strictEqual((await get('native-target', unrelated, { action: 'folder' })).status, 403)
    const download = await get('raw', doc, { download: '1' })
    assert.strictEqual(download.status, 200)
    assert.match(download.headers['content-disposition'], /^attachment; filename\*=UTF-8''/)
    assert.deepStrictEqual(download.bytes, original)
    const scriptMeta = await get('file', script)
    assert.strictEqual(scriptMeta.status, 200, scriptMeta.bytes.toString())
    assert.strictEqual(JSON.parse(scriptMeta.bytes).isText, true)
    const originalMeta = JSON.parse((await get('file', doc)).bytes)
    assert.strictEqual(originalMeta.workspacePath, root)
    assert.match(originalMeta.rootIdentity, /^\d+:\d+:-?\d+$/)
    assert.match(originalMeta.fileIdentity, /^\d+:\d+:-?\d+$/)
    const expected = { root: originalMeta.rootIdentity, revision: originalMeta.previewRevision }
    const isolated = await get('document-preview', doc, expected)
    assert.strictEqual(isolated.status, 200, isolated.bytes.toString())
    assert.strictEqual(isolated.headers['cache-control'], 'no-store')
    assert.strictEqual(isolated.headers['x-frame-options'], 'DENY')
    assert.strictEqual(isolated.headers['content-type'], 'application/octet-stream')
    const offset = 4 + isolated.bytes.readUInt32LE()
    assert.deepStrictEqual(JSON.parse(isolated.bytes.subarray(4, offset)), [{ label: '回归样章', level: 0, anchor: '', bookmarks: [] }])
    assert.deepStrictEqual(isolated.bytes.subarray(offset), original)
    const p = 'http://schemas.openxmlformats.org/presentationml/2006/main'
    const a = 'http://schemas.openxmlformats.org/drawingml/2006/main'
    const r = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
    const rel = 'http://schemas.openxmlformats.org/package/2006/relationships'
    const slide = (role, text) => `<p:sld xmlns:p="${p}" xmlns:a="${a}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="${role}"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
    const slides = writeZip(new Map(Object.entries({
      'ppt/presentation.xml': `<p:presentation xmlns:p="${p}" xmlns:r="${r}"><p:sldIdLst><p:sldId id="256" r:id="r2"/><p:sldId id="257" r:id="r3"/><p:sldId id="258" r:id="r1"/></p:sldIdLst></p:presentation>`,
      'ppt/_rels/presentation.xml.rels': `<Relationships xmlns="${rel}">${[1, 2, 3].map(i => `<Relationship Id="r${i}" Type="${r}/slide" Target="slides/slide${i}.xml"/>`).join('')}</Relationships>`,
      'ppt/slides/slide1.xml': slide('title', '最后一页'),
      'ppt/slides/slide2.xml': slide('ctrTitle', '第一  页'),
      'ppt/slides/slide3.xml': slide('body', '不是标题'),
    }).map(([key, xml]) => [key, Buffer.from(xml)])))
    const workbook = writeZip(createSheet({ sheets: [{ name: '验收', cells: [{ cell: 'A1', value: '表格原件' }] }] }))
    for (const [file, bytes, outline] of [
      [path.join(root, '演示.pptx'), slides, ['第一 页', null, '最后一页']],
      [path.join(root, '工作簿.xlsx'), workbook, []],
      [layoutFile, layoutBytes, []],
    ]) {
      if (file !== layoutFile) fs.writeFileSync(file, bytes)
      const meta = JSON.parse((await get('file', file)).bytes)
      assert.match(meta.previewRevision, /^\d+:\d+:-?\d+:\d+:-?\d+:-?\d+$/)
      const response = await get('document-preview', file, { root: expected.root, revision: meta.previewRevision })
      assert.strictEqual(response.status, 200, response.bytes.toString())
      const end = 4 + response.bytes.readUInt32LE()
      assert.deepStrictEqual(JSON.parse(response.bytes.subarray(4, end)), outline)
      assert.deepStrictEqual(response.bytes.subarray(end), bytes)
    }
    const badMeta = JSON.parse((await get('file', broken)).bytes)
    assert.strictEqual((await get('document-preview', broken, { root: expected.root, revision: badMeta.previewRevision })).status, 400)
    assert.strictEqual((await get('document-preview', doc, { ...expected, root: '0:0:0' })).status, 409)
    assert.strictEqual((await get('document-preview', doc)).status, 409)
    assert.strictEqual((await get('document-preview', path.join(link, path.basename(unrelated)), expected)).status, 403)
    const largeMeta = JSON.parse((await get('file', oversize)).bytes)
    assert.strictEqual((await get('document-preview', oversize, { root: largeMeta.rootIdentity, revision: largeMeta.previewRevision })).status, 413)
    const cancellation = new AbortController()
    cancellation.abort()
    await assert.rejects(readDocumentOriginal(settingsStore, doc, expected.root, expected.revision, cancellation.signal), /ABORTED/)
    fs.renameSync(doc, path.join(root, '旧样章.docx'))
    fs.writeFileSync(doc, original)
    const replacement = JSON.parse((await get('file', doc)).bytes)
    assert.strictEqual(replacement.rootIdentity, originalMeta.rootIdentity)
    assert.notStrictEqual(replacement.fileIdentity, originalMeta.fileIdentity)
    assert.strictEqual((await get('document-preview', doc, expected)).status, 409)
    assert.strictEqual(JSON.parse((await get('office-layout', doc)).bytes), null)
    assert.strictEqual((await get('raw', doc, { layout })).status, 404)
    settingsStore.data.currentProjectId = 'two'
    assert.strictEqual((await get('office', doc)).status, 403)
    assert.strictEqual((await get('document-preview', doc, { root: replacement.rootIdentity, revision: replacement.previewRevision })).status, 403)
    assert.strictEqual((await get('native-target', doc, { action: 'open' })).status, 403)
    console.log('Workspace office/file actions: structured preview, identity-bound original bytes and outline, cancellation, read limits, symlink containment, native allowlist, project switch passed; Node ' + process.versions.node)
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    fs.rmSync(home, { recursive: true, force: true })
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
