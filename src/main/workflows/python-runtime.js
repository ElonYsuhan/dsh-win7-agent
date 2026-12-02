'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawn } = require('node:child_process')
const { configuration } = require('../contracts/workflow-python')
const runtimeRoot = path.join(__dirname, 'vendor/python')
const workerFile = path.join(__dirname, 'python-worker.py')
const workerModule = path.join(__dirname, 'python-worker-source.js')
const workerProgram = () => fs.existsSync(workerModule) ? require(workerModule) : fs.readFileSync(workerFile, 'utf8')
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const fail = (code, message) => Object.assign(Error(message || code), { code })

function createPythonRuntime(product = {}) {
  const active = new Map()
  let closed = false
  let verified
  const scripts = new Map()
  for (const item of product.scripts || []) {
    if (!item || typeof item.id !== 'string' || typeof item.source !== 'string' ||
        item.source.length > 128000 || !/^[a-f0-9]{64}$/.test(item.sha256) ||
        hash(item.source) !== item.sha256 || scripts.has(item.id)) throw fail('PYTHON_TRUSTED_SCRIPT_INVALID')
    scripts.set(item.id, Object.freeze({ ...item }))
  }
  const concurrency = Math.min(2, Math.max(1, product.concurrency || 2))
  function runtime() {
    if (process.platform !== 'win32' || process.arch !== 'x64') throw fail('PYTHON_PLATFORM_UNAVAILABLE')
    if (verified) return verified
    const manifest = JSON.parse(fs.readFileSync(path.join(runtimeRoot, 'manifest.json'), 'utf8'))
    if (manifest.version !== '3.8.10' || manifest.target !== 'win32-x64' ||
        !Array.isArray(manifest.files) || manifest.files.length > 100) throw fail('PYTHON_RUNTIME_MANIFEST_INVALID')
    for (const file of manifest.files) {
      if (!/^[A-Za-z0-9_.-]+$/.test(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256))
        throw fail('PYTHON_RUNTIME_MANIFEST_INVALID')
      if (hash(fs.readFileSync(path.join(runtimeRoot, 'win32-x64', file.path))) !== file.sha256)
        throw fail('PYTHON_RUNTIME_DIGEST_MISMATCH')
    }
    const executable = path.join(runtimeRoot, 'win32-x64/python.exe')
    const pe = fs.readFileSync(executable)
    if (pe.toString('ascii', 0, 2) !== 'MZ' || pe.readUInt16LE(pe.readUInt32LE(60) + 4) !== 0x8664)
      throw fail('PYTHON_RUNTIME_ARCHITECTURE')
    verified = { executable, id: 'cpython-3.8.10-win32-x64', sha256: hash(JSON.stringify(manifest.files)) }
    return verified
  }
  function authorized(node) {
    const config = configuration(node.python)
    if (closed || product.enabled !== true) throw fail('PYTHON_DISABLED', '受信任 Python 执行尚未启用')
    const script = scripts.get(config.scriptId)
    if (!script || (config.sourceSha256 && config.sourceSha256 !== script.sha256) ||
        (config.source !== undefined && config.source !== script.source))
      throw fail('PYTHON_SCRIPT_NOT_TRUSTED', 'Python 脚本未由产品配置授权或版本已变更')
    return { config, script, runtime: runtime() }
  }
  function snapshot(node) {
    const value = authorized(node)
    return { scriptId: value.config.scriptId, sourceSha256: value.script.sha256,
      runtimeId: value.runtime.id, runtimeSha256: value.runtime.sha256,
      workerSha256: hash(workerProgram()),
      entrypoint: value.config.entrypoint, callMode: value.config.callMode }
  }
  function catalog() {
    return product.enabled === true ? [...scripts.values()].map(({ id, sha256 }) => ({ id, sha256 })) : []
  }
  async function execute(request) {
    const { config, script, runtime: engine } = authorized(request.node)
    const pin = request.resources && request.resources.python && request.resources.python[request.node.id]
    if (pin && JSON.stringify(pin) !== JSON.stringify(snapshot(request.node))) throw fail('PYTHON_SNAPSHOT_CHANGED')
    if (request.signal.aborted) throw fail('ABORTED')
    if (active.size >= concurrency || [...active.values()].some(entry => entry.runId && entry.runId === request.runId))
      throw fail('PYTHON_CAPACITY', 'Python 执行并发已达到限制')
    const inputs = request.data === undefined ? JSON.parse(request.input || '{}') : request.data
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs) || Buffer.byteLength(JSON.stringify(inputs)) > 512000)
      throw fail('PYTHON_INPUT_LIMIT')
    const executionId = crypto.randomUUID()
    const payload = JSON.stringify({ protocolVersion: 1, executionId, source: script.source,
      entrypoint: config.entrypoint, callMode: config.callMode, limits: config.limits, inputs })
    if (Buffer.byteLength(payload) > 700000) throw fail('PYTHON_INPUT_LIMIT')
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-python-'))
    // Only OS bootstrap variables reach trusted scripts. Service credentials and settings stay in Agent.
    const env = { SystemRoot: process.env.SystemRoot || 'C:\\Windows',
      WINDIR: process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows',
      TEMP: directory, TMP: directory, PATH: path.dirname(engine.executable) }
    let child
    try {
      child = spawn(engine.executable, ['-I', '-S', '-u', '-c', workerProgram()],
        { env, cwd: directory, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      fs.rmSync(directory, { recursive: true, force: true })
      throw error
    }
    let cancel
    const entry = { runId: request.runId, promise: null, cancel: error => cancel(error) }
    entry.promise = new Promise((resolve, reject) => {
      let chunks = [], size = 0, error = null, exitTimer, stderrBytes = 0
      cancel = failure => {
        if (error) return
        error = failure
        child.kill()
        exitTimer = setTimeout(() => child.kill(), 2000)
      }
      const abort = () => cancel(fail('ABORTED'))
      const timer = setTimeout(() => cancel(fail('PYTHON_TIMEOUT', 'Python 执行超时')), config.limits.timeoutMs)
      request.signal.addEventListener('abort', abort, { once: true })
      child.stdout.on('data', bytes => {
        size += bytes.length
        if (size > config.limits.outputBytes + 2 * config.limits.logBytes + 16384)
          cancel(fail('PYTHON_PROTOCOL_LIMIT'))
        else chunks.push(bytes)
      })
      child.stderr.on('data', bytes => {
        stderrBytes += bytes.length
        if (stderrBytes > config.limits.logBytes) cancel(fail('PYTHON_STDERR_LIMIT'))
      })
      child.stdin.on('error', () => cancel(fail('PYTHON_INPUT_DELIVERY_FAILED')))
      child.on('error', () => cancel(fail('PYTHON_START_FAILED')))
      child.on('close', code => {
        clearTimeout(timer)
        clearTimeout(exitTimer)
        request.signal.removeEventListener('abort', abort)
        if (request.signal.aborted) error = fail('ABORTED')
        if (error) return reject(error)
        if (code !== 0) return reject(fail('PYTHON_WORKER_EXIT', 'Python Worker 异常退出'))
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          chunks = []
          if (value.protocolVersion !== 1 || value.executionId !== executionId ||
              !['succeeded', 'failed'].includes(value.status)) throw fail('PYTHON_PROTOCOL_INVALID')
          if (value.status !== 'succeeded') {
            const failure = fail('PYTHON_SCRIPT_FAILED', value.error && value.error.message || 'Python 执行失败')
            failure.python = { type: value.error && value.error.type, line: value.error && value.error.line }
            throw failure
          }
          if (Buffer.byteLength(JSON.stringify(value.output)) > config.limits.outputBytes)
            throw fail('PYTHON_OUTPUT_LIMIT')
          resolve({ output: JSON.stringify(value.output), data: value.output,
            meta: { python: { ...snapshot(request.node), executionId, durationMs: value.durationMs,
              stdout: value.stdout, stderr: value.stderr, stdoutBytes: value.stdoutBytes,
              stderrBytes: value.stderrBytes, peakMemoryBytes: value.peakMemoryBytes,
              processTracking: value.processTracking } } })
        } catch (failure) { reject(failure.code ? failure : fail('PYTHON_PROTOCOL_INVALID')) }
      })
      child.stdin.end(payload)
      if (request.signal.aborted) abort()
    })
    active.set(executionId, entry)
    try { return await entry.promise } finally {
      active.delete(executionId)
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
    }
  }
  return { execute, snapshot, catalog, validateAvailability: snapshot, get activeCount() { return active.size },
    async close() {
      closed = true
      for (const call of active.values()) call.cancel(fail('ABORTED'))
      await Promise.allSettled([...active.values()].map(call => call.promise))
    } }
}

module.exports = { createPythonRuntime }
