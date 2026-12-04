'use strict'

/*
 * 文件预览用的**只读**端点（右侧面板的目录树 / 文件预览 / 图片 / PDF 都走这里）。
 *
 * 为什么单独一个模块：server/index.js 已经四百多行，文件类逻辑塞进去会糊成一团。
 * ⚠️ 新增 server 下的文件必须同步登记到 `scripts/build-desktop.js` 的 fillAppDir()，
 *    否则开发态能跑、打包后 404 —— 那个脚本里有对账，漏了会直接报错。
 *
 * 安全模型（这是本模块最要紧的部分）：
 *   允许访问的根 = 当前项目 settings.projects[currentProjectId].folders（回退 workspacePath）。
 *   每一个进来的 path 都要：
 *     ① 落在某个根**里面**（字符串层面 isInside）
 *     ② 真实路径（realpath）也落在根的 realpath 里面 —— 挡 symlink 逃逸
 *   复用 src/main/agent/path-guard.js，不另造一套。
 *
 * 编码：服务端**不做**文本解码，只吐字节（/raw）+ 一个「像不像文本」的嗅探（/file）。
 *   原因：Win 上 GBK 文件很常见，而 Node 16.17.1 是 small-icu，`new TextDecoder('gbk')` 会抛。
 *   Chromium 有完整 ICU，所以交给渲染层 decode（先严格 UTF-8，失败退 GBK）。
 */

const fs = require('fs')
const fsp = fs.promises
const path = require('path')
const { createHash } = require('crypto')
const entryIdentity = entry => `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`
const entryRevision = entry => `${entryIdentity(entry)}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}`
const { isInside, existingRealPath } = require('../src/main/agent/path-guard')
const DOCUMENT_ORIGINAL_EXTS = new Set(['.docx', '.pptx', '.xlsx', '.pdf'])

const not = (value) => value ? false : true

/** 目录树里跳过的目录 —— 与 src/main/agent/tools.js 的 IGNORED_DIRS 保持一致 */
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.cache', 'coverage'])

/** 单次列目录最多吐多少条，防一手超大的目录把页面卡死 */
const MAX_ENTRIES_PER_DIR = 2000
/** depth 上限，避免有人 ?depth=99 把整棵树拉过来 */
const MAX_DEPTH = 3
/** 文本嗅探只读头部这么多字节 */
const SNIFF_BYTES = 8192
/** 单次 /raw 不分段时最多吐多少（分段请求不受此限） */
const MAX_RAW_BYTES = 64 * 1024 * 1024
/** 单次写入最多接受多少字节。渲染层把「可编辑」限在 5MB，这里给一倍冗余。 */
const MAX_WRITE_BYTES = 16 * 1024 * 1024
/** 写请求的 body 上限。内容是 base64（体积 ×4/3），再留点余量。
    注意不能复用 server/index.js 的 readBody —— 那个卡在 1MB，一个 800KB 的文件
    编码后就超了，编辑保存会莫名其妙 413。 */
const MAX_WRITE_BODY = 32 * 1024 * 1024

/**
 * 扩展名 → 预览类型。渲染层按 kind 决定用哪个预览器。
 * 缺省 text 的走纯文本，其余的走 /raw（img / iframe / 外部打开）。
 */
const KIND_BY_EXT = {
  // ---- 代码 / 配置（语法高亮）----
  '.js': 'code', '.mjs': 'code', '.cjs': 'code', '.jsx': 'code',
  '.ts': 'code', '.tsx': 'code', '.mts': 'code', '.cts': 'code',
  '.vue': 'code', '.svelte': 'code', '.astro': 'code',
  '.css': 'code', '.scss': 'code', '.sass': 'code', '.less': 'code', '.styl': 'code',
  '.html': 'code', '.htm': 'code', '.xhtml': 'code', '.xml': 'code', '.svg': 'image',
  '.json': 'code', '.jsonc': 'code', '.json5': 'code', '.webmanifest': 'code',
  '.yml': 'code', '.yaml': 'code', '.toml': 'code', '.ini': 'code', '.cfg': 'code', '.conf': 'code',
  '.env': 'code', '.properties': 'code', '.editorconfig': 'code', '.gitignore': 'code',
  '.gitattributes': 'code', '.npmrc': 'code', '.babelrc': 'code', '.eslintrc': 'code',
  '.sh': 'code', '.bash': 'code', '.zsh': 'code', '.fish': 'code',
  '.bat': 'code', '.cmd': 'code', '.ps1': 'code', '.psm1': 'code',
  '.py': 'code', '.pyw': 'code', '.rb': 'code', '.php': 'code', '.pl': 'code', '.lua': 'code',
  '.go': 'code', '.rs': 'code', '.java': 'code', '.kt': 'code', '.kts': 'code', '.scala': 'code',
  '.c': 'code', '.h': 'code', '.cc': 'code', '.cpp': 'code', '.cxx': 'code', '.hpp': 'code', '.hh': 'code',
  '.cs': 'code', '.swift': 'code', '.m': 'code', '.mm': 'code', '.dart': 'code', '.r': 'code',
  '.sql': 'code', '.graphql': 'code', '.gql': 'code', '.proto': 'code', '.gradle': 'code',
  '.dockerfile': 'code', '.makefile': 'code', '.cmake': 'code', '.diff': 'code', '.patch': 'code',
  // ---- Markdown ----
  '.md': 'markdown', '.markdown': 'markdown', '.mdx': 'markdown',
  // ---- 纯文本 ----
  '.txt': 'text', '.log': 'text', '.text': 'text', '.csv': 'text', '.tsv': 'text',
  '.lock': 'text', '.sum': 'text', '.map': 'text',
  // ---- 图片（走 <img src=/api/fs/raw>）----
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.gif': 'image', '.webp': 'image',
  '.bmp': 'image', '.ico': 'image', '.avif': 'image', '.apng': 'image',
  // ---- PDF（走 <iframe>，Chromium 自带阅读器）----
  '.pdf': 'pdf',
  // ---- Office（不能内嵌渲染，给「用系统默认程序打开」卡片）----
  '.doc': 'office', '.docx': 'office', '.rtf': 'office', '.odt': 'office',
  '.ppt': 'office', '.pptx': 'office', '.odp': 'office',
  '.xls': 'office', '.xlsx': 'office', '.ods': 'office',
  // ---- 音视频 ----
  '.mp3': 'audio', '.wav': 'audio', '.ogg': 'audio', '.flac': 'audio', '.m4a': 'audio', '.aac': 'audio',
  '.mp4': 'video', '.webm': 'video', '.mov': 'video', '.mkv': 'video', '.avi': 'video',
  // ---- 压缩包 / 其他二进制 ----
  '.zip': 'archive', '.gz': 'archive', '.tgz': 'archive', '.tar': 'archive',
  '.rar': 'archive', '.7z': 'archive', '.bz2': 'archive', '.xz': 'archive',
  '.exe': 'binary', '.dll': 'binary', '.so': 'binary', '.dylib': 'binary', '.bin': 'binary',
  '.wasm': 'binary', '.pdfx': 'binary'
}

