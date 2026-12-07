'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { docx, pptx, xlsx } = require('../release/validation/office-engine-091-poc/fixtures.cjs')

const scratch = fs.realpathSync(path.resolve(process.env.LOCALAPPDATA, '../LocalLow'))
const pkg = path.join(__dirname, '../release/validation/word-sidebar-candidate-20261203-manual01.plugin.pgk')
assert.equal(createHash('sha256').update(fs.readFileSync(pkg)).digest('hex'), '9c90170cf9f21b25a77f1117d9a1939a2916f5fe9c151f1fd05df488b301492a')
fs.accessSync(scratch, fs.constants.W_OK)
const args = process.argv.slice(2)
const reuseIndex = args.indexOf('--reuse')
const projectId = 'word-preview-18787'
let home, workspace
if (reuseIndex !== -1) {
  const name = args[reuseIndex + 1]
  assert.match(name, /^dsh-word-18787-demo-[A-Za-z0-9]+$/)
  home = path.join(scratch, name)
  workspace = path.join(home, 'workspace')
  for (const directory of [home, workspace]) {
    assert.ok(fs.lstatSync(directory).isDirectory(), '演示目录不能是链接')
    assert.equal(fs.realpathSync(directory), directory)
  }
  const file = path.join(home, 'settings.json')
  assert.ok(fs.lstatSync(file).isFile(), '演示配置必须是本地文件')
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.ok(settings.projects?.some(item => item.id === projectId && item.folders?.length === 1 && path.resolve(item.folders[0]) === workspace), '未找到相同的专用演示项目')
}
const samples = [
  ['Word 原件预览样本.docx', docx(false)],
  ['PPT 原件预览样本.pptx', pptx(4)],
  ['Excel 原件预览样本.xlsx', xlsx()],
]
for (const [name, bytes] of samples) {
  assert.equal(bytes.readUInt32LE(), 0x04034b50)
  if (workspace) {
    const stat = fs.lstatSync(path.join(workspace, name), { throwIfNoEntry: false })
    assert.ok(!stat || stat.isFile(), '同名样本不能是目录或链接')
  }
}
if (args.includes('--check')) {
  console.log(`18787 preflight OK: fixed loopback port, rollback digest, ${samples.length} synthetic samples, reuse=${Boolean(home)}`)
} else {
  if (!home) {
    home = fs.mkdtempSync(path.join(scratch, 'dsh-word-18787-demo-'))
    workspace = path.join(home, 'workspace')
    fs.mkdirSync(workspace)
    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({
      workspacePath: workspace, recentWorkspacePath: workspace,
      projects: [{ id: projectId, name: 'Word 原件预览', folders: [workspace] }],
      currentProjectId: projectId,
      baseURL: 'http://127.0.0.1:18787/no-model', model: 'preview-only', apiKey: 'fixture', permissionMode: 'workspace'
    }))
  }
  for (const [name, bytes] of samples) {
    const file = path.join(workspace, name)
    try { fs.writeFileSync(file, bytes, { flag: 'wx' }) }
    catch (error) {
      if (error.code !== 'EEXIST' || !fs.lstatSync(file).isFile()) throw error
    }
  }
  delete process.env.DSH_DOCUMENT_PREVIEW_TRIAL
  Object.assign(process.env, { HOST: '127.0.0.1', PORT: '18787', PORT_MAX_ATTEMPTS: '-1', AGENT_HOME: home, WORKSPACE_PATH: workspace, DSH_DESKTOP_LOCAL_LINK: '0' })
  require('../server/index.js')
}
