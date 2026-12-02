'use strict'

const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { createPythonRuntime } = require('../src/main/workflows/python-runtime')
const { configuration } = require('../src/main/contracts/workflow-python')
const digest = value => crypto.createHash('sha256').update(value).digest('hex')

async function main() {
  const sources = {
    good: 'def main(value):\n    print("token=fixture-secret")\n    return {"value": value + 1}\n',
    exception: 'def main():\n    raise ValueError("private input must not escape")\n',
    syntax: 'def main(:\n    return {}\n',
    timeout: 'import time\ndef main():\n    time.sleep(10)\n    return {}\n',
    logs: 'def main():\n    print("x" * 20000)\n    return {}\n',
    output: 'def main():\n    return {"value": "x" * 1000}\n',
    crash: 'import os\ndef main():\n    os._exit(7)\n',
    invalid: 'def main():\n    return {"value": float("nan")}\n',
    descendant: 'import subprocess,sys\ndef main():\n    child = subprocess.Popen([sys.executable, "-I", "-S", "-c", "import time; time.sleep(60)"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\n    return {"pid": child.pid}\n',
    credentials: 'import os\ndef main():\n    return {"leaked": os.getenv("AGENT_PYTHON_TEST_SECRET"), "env": sorted(os.environ.keys())}\n'
  }
  const fixtures = process.argv[2] || path.join(__dirname, 'fixtures/external-workflow-v2/code-fixtures')
  let golden = []
  if (fixtures) {
    const root = path.resolve(fixtures)
    golden = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8')).scripts.map(item => {
      sources[item.id] = fs.readFileSync(path.join(root, item.source), 'utf8')
      return { id: item.id, input: JSON.parse(fs.readFileSync(path.join(root, item.input), 'utf8')),
        expected: JSON.parse(fs.readFileSync(path.join(root, item.expected), 'utf8')) }
    })
  }
  const product = { enabled: true, scripts: Object.entries(sources).map(([id, source]) =>
    ({ id, source, sha256: digest(source) })) }
  const runtime = createPythonRuntime(product)
  const run = (scriptId, input = {}, limits, signal = new AbortController().signal) => runtime.execute({
    node: { id: 'fixture', python: { version: 1, scriptId, ...(limits ? { limits } : {}) } },
    input: JSON.stringify(input), signal })
  try {
    assert.throws(() => configuration({ version: 1, scriptId: 'good', interpreter: 'python' }))
    await assert.rejects(createPythonRuntime().execute({ node: { python: { version: 1, scriptId: 'good' } } }), /尚未启用/)
    await assert.rejects(run('missing'), /未由产品配置授权/)
    const result = await run('good', { value: 2 })
    assert.deepStrictEqual(result.data, { value: 3 })
    assert.strictEqual(result.meta.python.processTracking, true)
    assert(result.meta.python.peakMemoryBytes > 0)
    assert.strictEqual(result.meta.python.stdout.trim(), 'token=[redacted]')
    assert.strictEqual(result.meta.python.runtimeId, 'cpython-3.8.10-win32-x64')
    const descendant = (await run('descendant')).data.pid
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.throws(() => process.kill(descendant, 0), /ESRCH|no such process/i)
    process.env.AGENT_PYTHON_TEST_SECRET = 'never inherit service credentials'
    assert.strictEqual((await run('credentials')).data.leaked, null)
    delete process.env.AGENT_PYTHON_TEST_SECRET
    for (const name of ['exception', 'syntax', 'logs', 'invalid'])
      await assert.rejects(run(name), error => error.code === 'PYTHON_SCRIPT_FAILED' &&
        !error.message.includes('private input'))
    await assert.rejects(run('output', {}, { outputBytes: 100 }), /OverflowError/)
    await assert.rejects(run('crash'), error => error.code === 'PYTHON_WORKER_EXIT')
    await assert.rejects(run('timeout', {}, { timeoutMs: 400 }), error => error.code === 'PYTHON_TIMEOUT')
    const controller = new AbortController()
    const pending = run('timeout', {}, undefined, controller.signal)
    controller.abort()
    await assert.rejects(pending, error => error.code === 'ABORTED')
    assert.strictEqual(runtime.activeCount, 0)
    const first = run('timeout')
    const second = run('timeout')
    const firstRejected = assert.rejects(first, error => error.code === 'ABORTED')
    const secondRejected = assert.rejects(second, error => error.code === 'ABORTED')
    await assert.rejects(run('good', { value: 1 }), error => error.code === 'PYTHON_CAPACITY')
    await runtime.close()
    await Promise.all([firstRejected, secondRejected])
    assert.strictEqual(runtime.activeCount, 0)
  } finally { await runtime.close() }
  const goldenRuntime = createPythonRuntime(product)
  try {
    for (const item of golden) {
      const result = await goldenRuntime.execute({ node: { id: item.id, python: { version: 1, scriptId: item.id } },
        input: JSON.stringify(item.input), signal: new AbortController().signal })
      assert.deepStrictEqual(result.data, item.expected, item.id)
    }
    const duringClose = goldenRuntime.execute({ node: { id: 'closing', python: { version: 1, scriptId: 'timeout' } },
      input: '{}', signal: new AbortController().signal })
    const rejected = assert.rejects(duringClose, error => error.code === 'ABORTED')
    await goldenRuntime.close()
    await rejected
    assert.strictEqual(goldenRuntime.activeCount, 0)
    console.log('Python Worker passed: pinned offline CPython 3.8.10, Windows process tracking, structured JSON, environment isolation, trusted-script refusal, syntax/runtime errors, crash, limits, timeout, abort and shutdown; ' + golden.length + ' golden fixtures')
    console.log('Win7 SP1 x64 machine validation remains unperformed')
  } finally { await goldenRuntime.close() }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