/** /raw 用的 content-type。缺省 application/octet-stream，让浏览器下载而不是瞎猜。 */
const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
  '.avif': 'image/avif', '.apng': 'image/apng',
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
  '.m4a': 'audio/mp4', '.aac': 'audio/aac',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8'
}

function extensionOf(name) {
  const lower = String(name || '').toLowerCase()
  // 无扩展名的常见文件靠名字本身认（Dockerfile / Makefile）
  if (lower === 'dockerfile') return '.dockerfile'
  if (lower === 'makefile') return '.makefile'
  if (lower === '.gitignore') return '.gitignore'
  const ext = path.extname(lower)
  return ext
}

function kindOf(name) {
  return KIND_BY_EXT[extensionOf(name)] || 'text'
}

function mimeOf(name) {
  return MIME_BY_EXT[extensionOf(name)] || 'application/octet-stream'
}

/** 二进制嗅探：与 src/main/agent/tools.js 的 isProbablyText 同款判定 */
function isProbablyText(buffer) {
  if (buffer.includes(0)) return false
  let suspicious = 0
  for (let index = 0; index < buffer.length; index += 1) {
    const byte = buffer[index]
    if (byte === 9 || byte === 10 || byte === 13) continue
    if (byte < 32) suspicious += 1
  }
  return suspicious * 20 < buffer.length
}

/**
 * 允许访问的根目录列表。
 * 取「当前项目关联的工作区目录」，没有项目就退回单一 workspacePath。
 */
function workspaceRoots(settingsStore) {
  const data = (settingsStore && settingsStore.data) || {}
  const projects = Array.isArray(data.projects) ? data.projects : []
  const current = projects.filter((item) => item && item.id === data.currentProjectId)[0]
  const folders = (current && Array.isArray(current.folders) ? current.folders : []).slice()
  if (folders.length === 0 && data.workspacePath) folders.push(data.workspacePath)

  const roots = []
  const seen = new Set()
  for (const folder of folders) {
    if (not(folder)) continue
    const workspacePath = path.resolve(String(folder))
    let absolute
    try {
      absolute = fs.realpathSync.native(workspacePath)
    } catch (error) {
      continue // 目录不存在 / 没权限，直接跳过，别把整个面板搞挂
    }
    let stat = null
    try { stat = fs.statSync(absolute) } catch (error) { continue }
    if (not(stat.isDirectory())) continue
    if (seen.has(absolute)) continue
    seen.add(absolute)
    roots.push({ path: absolute, name: path.basename(absolute) || absolute, workspacePath })
  }
  return roots
}

function accessRoots(settingsStore) {
  const roots = workspaceRoots(settingsStore).slice()
  const sessionRoot = settingsStore && settingsStore.sessionRoot ? String(settingsStore.sessionRoot) : ''
  if (sessionRoot) {
    try {
      const absolute = fs.realpathSync.native(path.resolve(sessionRoot))
      if (not(roots.some((root) => root.path === absolute))) roots.push({ path: absolute, name: 'sessions' })
    } catch (error) { /* 会话目录尚未创建 */ }
  }
  return roots
}

/**
 * 把路径规范化成「真实路径」再拿去比对。
 *
 * 为什么需要这一步：macOS 上 `/tmp` 是 `/private/tmp` 的软链，`roots` 里存的是 realpath，
 * 而请求里带的是用户看到的原始路径 —— 直接做字符串前缀比对会把**合法文件**也判成越界
 * （踩过：/tmp 下的工作区里所有文件都 403）。
 *
 * 做法：找到已经存在的那一段祖先做 realpath，再把还不存在的尾巴接回去。
 * 文件本身存在时（含最后一段是软链）会连同软链一起解析 —— 所以指向外部的软链在这里就被挡下。
 */
function canonicalize(target) {
  const tail = []
  let head = target
  while (not(fs.existsSync(head))) {
    const parent = path.dirname(head)
    if (parent === head) break
    tail.unshift(path.basename(head))
    head = parent
  }
  let real = head
  try {
    real = fs.realpathSync.native(head)
  } catch (error) {
    real = head
  }
  return tail.length > 0 ? path.join(real, tail.join(path.sep)) : real
}

/**
 * 把请求里的绝对路径解析到某个根之下。
 * 两道闸：① 规范化后落在某个根里面；② realpath 后再落一次（防软链逃逸）。
 * 返回 { absolute, root }，越界/不合法一律抛 PATH_ESCAPE。
 */
