'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const { Agent } = require('../src/main/agent/agent')
const { AgentPool } = require('../src/main/agent/agent-pool')

const not = (value) => value ? false : true

async function main() {
  const seen = []
  let startedWaiting
  const waiting = new Promise(resolve => { startedWaiting = resolve })
  const server = http.createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => { body += chunk.toString() })
    request.on('end', () => {
      const payload = JSON.parse(body || '{}')
      seen.push(payload.messages || [])
      if ((payload.messages || []).some(message => message.role === 'user' && message.content === 'wait for cancellation')) {
        startedWaiting()
        response.on('close', () => response.end())
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'ok' } }] }) + '\n\n')
      response.write('data: [DONE]\n\n')
      response.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-session-iso-'))
  const settings = {
    data: {
      baseURL: 'http://127.0.0.1:' + server.address().port + '/v1',
      apiKey: 'x',
      model: 'mock',
      temperature: 0,
      maxIterations: 3,
      approveWrites: false,
      approveCommands: false
    },
    update: () => undefined,
    workspacePath: root
  }
  const agent = new Agent(settings, () => undefined, async () => true, path.join(root, 'sessions'))
  agent.workspaceRoot = root
  await agent.run('first message', [])
  await agent.run('second message', [])
  const remoteDir = path.join(root, 'remote-session')
  const remote = new Agent(settings, () => undefined, async () => false, remoteDir)
  remote.workspaceRoot = root
  remote.serviceBinding = { id: 'remote', userId: 'user', hostId: 'host' }
  remote.serviceToolPolicy = () => false
  await remote.run('remote message', [])
  if (fs.existsSync(remoteDir)) throw new Error('remote conversation persisted to disk')
  remote.service('sessions').clear(remote)
  if (remote.service('sessions').load(remote).sequence !== 0) throw new Error('remote session was not cleared')
  await remote.dispose()
  const desktopEvents = [], leftEvents = [], rightEvents = [], approvals = []
  const pool = new AgentPool({ settings, pluginHost: agent.plugins, sessionRoot: path.join(root, 'pool'), emit: event => desktopEvents.push(event) })
  const left = pool.createIngress({ emit: event => leftEvents.push(event), approve: (_request, id) => { approvals.push('left:' + id); return true } })
  const right = pool.createIngress({ emit: event => rightEvents.push(event), approve: (_request, id) => { approvals.push('right:' + id); return false } })
  const leftWorker = left.acquire('same', { id: 'same', hostId: 'left', userId: 'u1' })
  const rightWorker = right.acquire('same', { id: 'same', hostId: 'right', userId: 'u2' })
  const desktopWorker = pool.acquire('same')
  if (leftWorker === rightWorker || leftWorker === desktopWorker || leftWorker.sessionId === rightWorker.sessionId) throw new Error('ingress session collision')
  if (!await leftWorker.approve({}) || await rightWorker.approve({})) throw new Error('ingress approval crossed')
  if (approvals.join(',') !== 'left:same,right:same') throw new Error('ingress approval routed incorrectly')
  await Promise.all([
    left.run('same', 'left message', [], undefined, null, undefined, undefined, undefined, undefined, root),
    right.run('same', 'right message', [], undefined, null, undefined, undefined, undefined, undefined, root)
  ])
  if (!leftEvents.length || !rightEvents.length || desktopEvents.length || leftEvents.some(event => event.sessionId !== 'same') || rightEvents.some(event => event.sessionId !== 'same')) throw new Error('ingress events crossed')
  await pool.releaseWorker(leftWorker.sessionId)
  const restored = left.acquire('same')
  if (restored === leftWorker || restored.serviceBinding.hostId !== 'left') throw new Error('ingress binding lost after eviction')
  if (await restored.approve({}) !== true) throw new Error('ingress approval lost after eviction')
  const pending = left.run('same', 'wait for cancellation', [], undefined, null, undefined, undefined, undefined, undefined, root)
  await waiting
  await left.close()
  await pending
  if (rightWorker.disposed || desktopWorker.disposed || pool.acquire('same') !== desktopWorker) throw new Error('ingress close disposed shared workers')
  await right.close()
  await pool.dispose()
  await agent.dispose()
  server.close()
  fs.rmSync(root, { recursive: true, force: true })
  const second = seen[1] || []
  const leaked = second.some((message) => message.role === 'user' && message.content === 'first message')
  console.log('requests', seen.length)
  console.log('second includes first:', leaked)
  if (leaked) throw new Error('session context leaked')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
