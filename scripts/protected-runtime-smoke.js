'use strict'
// Exercise shipped encrypted modules; fixtures stay outside the application.
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process'), assert = require('assert')
const root = path.resolve(__dirname, '..'), bundle = path.resolve(process.argv[2] || 'release/.desktop-build/mac-arm64/delivery/Agent.app')
const windows = fs.existsSync(path.join(bundle, 'Agent.exe'))
const app = path.join(bundle, windows ? 'resources/app' : 'Contents/Resources/app')
const executable = path.join(bundle, windows ? 'Agent.exe' : 'Contents/MacOS/Electron')
async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-protected-runtime-'))
  try {
    const report = require('./desktop/source-protection').verify(app)
    assert(report.records.some(record => record.path === 'src/main/runtime/plugins/workflows.js' && record.mode === 'aes-256-gcm'))
    const device = await require('../src/main/licensing/device').deviceIdentity()
    const license = require('./license-authority/issuer').issue({ requestText: JSON.stringify({ version: 1, product: 'dsh-agent', deviceDigest: device.deviceDigest, platform: device.platform, arch: device.arch, name: device.name }), customer: '隔离保护包回归', days: 1 })
    const licensingHome = path.join(dir, 'licensed')
    fs.mkdirSync(path.join(licensingHome, 'licensing'), { recursive: true })
    fs.writeFileSync(path.join(licensingHome, 'licensing/state.json'), JSON.stringify({ version: 1, lastSeenAt: Date.now(), trial: null, license: license.text, sequences: { [license.claims.licenseId]: license.claims.sequence } }))
    fs.mkdirSync(path.join(dir, 'scripts'))
    for (const name of ['src', 'service', 'agent-service', 'server']) {
      const source = path.join(app, name)
      if (fs.existsSync(source)) fs.symlinkSync(source, path.join(dir, name), 'junction')
    }
    fs.symlinkSync(path.join(root, 'examples'), path.join(dir, 'examples'), 'junction')
    fs.copyFileSync(path.join(app, 'package.json'), path.join(dir, 'package.json'))
    const tests = ['cordis-runtime-smoke.js', 'generative-ui-smoke.js', 'generative-ui-interaction-smoke.js', 'generative-ui-business-smoke.js', 'generative-ui-product-smoke.js', 'adaptive-agent-smoke.js', 'workflow-v2-smoke.js', 'workflow-node-design-smoke.js', 'workflow-process-skill-smoke.js', 'workflow-branch-smoke.js', 'agent-service-smoke.js', 'model-output-guard-smoke.js']
    for (const test of tests) {
      // Explicit fixture injection; shipped clients expose no licensing bypass.
      const fixture = '{ licensing: { policy: { version: 1, enforced: false, publicKeys: {} } }, '
      const source = fs.readFileSync(path.join(root, 'scripts', test), 'utf8')
        .replace(/new PluginHost\(\{/g, 'new PluginHost(' + fixture)
        .replace(/new PluginHost\(\)/g, 'new PluginHost(' + fixture + '})')
        .replace("require('../service')", "require('../agent-service')")
        .replace('const config = { publicOrigin:', 'const config = { licensingHome: ' + JSON.stringify(licensingHome) + ', publicOrigin:')
      fs.writeFileSync(path.join(dir, 'scripts', test), source)
      const result = cp.spawnSync(executable, [path.join(dir, 'scripts', test)], { cwd: dir, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 120000 })
      process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || '')
      if (result.error) throw result.error
      assert.strictEqual(result.status, 0, 'Protected runtime: ' + test)
    }
    console.log('Actual encrypted ' + (windows ? 'Windows' : 'Mac') + ' payload passed Cordis, Generative UI, workflows and shared Agent runtime/ingress isolation regressions under embedded Node16.17.1.')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