function resolveInWorkspace(roots, requested) {
  if (roots.length === 0) throw new Error('WORKSPACE_NOT_SET: 没有关联的工作区目录')
  const target = canonicalize(path.resolve(String(requested || '')))
  const owner = roots.filter((root) => isInside(root.path, target))[0]
  if (not(owner)) throw new Error('PATH_ESCAPE: 不在关联的工作区目录内: ' + target)
  // existingRealPath 内部再做一次 assertInside + realpath 比对（文件不存在时原样返回）
  return { absolute: existingRealPath(owner.path, target), root: owner }
}

function toEntry(absolute, name, dirent) {
  let stat = null
  try { stat = fs.statSync(path.join(absolute, name)) } catch (error) { stat = null }
  const isDir = dirent ? dirent.isDirectory() : (stat ? stat.isDirectory() : false)
  return {
    name,
    path: path.join(absolute, name),
    dir: isDir,
    size: stat && stat.isFile() ? stat.size : 0,
    mtime: stat ? stat.mtimeMs : 0,
    kind: isDir ? 'dir' : kindOf(name)
  }
}

/** 隐藏文件默认不出现在树里，只放行这几个常用的（跟编辑器习惯对齐） */
const ALLOWED_DOTFILES = new Set(['.gitignore', '.gitattributes', '.env', '.npmrc', '.editorconfig'])

async function readTree(absolute, depth) {
  const dirents = await fsp.readdir(absolute, { withFileTypes: true })
  const visible = dirents.filter((entry) => {
    if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) return false
    if (entry.name.startsWith('.') && not(ALLOWED_DOTFILES.has(entry.name))) return false
    return true
  })
  const truncated = visible.length > MAX_ENTRIES_PER_DIR
  const entries = visible
    .slice(0, MAX_ENTRIES_PER_DIR)
    .map((entry) => toEntry(absolute, entry.name, entry))

  entries.sort((left, right) => {
    if (left.dir !== right.dir) return left.dir ? -1 : 1
    return left.name.localeCompare(right.name, 'zh-Hans-CN')
  })

  let children = null
  if (depth > 1) {
    children = {}
    for (const entry of entries) {
      if (not(entry.dir)) continue
      try {
        const sub = await readTree(entry.path, depth - 1)
        children[entry.path] = sub.entries
      } catch (error) {
        children[entry.path] = []
      }
    }
  }
  return { entries, truncated, children }
}

/** 解析 Range 头，只支持单段 `bytes=a-b` / `bytes=a-` / `bytes=-n` */
function parseRange(header, size) {
  if (not(header)) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim())
  if (not(match)) return null
  const hasStart = match[1] !== ''
  const hasEnd = match[2] !== ''
  let start = hasStart ? Number(match[1]) : 0
  let end = hasEnd ? Number(match[2]) : size - 1
  if (not(hasStart) && hasEnd) {
    start = Math.max(0, size - Number(match[2]))
    end = size - 1
  }
  if (not(Number.isFinite(start)) || not(Number.isFinite(end))) return null
  if (start < 0 || start >= size) return null
  if (end >= size) end = size - 1
  if (end < start) return null
  return { start, end }
}

/**
 * 目录树的「一份」描述。HTTP 端点（/api/fs/tree）与主进程 IPC（fs:tree）共用这一份，
 * 免得两条路各自实现、慢慢对不上。
 */
async function describeTree(settingsStore, requested, depth) {
  const safeDepth = Math.max(1, Math.min(MAX_DEPTH, Number(depth) || 1))
  const roots = workspaceRoots(settingsStore)
  const target = requested || (roots[0] && roots[0].path) || ''
  const resolved = resolveInWorkspace(roots, target)
  const stat = await fsp.stat(resolved.absolute)
  if (not(stat.isDirectory())) throw new Error('NOT_A_DIRECTORY: ' + resolved.absolute)
  const tree = await readTree(resolved.absolute, safeDepth)
  return {
    path: resolved.absolute,
    root: resolved.root.path,
    parent: path.dirname(resolved.absolute) === resolved.absolute ? null : path.dirname(resolved.absolute),
    depth: safeDepth,
    entries: tree.entries,
    children: tree.children,
    truncated: tree.truncated
  }
}

/**
 * 单个文件的元信息 + 文本嗅探（**不吐内容**，内容走 /raw 或 IPC 的另一条通道）。
 * 注意 kind 会被嗅探改写：扩名声称是文本、头 8KB 却像二进制时降级成 binary。
 */
async function describeFile(settingsStore, requested) {
  if (not(requested)) throw new Error('PATH_REQUIRED')
  const roots = accessRoots(settingsStore)
  const resolved = resolveInWorkspace(roots, requested)
  const [stat, rootStat] = await Promise.all([
    fsp.stat(resolved.absolute, { bigint: true }),
    fsp.stat(resolved.root.path, { bigint: true })
  ])
  if (stat.isDirectory()) throw new Error('IS_DIRECTORY: ' + resolved.absolute)
  if (!stat.isFile()) throw new Error('NOT_A_REGULAR_FILE')
  const size = Number(stat.size)
  const kind = kindOf(resolved.absolute)
  let isText = kind === 'code' || kind === 'markdown' || kind === 'text'
  if (isText && size > 0) {
    // 有扩展名说是文本，再嗅探一次头部 —— 防 .js 里塞二进制
    const handle = await fsp.open(resolved.absolute, 'r')
    try {
      const buffer = Buffer.alloc(Math.min(SNIFF_BYTES, size))
      await handle.read(buffer, 0, buffer.length, 0)
      isText = isProbablyText(buffer)
    } finally {
      await handle.close()
    }
  }
  const passthrough = kind === 'pdf' || kind === 'image' || kind === 'audio' ||
    kind === 'video' || kind === 'office' || kind === 'archive'
  return {
    path: resolved.absolute,
    root: resolved.root.path,
    workspacePath: resolved.root.workspacePath || resolved.root.path,
    name: path.basename(resolved.absolute),
    size,
    mtime: Number(stat.mtimeNs) / 1e6,
    rootIdentity: entryIdentity(rootStat),
    fileIdentity: entryIdentity(stat),
    ...(DOCUMENT_ORIGINAL_EXTS.has(extensionOf(resolved.absolute)) ? { previewRevision: entryRevision(stat) } : {}),
    ext: extensionOf(resolved.absolute),
    kind: isText ? kind : (passthrough ? kind : 'binary'),
    isText: isText
  }
}

