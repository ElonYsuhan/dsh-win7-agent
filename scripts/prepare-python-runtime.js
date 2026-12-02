'use strict'

// Build-host preparation only. Never called by the desktop app or target machine.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')
const root = path.resolve(__dirname, '..')
const archiveSha256 = 'abbe314e9b41603dde0a823b76f5bbbe17b3de3e5ac4ef06b759da5466711271'
const directory = path.join(root, 'src/main/workflows/vendor/python')
const target = path.join(directory, 'win32-x64')
const archive = path.resolve(process.argv[2] || path.join(root, '.build-tools/python-3.8.10-embed-amd64.zip'))
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
if (sha256(fs.readFileSync(archive)) !== archiveSha256) throw Error('PYTHON_ARCHIVE_DIGEST_MISMATCH')
fs.mkdirSync(target, { recursive: true })
if (!fs.existsSync(path.join(target, 'python.exe'))) {
  const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    "Expand-Archive -LiteralPath '" + archive.replace(/'/g, "''") + "' -DestinationPath '" +
    target.replace(/'/g, "''") + "'"], { windowsHide: true })
}
const files = fs.readdirSync(target).sort().map(name => {
  if (!/^[A-Za-z0-9_.-]+$/.test(name) || !fs.statSync(path.join(target, name)).isFile())
    throw Error('PYTHON_PAYLOAD_ENTRY_INVALID')
  const bytes = fs.readFileSync(path.join(target, name))
  return { path: name, size: bytes.length, sha256: sha256(bytes) }
})
const manifest = { formatVersion: 1, implementation: 'CPython', version: '3.8.10', target: 'win32-x64',
  source: 'https://www.python.org/ftp/python/3.8.10/python-3.8.10-embed-amd64.zip',
  archiveSha256, officialArchiveMd5: '3acb1d7d9bde5a79f840167b166bb633',
  license: 'Python Software Foundation License Version 2', licenseFile: 'win32-x64/LICENSE.txt',
  support: { windowsMinimum: 'Windows 7 SP1 x64', win7MachineTest: 'not performed',
    securityMaintenance: 'Python 3.8 reached end of life on 2024-10-07' }, files }
fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log('Pinned offline CPython payload prepared: ' + files.length + ' files')
