'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const { pack } = require('../src/main/extensions/archive')

function packOfficePptx(output) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'office-pptx-package-'))
  try {
    const source = path.join(__dirname, '../examples/extensions/office-pptx')
    for (const name of ['manifest.json', 'index.cjs', 'presentation.cjs']) {
      fs.copyFileSync(path.join(source, name), path.join(stage, name))
    }
    for (const name of ['zip.js', 'xml.js']) {
      fs.copyFileSync(path.join(__dirname, '../src/main/mcp/documents', name), path.join(stage, name))
    }
    return pack(stage, path.resolve(output))
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
}

if (require.main === module) {
  if (process.argv.length !== 3) {
    console.error('Usage: node scripts/pack-office-pptx.js <output.plugin.pgk>')
    process.exitCode = 1
  } else {
    const output = path.resolve(process.argv[2])
    const manifest = packOfficePptx(output)
    console.log(manifest.publisher + '.' + manifest.name + '@' + manifest.version + ' -> ' + output)
  }
}
module.exports = { packOfficePptx }