/**
 * 文本 → 字节（右侧面板的编辑保存）。
 *
 * 这是本模块唯一的**写**操作，所以安全模型照旧：resolveInWorkspace 的两道闸
 * （字符串层面落在根内 + realpath 再落一次）一个都不能少。
 *
 * 只改**已存在**的文件 —— 这个功能是「编辑现有文件」，新建文件归 agent 的 write_file 工具管。
 * 不这么收的话，面板就成了一个任意路径写文件的口子（前缀落在工作区里就能建）。
 *
 * 原子写：先落同目录的临时文件再 rename 覆盖。直接 writeFile 一旦中途崩了/断电，
 * 用户丢的是整个文件；rename 在同一文件系统上是原子的，最坏也只是留个临时文件。
 *
 * expectedMtime：渲染层打开文件时记下的 mtime。带上它就能挡住「面板里改了半小时，
 * 期间 agent 也写过这个文件」这种静默覆盖 —— 不匹配直接 409，让人自己决定。
 * 传 0 / 不传 = 不检查（用户点了「强制保存」走这条）。
 */
async function writeWorkspaceFile(settingsStore, requested, buffer, options) {
  if (not(requested)) throw new Error('PATH_REQUIRED')
  const opts = options || {}
  const roots = accessRoots(settingsStore)
  const target = resolveInWorkspace(roots, requested).absolute

  let stat = null
  try {
    stat = await fsp.stat(target)
  } catch (error) {
    if (error && error.code === 'ENOENT') throw new Error('FILE_NOT_FOUND: ' + target)
    throw error
  }
  if (stat.isDirectory()) throw new Error('IS_DIRECTORY: ' + target)

  const expected = Number(opts.expectedMtime) || 0
  /* 容 1ms：mtime 经过 「stat → Number」两跳，不同平台精度不一样，卡死会误报冲突 */
  if (expected > 0 && Math.abs(stat.mtimeMs - expected) > 1) {
    throw new Error('MTIME_CONFLICT: ' + target)
  }

  const payload = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || [])
  if (payload.length > MAX_WRITE_BYTES) throw new Error('FILE_TOO_LARGE: ' + payload.length)

  const directory = path.dirname(target)
  const temp = path.join(directory, '.' + path.basename(target) + '.dsh-tmp-' + process.pid + '-' + Date.now())
  try {
    await fsp.writeFile(temp, payload)
    await fsp.rename(temp, target)
  } catch (error) {
    try { await fsp.unlink(temp) } catch (cleanup) {}
    /* rename 在 Windows 上会因为「目标被别的程序占着」失败（EBUSY/EPERM）——
       这时退化成直接写。原子性没了，但总比保存不上强。 */
    if (error && (error.code === 'EBUSY' || error.code === 'EPERM' || error.code === 'EACCES')) {
      await fsp.writeFile(target, payload)
    } else {
      throw error
    }
  }

  const next = await fsp.stat(target)
  return { path: target, size: next.size, mtime: next.mtimeMs }
}

/** 读请求体（要接二进制 base64，不能像 server/index.js 的 readBody 那样按 utf8 拼字符串） */
function readRawBody(request, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    const fail = (message) => {
      if (done) return
      done = true
      try { request.destroy() } catch (error) {}
      reject(new Error(message))
    }
    request.on('data', (chunk) => {
      if (done) return
      size += chunk.length
      if (size > limit) { fail('BODY_TOO_LARGE'); return }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks))
    })
    request.on('error', () => fail('BODY_READ_FAILED'))
  })
}

/**
 * 处理 /api/fs/* —— 返回 true 表示已处理。
 * deps: { json, settingsStore }
 */
function workspaceLayoutFile(settingsStore, target, extensions) {
  checkAbsoluteFilePath(target)
  const { absolute, root } = resolveInWorkspace(workspaceRoots(settingsStore), target)
  if (!extensions.includes(extensionOf(absolute))) throw new Error('OFFICE_LAYOUT_FILE_TYPE')
  return { path: absolute, root: root.path, relative: path.relative(root.path, absolute) }
}

async function workspaceLayout(settingsStore, layouts, target, pdf) {
  if (!layouts) throw new Error('OFFICE_LAYOUT_UNAVAILABLE')
  const source = workspaceLayoutFile(settingsStore, target, ['.docx', '.pptx'])
  if (pdf === undefined) {
    const value = await layouts.resolve(source)
    if (value) {
      const latest = workspaceLayoutFile(settingsStore, target, ['.docx', '.pptx'])
      if (latest.path !== source.path || latest.root !== source.root) throw new Error('OFFICE_LAYOUT_WORKSPACE_CHANGED')
    }
    return value
  }
  if (typeof pdf !== 'string' || !pdf.trim() || pdf.length > 4096) throw new Error('OFFICE_LAYOUT_PDF_REQUIRED')
  const pdfTarget = path.isAbsolute(pdf) ? pdf : path.resolve(path.dirname(source.path), pdf)
  const companion = workspaceLayoutFile(settingsStore, pdfTarget, ['.pdf'])
  if ((await fsp.stat(companion.path)).size > MAX_RAW_BYTES) throw new Error('OFFICE_LAYOUT_PDF_LIMIT')
  return layouts.bind(source, companion)
}

