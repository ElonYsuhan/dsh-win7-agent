'use strict'

// Build-host guard only. Does not change permissions or auto-elevate.
const path = require('path')
const fs = require('fs')
const { execFileSync } = require('child_process')
function verify(file, run = execFileSync) {
  const powershell = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const command = '& { ' + fs.readFileSync(path.join(__dirname, 'windows-integrity.ps1'), 'utf8') + " } -Installer '" + path.resolve(file).replace(/'/g, "''") + "'"
  const stdout = run(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', windowsHide: true, timeout: 30000 })
  const result = JSON.parse(stdout.trim())
  if (result.level !== 'medium' || typeof result.sddl !== 'string') throw new Error('INSTALLER_INTEGRITY_NOT_MEDIUM: ' + file + '; label=' + result.level + '; publication stopped, obtain authorized Windows label repair before retrying')
  return result
}
module.exports = { verify }
