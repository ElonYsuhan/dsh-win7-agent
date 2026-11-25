'use strict'

// HESYN 能力网关客户端冒烟：校验发现、调用字段与轮询，不连接真实宿主。
const assert = require('assert')
const http = require('http')
const { HesynHostApi, normalizeHostApi } = require('../src/main/service/hesyn-host-api')

async function main() {
  const calls = []
  let operation = null
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/api/v1/host/capabilities') {
      assert.strictEqual(url.searchParams.get('sessionId'), 'session-1')
      assert.strictEqual(url.searchParams.get('projectId'), 'project-1')
      assert.strictEqual(url.searchParams.get('token'), 'token-12345678')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ capabilities: [{ id: 'scene.read', hostName: 'scene_read' }] }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/host/sessions/session-1/operations') {
      let body = ''
      req.on('data', chunk => { body += chunk })
      req.on('end', () => {
        const parsed = JSON.parse(body)
        calls.push(parsed)
        operation = parsed.operationId
        assert.strictEqual(parsed.capabilityId, 'scene.read')
        assert.strictEqual(parsed.confirmed, true)
        res.writeHead(202, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ operationId: parsed.operationId, status: 'running' }))
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/host/operations/' + operation) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ operationId: operation, status: 'succeeded', receipt: { revision: 3 } }))
      return
    }
    res.writeHead(404); res.end('{}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = 'http://127.0.0.1:' + server.address().port
  const config = normalizeHostApi({ baseUrl, sessionId: 'session-1', projectId: 'project-1', token: 'token-12345678' })
  assert(config, 'valid hostApi must normalize')
  assert.strictEqual(normalizeHostApi({ baseUrl: 'ftp://x', sessionId: 's', projectId: 'p', token: '12345678' }), null)
  assert.strictEqual(normalizeHostApi({ baseUrl, sessionId: '../x', projectId: 'p', token: '12345678' }), null)
  const api = new HesynHostApi(config, { pollMs: 5 })
  const capabilities = await api.capabilities()
  assert.strictEqual(capabilities.capabilities[0].hostName, 'scene_read')
  const result = await api.call('scene.read', { limit: 1 }, { confirmed: true, instructionId: 'i-1' })
  assert.strictEqual(result.status, 'succeeded')
  assert.strictEqual(calls.length, 1)
  assert.strictEqual(calls[0].instructionId, 'i-1')
  assert.match(calls[0].operationId, /^[a-f0-9]{24}$/)
  console.log('PASS HESYN host capability client: discovery, operation body, polling and credential validation')
  await new Promise(resolve => server.close(resolve))
}

main().catch(error => { console.error(error); process.exitCode = 1 })