async function handleFileApi(url, request, response, deps) {
  const json = deps.json
  const settingsStore = deps.settingsStore
  const name = url.pathname

  if (name.indexOf('/api/fs/') !== 0) return false

  /* 允许访问的根 —— 渲染层靠它拼目录树的第一层 */
  if (name === '/api/fs/roots' && request.method === 'GET') {
    const data = settingsStore.data
    const projects = Array.isArray(data.projects) ? data.projects : []
    const current = projects.filter((item) => item && item.id === data.currentProjectId)[0]
    json(response, 200, {
      projectId: (current && current.id) || '',
      projectName: (current && current.name) || '',
      roots: workspaceRoots(settingsStore)
    })
    return true
  }

  /* 目录树：默认只给一层，渲染层展开时再来要下一层（懒加载） */
  if (name === '/api/fs/tree' && request.method === 'GET') {
    try {
      const depth = url.searchParams.get('depth')
      json(response, 200, await describeTree(settingsStore, url.searchParams.get('path'), depth))
    } catch (error) {
      const escape = String(error.message || '').indexOf('PATH_ESCAPE') === 0
      json(response, escape ? 403 : 400, { error: String(error.message || 'FS_TREE_FAILED') })
    }
    return true
  }

  /* 文件元信息 + 文本嗅探（内容走 /raw） */
  if (name === '/api/fs/file' && request.method === 'GET') {
    const requested = url.searchParams.get('path')
    if (not(requested)) {
      json(response, 400, { error: 'PATH_REQUIRED' })
      return true
    }
    try {
      json(response, 200, await describeFile(settingsStore, requested))
    } catch (error) {
      const escape = String(error.message || '').indexOf('PATH_ESCAPE') === 0
      json(response, escape ? 403 : 400, { error: String(error.message || 'FS_FILE_FAILED') })
    }
    return true
  }

  if (name === '/api/fs/document-preview' && request.method === 'GET') {
    const controller = new AbortController()
    const cancel = () => controller.abort()
    response.once('close', cancel)
    try {
      const bytes = await readDocumentOriginal(settingsStore, url.searchParams.get('path'), url.searchParams.get('root'), url.searchParams.get('revision'), controller.signal)
      if (!response.destroyed) {
        response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
        response.end(bytes)
      }
    } catch (error) {
      const code = documentOriginalError(error)
      if (!response.destroyed) json(response, code === 'PATH_ESCAPE' ? 403 : code === 'FILE_TOO_LARGE' ? 413 : code === 'FILE_CHANGED' ? 409 : 400, { error: code })
    } finally { response.removeListener('close', cancel) }
    return true
  }

  if (request.method === 'GET' && (name === '/api/fs/office' || name === '/api/fs/native-target')) {
    const target = url.searchParams.get('path')
    try {
      const result = name === '/api/fs/office'
        ? await previewWorkspaceOffice(settingsStore, target, {
          slide: url.searchParams.has('slide') ? url.searchParams.get('slide') : undefined,
          revision: url.searchParams.has('revision') ? url.searchParams.get('revision') : undefined
        })
        : await resolveWorkspaceAction(settingsStore, target, url.searchParams.get('action'))
      json(response, 200, result)
    } catch (error) {
      const message = String(error.message)
      const status = message.startsWith('PATH_ESCAPE') ? 403 : message.startsWith('FILE_TOO_LARGE') ? 413
        : error.code === 'ENOENT' ? 404 : 400
      json(response, status, { error: message })
    }
    return true
  }

  if (name === '/api/fs/office-layout' && ['GET', 'POST'].includes(request.method)) {
    try {
      const body = request.method === 'POST' ? JSON.parse((await readRawBody(request, 32768)).toString('utf8')) : null
      if (request.method === 'POST' && (typeof body?.pdf !== 'string' || body.confirmed !== true)) throw new Error('OFFICE_LAYOUT_CONFIRMATION_REQUIRED')
      const value = await workspaceLayout(settingsStore, deps.workspaceLayouts,
        body ? body.path : url.searchParams.get('path'), body ? body.pdf : undefined)
      json(response, 200, value ? { name: path.basename(value.path), revision: value.revision } : null)
    } catch (error) {
      const code = String(error.message || '').split(':', 1)[0]
      const known = /^(?:(?:OFFICE|WORKSPACE)_LAYOUT_[A-Z_]+|PATH_ESCAPE|BODY_TOO_LARGE)$/.test(code)
      json(response, code === 'PATH_ESCAPE' ? 403 : ['BODY_TOO_LARGE', 'OFFICE_LAYOUT_PDF_LIMIT'].includes(code) ? 413 : 400,
        { error: known ? code : 'OFFICE_LAYOUT_FAILED' })
    }
    return true
  }

  /* 原样吐字节：图片 <img>、PDF <iframe>、以及文本预览（走 Range 只取头部）都用它 */
  if (name === '/api/fs/raw' && (request.method === 'GET' || request.method === 'HEAD')) {
    const requested = url.searchParams.get('path')
    if (not(requested)) {
      json(response, 400, { error: 'PATH_REQUIRED' })
      return true
    }
    let resolved, layout, handle, stat
    try {
      if (url.searchParams.has('layout')) {
        layout = await workspaceLayout(settingsStore, deps.workspaceLayouts, requested)
        if (!layout || layout.revision !== url.searchParams.get('layout')) throw new Error('OFFICE_LAYOUT_STALE')
        resolved = { absolute: layout.path }
      } else resolved = resolveInWorkspace(accessRoots(settingsStore), requested)
    } catch (error) {
      json(response, layout || url.searchParams.has('layout') ? 404 : 403,
        { error: url.searchParams.has('layout') ? 'OFFICE_LAYOUT_STALE' : String(error.message || 'PATH_ESCAPE') })
      return true
    }
    try {
      if (layout) {
        handle = await fsp.open(resolved.absolute, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0))
        const snapshot = await handle.stat({ bigint: true })
        if (!snapshot.isFile() || layout.snapshot !== deps.workspaceLayouts.snapshot(snapshot)) throw new Error('OFFICE_LAYOUT_STALE')
        stat = { size: Number(snapshot.size), isFile: () => true }
      } else stat = await fsp.stat(resolved.absolute)
    } catch (error) {
      if (handle) await handle.close().catch(() => {})
      json(response, 404, { error: layout ? 'OFFICE_LAYOUT_STALE' : 'FILE_NOT_FOUND' })
      return true
    }
    if (!stat.isFile()) {
      json(response, 400, { error: 'NOT_A_REGULAR_FILE' })
      return true
    }

    const download = url.searchParams.get('download') === '1'
    const headers = {
      'content-type': download ? 'application/octet-stream' : mimeOf(resolved.absolute),
      'cache-control': 'no-store',
      'accept-ranges': 'bytes',
      'x-content-type-options': 'nosniff',
      'content-disposition': (download ? 'attachment' : 'inline') + "; filename*=UTF-8''" +
        encodeURIComponent(path.basename(resolved.absolute)).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16))
    }
    if (layout && !download) {
      headers['x-frame-options'] = 'SAMEORIGIN'
      headers['content-security-policy'] = "frame-ancestors 'self'; base-uri 'none'; form-action 'none'"
    }
    const range = parseRange(request.headers.range, stat.size)
    let start = 0
    let end = stat.size - 1
    let status = 200
    if (range) {
      start = range.start
      end = range.end
      status = 206
      headers['content-range'] = 'bytes ' + start + '-' + end + '/' + stat.size
      headers['content-length'] = end - start + 1
    } else {
      if (stat.size > MAX_RAW_BYTES) {
        if (handle) await handle.close().catch(() => {})
        json(response, 413, { error: 'FILE_TOO_LARGE_FOR_RAW: ' + stat.size })
        return true
      }
      headers['content-length'] = stat.size
    }

    response.writeHead(status, headers)
    if (request.method === 'HEAD') {
      if (handle) await handle.close().catch(() => {})
      response.end()
      return true
    }
    const stream = handle ? handle.createReadStream({ start, end }) : fs.createReadStream(resolved.absolute, { start, end })
    response.once('close', () => stream.destroy())
    stream.on('error', () => { try { response.destroy() } catch (error) {} })
    stream.pipe(response)
    return true
  }

  /* 写回已存在的文本文件（右侧面板的编辑保存）。
     body: { path, data(base64), expectedMtime } —— 走 base64 而不是裸 body，
     是因为渲染层拿到的本来就是字节（编码由它决定，见 panel.js 的 encodeText）。 */
  if (name === '/api/fs/write' && request.method === 'POST') {
    let body = null
    try {
      const raw = await readRawBody(request, MAX_WRITE_BODY)
      body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {}
    } catch (error) {
      const message = String((error && error.message) || 'BAD_JSON')
      json(response, message === 'BODY_TOO_LARGE' ? 413 : 400, { error: message })
      return true
    }
    /* 空字符串是合法的（用户把文件清空了），所以判类型不判真假 */
    if (typeof body.data !== 'string') {
      json(response, 400, { error: 'DATA_REQUIRED' })
      return true
    }
    try {
      const info = await writeWorkspaceFile(settingsStore, body.path, Buffer.from(body.data, 'base64'),
        { expectedMtime: body.expectedMtime })
      json(response, 200, { ok: true, path: info.path, size: info.size, mtime: info.mtime })
    } catch (error) {
      const message = String((error && error.message) || 'FS_WRITE_FAILED')
      let status = 400
      if (message.indexOf('PATH_ESCAPE') === 0) status = 403
      else if (message.indexOf('FILE_NOT_FOUND') === 0) status = 404
      else if (message.indexOf('MTIME_CONFLICT') === 0) status = 409
      else if (message.indexOf('FILE_TOO_LARGE') === 0) status = 413
      json(response, status, { error: message })
    }
    return true
  }

  return false
}

