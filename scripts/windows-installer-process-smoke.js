'use strict'

// Compile the production NSIS macro, replacing only registry/log/UI fixture IO.
// No installed application or real registry key is used or modified.
const fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process'), assert = require('assert')
if (process.platform !== 'win32') { console.log('Windows NSIS process fixture skipped: non-Windows host'); process.exit(0) }
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-nsis-process-'))
const children = []
let probeDir, probeFile
const compiler = path.join(process.env.LOCALAPPDATA, 'electron-builder', 'Cache', 'nsis', 'nsis-3.0.4.1', 'Bin', 'makensis.exe')
const target = path.join(root, 'target'), legacy = path.join(root, 'registered'), foreign = path.join(root, 'foreign')
const quote = value => value.replace(/[$]/g, '$$$$').replace(/"/g, '$\\"')
function alive(child) { try { process.kill(child.pid, 0); return true } catch (_) { return false } }
async function start(dir) {
  const child = cp.spawn(path.join(dir, 'Agent.exe'), ['-t', '127.0.0.1'], { stdio: 'ignore', windowsHide: true })
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
  children.push(child)
  return child
}
function build(mode) {
  let body = fs.readFileSync(path.join(__dirname, 'desktop', 'installer.nsh'), 'utf8').split('!macro customCheckAppRunning')[1].split('!macroend')[0]
  body = body.replace(/  !insertmacro agentInstallTrace[^\n]*\n/, '')
    .replace(/ReadRegStr [$]R9 .*/, 'StrCpy $R9 "' + quote(legacy) + '"')
    .replace(/  MessageBox MB_OK\|MB_ICONSTOP[^\n]*/, '  DetailPrint "fixture: refused"')
  assert(!body.includes('ReadRegStr'), 'fixture never reads the real installation registry')
  const production = fs.readFileSync(path.join(__dirname, 'desktop', 'installer.nsh'), 'utf8')
  const guard = '!macro agentRequireInstallIntegrity' + production.split('!macro agentRequireInstallIntegrity')[1].split('!macroend')[0] + '!macroend'
  if (mode === 'integrity') body = '!insertmacro agentRequireInstallIntegrity'
  if (mode === 'write-probe') body = [
    'ClearErrors', 'FileOpen $0 "' + quote(probeFile) + '" w',
    'IfErrors probe_denied', 'FileClose $0', 'SetErrorLevel 8', 'Quit',
    'probe_denied:', 'SetErrorLevel 0', 'Quit'
  ].join(String.fromCharCode(10))
  const executable = path.join(root, mode + '.exe')
  const script = 'Unicode true\nRequestExecutionLevel user\nSilentInstall silent\nOutFile "' + quote(executable) + '"\n!include "LogicLib.nsh"\n' +
    '!define isUpdated "' + (mode === 'update' ? '1 == 1' : '0 == 1') + '"\n' +
    (mode === 'repair' ? '!define AGENT_REPAIR_INSTALL\n' : '') +
    guard + String.fromCharCode(10) + 'Section\nStrCpy $INSTDIR "' + quote(target) + '"\n' + body + '\nFileOpen $0 "' + quote(path.join(root, mode + '.passed')) + '" w\nFileClose $0\nSectionEnd\n'
  const source = path.join(root, mode + '.nsi')
  fs.writeFileSync(source, Buffer.concat([Buffer.from([239, 187, 191]), Buffer.from(script)]))
  cp.execFileSync(compiler, ['-V2', source], { encoding: 'utf8', timeout: 30000 })
  return executable
}
async function main() {
  try {
    assert(fs.existsSync(compiler), 'pinned NSIS compiler cache required')
    for (const dir of [target, legacy, foreign]) {
      fs.mkdirSync(dir)
      fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'PING.EXE'), path.join(dir, 'Agent.exe'))
    }
    const manual = build('manual'), repair = build('repair'), update = build('update')
    const keep = await start(foreign)
    const old = await start(target), orphan = await start(target), registered = await start(legacy)
    const install = cp.spawnSync(manual, [], { timeout: 15000, windowsHide: true })
    assert.ifError(install.error); assert.strictEqual(install.status, 0)
    assert(fs.existsSync(path.join(root, 'manual.passed')), 'NSIS macro reached the file replacement boundary')
    assert(!alive(old) && !alive(orphan) && !alive(registered), 'target and registered processes, including independent service, exited')
    assert(alive(keep), 'different installation path survives')
    const active = await start(target)
    for (const [mode, executable] of [['repair', repair], ['update', update]]) {
      const result = cp.spawnSync(executable, [], { timeout: 15000, windowsHide: true })
      assert.ifError(result.error); assert.strictEqual(result.status, 2, mode + ' refuses an active process without termination')
      assert(!fs.existsSync(path.join(root, mode + '.passed')))
      assert(alive(active) && alive(keep), mode + ' preserves active and foreign processes')
    }
    const guarded = build('integrity')
    const integrity = require('./desktop/windows-integrity')
    let low = false
    try { integrity.verify(guarded) } catch (error) {
      if (!error.message.includes('label=low')) throw error
      low = true
    }
    const preflight = cp.spawnSync(guarded, [], { timeout: 15000, windowsHide: true })
    assert.ifError(preflight.error)
    assert.strictEqual(preflight.status, low ? 5 : 0, 'actual token preflight matches the file integrity level')
    assert.strictEqual(fs.existsSync(path.join(root, 'integrity.passed')), !low, 'Low token never reaches installation')
    console.log('Actual token preflight passed: ' + (low ? 'Low process refused before installation, exit 5' : 'Medium process accepted'))
    if (low) {
      try { probeDir = fs.mkdtempSync(path.join(process.env.LOCALAPPDATA, 'Temp', 'agent-nsis-write-probe-')) }
      catch (error) { if (!['EPERM', 'EACCES'].includes(error.code)) throw error }
      if (probeDir) {
        probeFile = path.join(probeDir, 'fixture.txt')
        fs.writeFileSync(probeFile, 'medium-target-unchanged')
        integrity.verify(probeFile)
        const probe = cp.spawnSync(build('write-probe'), [], { timeout: 15000, windowsHide: true })
        assert.ifError(probe.error); assert.strictEqual(probe.status, 0, 'Windows blocks Low process write to Medium target')
        assert.strictEqual(fs.readFileSync(probeFile, 'utf8'), 'medium-target-unchanged')
        console.log('Actual Windows MIC write probe passed: Low process cannot modify Medium target; target unchanged')
      } else console.log('SKIP Medium target probe: parent runtime cannot create the isolated standard-Temp fixture')
    }
    console.log('Actual NSIS process fixture passed: target/registered/independent service stop, foreign path survival, repair/update refusal. Not a real installer or Win7 acceptance.')
  } finally {
    for (const child of children) if (child.pid && alive(child)) child.kill()
    // Await only fixture children before deleting their executable files.
    await Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise(resolve => child.once('exit', resolve))))
    fs.rmSync(root, { recursive: true, force: true })
    if (probeDir) fs.rmSync(probeDir, { recursive: true, force: true })
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
