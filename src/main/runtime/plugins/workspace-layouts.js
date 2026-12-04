'use strict'

const path = require('path')
const { constants, promises: fs, realpath: fsRealpath } = require('fs')
const { createHash, randomBytes } = require('crypto')
const { promisify } = require('util')
const { isInside } = require('../../agent/path-guard')

const realpath = promisify(fsRealpath.native)
const maxFileBytes = 1024 * 1024 * 1024
const maxRecordBytes = 16 * 1024
const maxRelativeLength = 1024
const maxCachedRecords = 128
const readFlags = constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0)
const officeMagic = Buffer.from([0x50, 0x4b, 0x03, 0x04])
const pdfMagic = Buffer.from('%PDF-')
const sha256 = value => createHash('sha256').update(value).digest('hex')
const fileIdentity = stat => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
const snapshot = stat => `${fileIdentity(stat)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
const fail = reason => {
  const code = 'WORKSPACE_LAYOUT_' + reason
  return Object.assign(new Error(code), { code })
}

function relativePath(value) {
  if (typeof value !== 'string' || !value || value.length > maxRelativeLength || /[\x00-\x1f\x7f:*?"<>|]/.test(value)) throw fail('INVALID_PATH')
  const relative = value.replace(/\\/g, '/')
  if (relative.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?: *\.|$)/i.test(part))) throw fail('INVALID_PATH')
  return relative
}

async function workspace(ref) {
  if (typeof ref?.root !== 'string' || !path.isAbsolute(ref.root)) throw fail('INVALID_PATH')
  const root = await realpath(ref.root)
  const stat = await fs.lstat(root, { bigint: true })
  if (!stat.isDirectory()) throw fail('INVALID_PATH')
  return { root, identity: fileIdentity(stat) }
}

async function probe(root, relative, type, expectedPath) {
  const target = path.resolve(root, relativePath(relative))
  const ext = path.extname(target).toLowerCase()
  if (type === 'pdf' ? ext !== '.pdf' : ext !== '.docx' && ext !== '.pptx') throw fail(type === 'pdf' ? 'PDF_TYPE' : 'SOURCE_TYPE')
  if (target === root || !isInside(root, target) || (expectedPath !== undefined && target !== expectedPath)) throw fail('OUTSIDE_WORKSPACE')
  // Require the actual canonical file at this relative name, not a redirected alias.
  if (await realpath(target) !== target) throw fail('OUTSIDE_WORKSPACE')
  const stat = await fs.lstat(target, { bigint: true })
  if (!stat.isFile()) throw fail('NOT_REGULAR_FILE')
  if (stat.size > BigInt(maxFileBytes)) throw fail('FILE_LIMIT')
  return { relative, path: target, snapshot: snapshot(stat), size: Number(stat.size) }
}

async function fingerprint(file, magic) {
  if (file.size < magic.length) throw fail('INVALID_SIGNATURE')
  const handle = await fs.open(file.path, readFlags)
  try {
    const stat = await handle.stat({ bigint: true })
    if (!stat.isFile() || snapshot(stat) !== file.snapshot) throw fail('FILE_CHANGED')
    // A sequential, fixed-size buffer bounds memory even for very large layouts.
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(Math.min(file.size, 128 * 1024))
    let offset = 0
    while (offset < magic.length) {
      const { bytesRead } = await handle.read(buffer, offset, magic.length - offset, offset)
      if (!bytesRead) throw fail('FILE_CHANGED')
      offset += bytesRead
    }
    if (!buffer.subarray(0, magic.length).equals(magic)) throw fail('INVALID_SIGNATURE')
    hash.update(buffer.subarray(0, offset))
    while (offset < file.size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, file.size - offset), offset)
      if (!bytesRead) throw fail('FILE_CHANGED')
      hash.update(buffer.subarray(0, bytesRead))
      offset += bytesRead
    }
    if (snapshot(await handle.stat({ bigint: true })) !== file.snapshot) throw fail('FILE_CHANGED')
    return hash.digest('hex')
  } finally {
    await handle.close()
  }
}

async function fingerprints(source, pdf) {
  // Both handles must be closed before the task settles, including on failure.
  const results = await Promise.allSettled([fingerprint(source, officeMagic), fingerprint(pdf, pdfMagic)])
  return results.map(entry => {
    if (entry.status === 'rejected') throw entry.reason
    return entry.value
  })
}

async function stillCurrent(scope, ref, source, pdf) {
  const root = await workspace(ref)
  if (root.root !== scope.root || root.identity !== scope.identity) throw fail('WORKSPACE_CHANGED')
  const [currentSource, currentPdf] = await Promise.all([
    probe(root.root, source.relative, 'source', source.path), probe(root.root, pdf.relative, 'pdf', pdf.path)
  ])
  if (currentSource.snapshot !== source.snapshot || currentPdf.snapshot !== pdf.snapshot) throw fail('FILE_CHANGED')
}

function result(pdf, hash) {
  return { path: pdf.path, revision: sha256(`${pdf.snapshot}:${hash}`), snapshot: pdf.snapshot }
}

async function storeDirectory(home, create) {
  if (!home) throw fail('HOME_UNAVAILABLE')
  const dir = path.join(await realpath(home), 'workspace-layouts')
  if (create) await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  if (!(await fs.lstat(dir)).isDirectory() || await realpath(dir) !== dir) throw fail('HOME_UNAVAILABLE')
  return dir
}

// One atomic record per workspace/root-relative source means concurrent binds
// of different files cannot clobber each other, even in separate host processes.
const recordName = (scope, relative) => sha256(JSON.stringify([scope.root, relative])) + '.json'

async function readRecord(file) {
  if (!(await fs.lstat(file)).isFile()) return null
  const handle = await fs.open(file, readFlags)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size > maxRecordBytes) return null
    const bytes = Buffer.allocUnsafe(stat.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== stat.size) return null
    return JSON.parse(bytes.toString('utf8', 0, offset))
  } finally {
    await handle.close()
  }
}

async function writeRecord(file, record, validate) {
  const temp = `${file}.${randomBytes(12).toString('hex')}.tmp`
  const handle = await fs.open(temp, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(JSON.stringify(record), 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await validate()
    await fs.rename(temp, file)
  } finally {
    await fs.unlink(temp).catch(() => {})
  }
}

function createWorkspaceLayouts(home) {
  const cache = new Map()
  const active = new Set()
  let writes = Promise.resolve()
  let closed = false

  function track(operation) {
    active.add(operation)
    const clear = () => active.delete(operation)
    operation.then(clear, clear)
    return operation
  }

  function remember(key, verification) {
    cache.delete(key)
    cache.set(key, verification)
    if (cache.size > maxCachedRecords) cache.delete(cache.keys().next().value)
  }

  function keyFor(name, record) {
    return [name, record.source.snapshot, record.source.hash, record.pdf.relative, record.pdf.snapshot, record.pdf.hash].join('|')
  }

  async function bind(sourceRef, pdfRef) {
    try {
      const [scope, pdfScope] = await Promise.all([workspace(sourceRef), workspace(pdfRef)])
      if (scope.root !== pdfScope.root || scope.identity !== pdfScope.identity) throw fail('ROOT_MISMATCH')
      const [source, pdf] = await Promise.all([
        probe(scope.root, relativePath(sourceRef.relative), 'source', sourceRef.path ?? ''),
        probe(scope.root, relativePath(pdfRef.relative), 'pdf', pdfRef.path ?? '')
      ])
      const [sourceHash, pdfHash] = await fingerprints(source, pdf)
      const dir = await storeDirectory(home, true)
      const name = recordName(scope, source.relative)
      const entry = (file, hash) => ({ relative: file.relative, snapshot: file.snapshot, hash })
      const record = { version: 1, root: scope.identity, source: entry(source, sourceHash), pdf: entry(pdf, pdfHash) }
      await writeRecord(path.join(dir, name), record, async () => {
        const currentPdfScope = await workspace(pdfRef)
        if (currentPdfScope.root !== scope.root || currentPdfScope.identity !== scope.identity) throw fail('WORKSPACE_CHANGED')
        await stillCurrent(scope, sourceRef, source, pdf)
      })
      remember(keyFor(name, record), Promise.resolve(true))
      return result(pdf, pdfHash)
    } catch (error) {
      if (error?.code?.startsWith('WORKSPACE_LAYOUT_')) throw error
      throw fail('UNAVAILABLE')
    }
  }

  async function resolve(sourceRef) {
    try {
      const scope = await workspace(sourceRef)
      const source = await probe(scope.root, relativePath(sourceRef.relative), 'source', sourceRef.path ?? '')
      const name = recordName(scope, source.relative)
      const record = await readRecord(path.join(await storeDirectory(home, false), name))
      const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
      if (record?.version !== 1 || record.root !== scope.identity || record.source?.relative !== source.relative ||
        record.source.snapshot !== source.snapshot || !validHash(record.source.hash) || !validHash(record.pdf?.hash) ||
        relativePath(record.pdf.relative) !== record.pdf.relative) return null
      const pdf = await probe(scope.root, record.pdf.relative, 'pdf')
      if (pdf.snapshot !== record.pdf.snapshot) return null
      const key = keyFor(name, record)
      let verified = cache.get(key)
      if (!verified) {
        verified = fingerprints(source, pdf)
          .then(([sourceHash, pdfHash]) => sourceHash === record.source.hash && pdfHash === record.pdf.hash)
          .catch(() => false)
      }
      remember(key, verified)
      if (await verified) {
        await stillCurrent(scope, sourceRef, source, pdf)
        return result(pdf, record.pdf.hash)
      }
      if (cache.get(key) === verified) cache.delete(key)
      return null
    } catch {
      return null
    }
  }

  return {
    bind(source, pdf) {
      if (closed) return Promise.reject(fail('CLOSED'))
      const operation = track(writes.then(() => bind(source, pdf)))
      writes = operation.catch(() => {})
      return operation
    },
    resolve(source) {
      return closed ? Promise.resolve(null) : track(resolve(source))
    },
    snapshot,
    async close() {
      closed = true
      await Promise.allSettled(active)
      cache.clear()
    }
  }
}

module.exports = { createWorkspaceLayouts, snapshot }