const MAX_OFFICE_BYTES = 8 * 1024 * 1024
const NATIVE_OPEN_EXTS = new Set(['doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'odt', 'odp', 'ods', 'pdf',
  'txt', 'md', 'markdown', 'csv', 'png', 'jpeg', 'jpg', 'gif', 'webp', 'mp3', 'wav', 'mp4', 'webm'])

function checkAbsoluteFilePath(target) {
  if (typeof target !== 'string' || !path.isAbsolute(target) || target.length > 4096 || /[\u0000-\u001f]/.test(target)) {
    throw new Error('PATH_ESCAPE: 需要工作区内的绝对文件路径')
  }
}

async function resolveWorkspaceAction(settingsStore, requested, action) {
  if (action !== 'open' && action !== 'folder') throw new Error('FS_ACTION_INVALID')
  checkAbsoluteFilePath(requested)
  const local = target => process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(target) && !target.slice(2).includes(':')
  if (!local(requested)) throw new Error('PATH_ESCAPE: 原生操作仅支持本机路径')
  const { absolute, root } = resolveInWorkspace(workspaceRoots(settingsStore), requested)
  if (!local(absolute)) throw new Error('PATH_ESCAPE: 原生操作仅支持本机路径')
  const info = await fsp.stat(absolute)
  if (action === 'folder' && (info.isDirectory() || info.isFile())) {
    const directory = existingRealPath(root.path, info.isDirectory() ? absolute : path.dirname(absolute))
    if (!local(directory) || !(await fsp.stat(directory)).isDirectory()) throw new Error('FS_ACTION_INVALID')
    return { path: directory }
  }
  if (action !== 'open' || !info.isFile() || !NATIVE_OPEN_EXTS.has(extensionOf(absolute).slice(1))) {
    throw new Error('FS_NATIVE_OPEN_UNSUPPORTED: 此文件类型不允许用系统程序打开')
  }
  return { path: absolute }
}

