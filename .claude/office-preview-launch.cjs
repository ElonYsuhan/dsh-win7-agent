'use strict'
const fs = require('fs'), path = require('path'), http = require('http'), os = require('os')
const root = path.resolve(__dirname, '..')
const scratch = path.resolve(process.env.LOCALAPPDATA || os.tmpdir(), process.platform === 'win32' ? '../LocalLow' : '.')
const home = fs.mkdtempSync(path.join(scratch, 'agent-office-ui-'))
const workspace = path.join(home, '文档工作区')
const files = ['社区夜读试点-样章.docx', '社区夜读试点-样片.pptx']
fs.mkdirSync(workspace)
for (const file of files) fs.copyFileSync(path.join(root, 'release/validation/office-pilot.Jdtnk6sU', file), path.join(workspace, file))
fs.writeFileSync(path.join(workspace, '版式验收.pdf'), require('../scripts/office-layout-pdf-smoke').twoPagePdf())
const { docBytes, pptBytes } = require('../scripts/office-preview-smoke').embeddedFixtures()
fs.writeFileSync(path.join(workspace, '图文验收.docx'), docBytes)
fs.writeFileSync(path.join(workspace, '图文验收.pptx'), pptBytes)
const fixture = http.createServer((req, res) => {
  let body = ''
  req.on('data', chunk => { body += chunk })
  req.on('end', () => {
    try {
      const value = JSON.parse(body)
      const tools = value.messages.filter(message => message.role === 'tool')
      const delta = tools.length === 0 ? { tool_calls: [{ index: 0, id: 'office_preview_output', type: 'function', function: {
        name: 'publish_files', arguments: JSON.stringify({ paths: files })
      } }] } : { content: '已交付。旧消息样例：`社区夜读试点-样章.docx`。' }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: tools.length ? 'stop' : 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n')
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: error.message } }))
    }
  })
})
fixture.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ workspacePath: workspace,
    recentWorkspacePath: workspace, projects: [{ id: 'office-preview-project', name: '文档交付验收', folders: [workspace] }],
    currentProjectId: 'office-preview-project', baseURL: 'http://127.0.0.1:' + fixture.address().port + '/v1',
    model: 'office-preview-fixture', apiKey: 'fixture', permissionMode: 'workspace' }))
  Object.assign(process.env, { HOST: '127.0.0.1', PORT: '18789', PORT_MAX_ATTEMPTS: '1', AGENT_HOME: home,
    WORKSPACE_PATH: workspace, DSH_DESKTOP_LOCAL_LINK: '0' })
  console.log('Office preview scratch directory: ' + home)
  require(path.join(root, 'server/index.js'))
})
process.on('SIGTERM', () => fixture.close())
process.on('SIGINT', () => fixture.close())