function documentOriginalError(error) {
  const code = String(error.message).split(':', 1)[0]
  if (error.code === 'ENOENT') return 'FILE_CHANGED'
  return /^(PATH_ESCAPE|WORKSPACE_NOT_SET|FILE_CHANGED|FILE_TOO_LARGE|ABORTED|OFFICE_PREVIEW_(?:INVALID|LIMIT|UNSUPPORTED))$/.test(code) ? code : 'DOCUMENT_PREVIEW_FAILED'
}

async function readDocumentOriginal(settingsStore, target, rootIdentity, revision, signal) {
  checkAbsoluteFilePath(target)
  if (typeof rootIdentity !== 'string' || !/^[0-9:-]{1,128}$/.test(rootIdentity) ||
      typeof revision !== 'string' || !/^[0-9:-]{1,256}$/.test(revision)) throw new Error('FILE_CHANGED')
  const check = () => { if (signal.aborted) throw new Error('ABORTED') }
  check()
  const { absolute, root } = resolveInWorkspace(accessRoots(settingsStore), target)
  const extension = extensionOf(absolute)
  if (!DOCUMENT_ORIGINAL_EXTS.has(extension)) throw new Error('OFFICE_PREVIEW_UNSUPPORTED')
  const handle = await fsp.open(absolute, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0))
  let bytes
  try {
    const stat = await handle.stat({ bigint: true })
    if (!stat.isFile() || entryRevision(stat) !== revision) throw new Error('FILE_CHANGED')
    if (stat.size > MAX_OFFICE_BYTES) throw new Error('FILE_TOO_LARGE')
    const verifyPath = async () => {
      check()
      const actual = resolveInWorkspace(accessRoots(settingsStore), target)
      if (absolute !== actual.absolute || root.path !== actual.root.path) throw new Error('FILE_CHANGED')
      const [current, parent] = await Promise.all([fsp.stat(absolute, { bigint: true }), fsp.stat(root.path, { bigint: true })])
      if (entryRevision(current) !== revision || entryIdentity(parent) !== rootIdentity) throw new Error('FILE_CHANGED')
    }
    await verifyPath()
    const buffer = Buffer.alloc(Number(stat.size) + 1)
    let size = 0
    while (size < buffer.length) {
      check()
      const { bytesRead } = await handle.read(buffer, size, Math.min(256 * 1024, buffer.length - size), size)
      if (!bytesRead) break
      size += bytesRead
    }
    if (size !== Number(stat.size) || entryRevision(await handle.stat({ bigint: true })) !== revision) throw new Error('FILE_CHANGED')
    await verifyPath()
    bytes = buffer.subarray(0, size)
  } finally { await handle.close() }
  check()
  const { wordOutline, presentationOutline } = require('../src/main/mcp/documents/office-preview')
  const entries = extension === '.docx' ? wordOutline(bytes) : extension === '.pptx' ? presentationOutline(bytes) : []
  const outline = Buffer.from(JSON.stringify(entries))
  if (outline.length > 512 * 1024) throw new Error('OFFICE_PREVIEW_LIMIT')
  const length = Buffer.alloc(4)
  length.writeUInt32LE(outline.length)
  return Buffer.concat([length, outline, bytes])
}

function publishedHtmlReceipt(messages, callId, fileIndex) {
  let awaiting = false
  let receipt = null
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role === 'tool') {
      if (!awaiting || message.tool_call_id !== callId) continue
      awaiting = false
      if (message.error || message.isError || message.name && message.name !== 'publish_files' ||
          typeof message.content !== 'string' || message.content.length > 16 * 1024) continue
      try { receipt = JSON.parse(message.content) } catch (_) {}
      continue
    }
    awaiting = false
    if (message?.role === 'assistant') {
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
      if (calls.length) {
        awaiting = calls.some(call => call?.id === callId && call.function?.name === 'publish_files')
        continue
      }
      if (message.content && receipt?.type === 'workspace-files' && receipt.version === 1 &&
          Array.isArray(receipt.files) && receipt.files.length <= 12) {
        const file = receipt.files[fileIndex]
        if (file) return { rootIdentity: receipt.rootIdentity, file }
      }
    }
    receipt = null
  }
  return null
}

function publishedSessionScope(sessions, sessionId, settings) {
  let scope
  for (const [key, list] of Object.entries(sessions || {})) {
    for (const session of list) {
      if (session?.id !== sessionId) continue
      if (scope || session.knowledgeBaseId) return null
      scope = { key, session }
    }
  }
  if (!scope) return null
  const { key, session } = scope
  if (key === '__recent__' && session.scope === 'recent' && !session.projectId) {
    return { session, root: settings.recentWorkspacePath }
  }
  if (session.scope === 'project' && key === session.projectId) {
    const project = (settings.projects || []).find(item => item?.id === key)
    return { session, root: project?.folders?.[0] }
  }
  return null
}

async function readPublishedHtml(settingsStore, uiStore, conversation, request, signal) {
  const unavailable = () => new Error('PUBLISHED_HTML_UNAVAILABLE')
  const check = () => { if (signal.aborted) throw new Error('ABORTED') }
  const { sessionId, toolCallId, fileIndex } = request || {}
  if (typeof sessionId !== 'string' || !/^[\w-]{1,128}$/.test(sessionId) ||
      typeof toolCallId !== 'string' || !toolCallId || toolCallId.length > 256 ||
      !Number.isInteger(fileIndex) || fileIndex < 0 || fileIndex >= 12) throw unavailable()
  check()
  // A UiStore snapshot only locates a receipt; the selected root comes from settings.
  const scope = publishedSessionScope(uiStore.data.sessions, sessionId, settingsStore.data)
  if (!scope || typeof scope.root !== 'string' || !path.isAbsolute(scope.root)) throw unavailable()
  const active = conversation(sessionId)
  const receipt = publishedHtmlReceipt(active?.messages, toolCallId, fileIndex) ||
    publishedHtmlReceipt(scope.session.messages, toolCallId, fileIndex)
  if (!receipt) throw unavailable()
  const { path: relative, bytes, fileIdentity } = receipt.file
  if (typeof relative !== 'string' || relative.length > 512 || !/\.html?$/i.test(relative) ||
      /[\x00-\x1f\x7f\\:*?"<>|]/.test(relative) || relative.split('/').some(part => !part || /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?: *\.|$)/i.test(part)) ||
      !Number.isSafeInteger(bytes) || bytes < 0 || bytes > 64 * 1024) throw unavailable()
  const root = await fsp.realpath(scope.root)
  const target = path.resolve(root, relative)
  if (!isInside(root, target)) throw unavailable()
  async function verifyPath() {
    check()
    if (await fsp.realpath(scope.root) !== root || await fsp.realpath(target) !== target) throw unavailable()
    const [parent, current] = await Promise.all([fsp.stat(root, { bigint: true }), fsp.stat(target, { bigint: true })])
    if (!parent.isDirectory() || entryIdentity(parent) !== receipt.rootIdentity || !current.isFile() ||
        entryIdentity(current) !== fileIdentity || current.size !== BigInt(bytes)) throw unavailable()
    return entryRevision(current)
  }
  const revision = await verifyPath()
  const handle = await fsp.open(target, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0))
  try {
    if (entryRevision(await handle.stat({ bigint: true })) !== revision || await verifyPath() !== revision) throw unavailable()
    const buffer = Buffer.alloc(bytes)
    for (let offset = 0; offset < bytes;) {
      check()
      const { bytesRead } = await handle.read(buffer, offset, bytes - offset, offset)
      if (!bytesRead) throw unavailable()
      offset += bytesRead
    }
    if (entryRevision(await handle.stat({ bigint: true })) !== revision || await verifyPath() !== revision) throw unavailable()
    check()
    return buffer
  } finally { await handle.close() }
}

async function previewWorkspaceOffice(settingsStore, target, options = {}) {
  checkAbsoluteFilePath(target)
  const { absolute } = resolveInWorkspace(accessRoots(settingsStore), target)
  const ext = extensionOf(absolute)
  if (!['.docx', '.pptx'].includes(ext)) throw new Error('OFFICE_PREVIEW_UNSUPPORTED')
  const paged = options.slide !== undefined || options.revision !== undefined
  const slide = paged && /^\d{1,3}$/.test(String(options.slide)) ? Number(options.slide) : 0
  if (paged && (ext !== '.pptx' || !/^\d{1,3}$/.test(String(options.slide)) || slide >= 300 ||
      typeof options.revision !== 'string' || !/^[a-f0-9]{64}$/.test(options.revision))) throw new Error('OFFICE_PREVIEW_PAGE_INVALID')
  const handle = await fsp.open(absolute, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0))
  let buffer
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error('NOT_A_REGULAR_FILE')
    if (stat.size > MAX_OFFICE_BYTES) throw new Error('FILE_TOO_LARGE: Office 预览上限为 8 MB')
    buffer = Buffer.alloc(stat.size + 1)
    let size = 0
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size)
      if (!bytesRead) break
      size += bytesRead
    }
    if (size !== stat.size || stat.mtimeMs !== (await handle.stat()).mtimeMs) throw new Error('FILE_CHANGED: 文件正在变化，请刷新')
    buffer = buffer.subarray(0, size)
  } finally {
    await handle.close()
  }
  const revision = ext === '.pptx' ? createHash('sha256').update(buffer).digest('hex') : ''
  if (paged && options.revision !== revision) throw new Error('FILE_CHANGED: 源文件已修改，请刷新预览')
  const value = require('../src/main/mcp/documents/office-preview').previewOffice(buffer, path.basename(absolute), { slide })
  if (paged && slide >= value.slides.length) throw new Error('OFFICE_PREVIEW_PAGE_INVALID')
  return revision ? { ...value, revision } : value
}

/**
 * 读一个文件的字节（同样过两道安全闸）。
 * 只有主进程 IPC 那条路用得上 —— HTTP 那边走 /raw 流式吐，不进内存。
 */
async function readWorkspaceFile(settingsStore, requested, maxBytes) {
  const roots = accessRoots(settingsStore)
  const resolved = resolveInWorkspace(roots, requested)
  const stat = await fsp.stat(resolved.absolute)
  if (stat.isDirectory()) throw new Error('IS_DIRECTORY: ' + resolved.absolute)
  if (maxBytes && stat.size > maxBytes) throw new Error('FILE_TOO_LARGE: ' + stat.size)
  return { absolute: resolved.absolute, stat, buffer: await fsp.readFile(resolved.absolute) }
}

/**
 * 导出面：
 *   handleFileApi —— 给 server/index.js 用的 HTTP 入口
 *   其余小件 —— 给 src/main/main.js 的 IPC 那条路复用（开发态 npm start），
 *   免得同一套「哪些目录能看」的规则写两份、慢慢跑偏。
 */
module.exports = {
  handleFileApi,
  workspaceRoots,
  accessRoots,
  resolveInWorkspace,
  describeTree,
  describeFile,
  workspaceLayout,
  previewWorkspaceOffice,
  readDocumentOriginal,
  readPublishedHtml,
  documentOriginalError,
  resolveWorkspaceAction,
  readWorkspaceFile,
  writeWorkspaceFile,
  readTree,
  kindOf,
  mimeOf,
  extensionOf,
  isProbablyText,
  IGNORED_DIRS,
  MAX_DEPTH,
  MAX_WRITE_BYTES
}
