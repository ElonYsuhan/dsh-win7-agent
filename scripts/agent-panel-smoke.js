'use strict'

// AgentPanel 组件入口、CORS、面板票据与宿主存储契约的 Node 定向检查。
// 不启动模型、不执行工具；浏览器挂载与 IndexedDB 恢复由 agent-panel-browser-smoke 覆盖。

const assert = require('assert')
const crypto = require('crypto')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const { createService } = require('../service')
const { HostConnector } = require('../src/main/host-connector/client')
const { hash } = require('../src/main/service/repository')
const VERSION = require('../src/panel/manifest.json').version

function request(options) {
  return new Promise((resolve, reject) => {
    const raw = Buffer.isBuffer(options.body)
    const payload = options.body === undefined ? '' : raw ? options.body : JSON.stringify(options.body)
    const headers = Object.assign({}, options.headers || {})
    if (payload) { headers['content-type'] = raw ? 'application/octet-stream' : 'application/json'; headers['content-length'] = Buffer.byteLength(payload) }
    const req = http.request({ hostname: '127.0.0.1', port: options.port, path: options.path, method: options.method || 'GET', headers }, res => {
      const chunks = []
      res.on('data', chunk => { chunks.push(chunk) })
      res.on('end', () => {
        // 按字节拼接后再解码，避免多字节字符正好跨 chunk 时被截断成替换字符。
        const bytes = Buffer.concat(chunks)
        const text = bytes.toString('utf8')
        resolve({ status: res.statusCode, headers: res.headers, bytes, text, body: text && /^application\/json/.test(res.headers['content-type'] || '') ? JSON.parse(text) : null })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

async function main() {
  require('./build-agent-panel').run(true)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-panel-test-'))
  const hostHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-panel-host-'))
  const userToken = 'u'.repeat(32), hostToken = 'h'.repeat(32)
  const panelOrigin = 'http://127.0.0.1:18888'
  let service, connector, ragflow
  const config = {
    publicOrigin: 'http://127.0.0.1:0',
    host: '127.0.0.1',
    port: 0,
    panelOrigins: [panelOrigin, 'http://127.0.0.1:5191', 'http://localhost:5191', 'http://127.0.0.1:5180', 'http://localhost:5180'],
    allowPanelSettings: true,
    users: [{ id: 'user', tokenHash: hash(userToken), hosts: ['host'] }],
    hosts: [{ id: 'host', tokenHash: hash(hostToken), users: ['user'], tools: {} }]
  }
  try {
    const ragflowKey = 'ragflow-' + 'r'.repeat(28)
    ragflow = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.headers.authorization !== 'Bearer ' + ragflowKey) {
        res.writeHead(401); res.end('{}'); return
      }
      if (req.method === 'GET' && req.url.startsWith('/api/v1/datasets?')) {
        res.end(JSON.stringify({ code: 0, data: [{ id: 'handbook', name: '员工手册' }] })); return
      }
      if (req.method === 'POST' && req.url === '/api/v1/retrieval') {
        const chunks = []
        req.on('data', chunk => chunks.push(chunk))
        req.on('end', () => {
          const input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          assert.deepStrictEqual(input.dataset_ids, ['handbook'])
          assert.equal(input.question, '会议室如何预订')
          res.end(JSON.stringify({ code: 0, data: { chunks: [{ id: 'a1', document_keyword: 'handbook.md', content: '在日历中选择会议室。' }] } }))
        })
        return
      }
      res.writeHead(404); res.end('{}')
    })
    await new Promise(resolve => ragflow.listen(0, '127.0.0.1', resolve))
    config.ragflowOrigin = 'http://127.0.0.1:' + ragflow.address().port
    service = await createService({ home, config })
    const port = service.server.address().port
    config.publicOrigin = 'http://127.0.0.1:' + port
    const panelPath = '/panel/' + VERSION + '/agent-panel.js'

    const served = await request({ port, path: panelPath, headers: { origin: panelOrigin } })
    assert.equal(served.status, 200)
    assert.equal(served.headers['access-control-allow-origin'], panelOrigin)
    assert(/immutable/.test(served.headers['cache-control']))
    const manifest = await request({ port, path: '/panel/' + VERSION + '/manifest.json', headers: { origin: panelOrigin } })
    assert.equal(manifest.status, 200)
    const entry = manifest.body.files.find(file => file.path === 'agent-panel.js')
    assert.equal(crypto.createHash('sha256').update(served.text).digest('hex'), entry.sha256)
    assert.deepStrictEqual(manifest.body.dependencies, [])
    assert.match(served.headers['content-type'], /javascript/)
    assert.match(manifest.headers['content-type'], /json/)
    const storage = await request({ port, path: '/panel/' + VERSION + '/host-storage.js', headers: { origin: panelOrigin } })
    assert.equal(storage.status, 200)
    assert.match(storage.headers['content-type'], /javascript/)
    assert.equal(crypto.createHash('sha256').update(storage.text).digest('hex'), manifest.body.files.find(file => file.path === 'host-storage.js').sha256)
    const missing = await request({ port, path: '/panel/' + VERSION + '/missing.js' })
    assert.equal(missing.status, 404)
    assert(!/^text\/html/.test(missing.headers['content-type'] || ''), 'missing asset must not return HTML')
    assert(!served.text.includes('indexedDB'), '组件不得自行创建浏览器数据库')
    assert(!served.text.includes('iframe'), '组件不得使用 iframe')

    for (const origin of ['http://127.0.0.1:5191', 'http://localhost:5191', 'http://127.0.0.1:5180', 'http://localhost:5180']) {
      const response = await request({ port, path: panelPath, headers: { origin } })
      assert.equal(response.status, 200)
      assert.equal(response.headers['access-control-allow-origin'], origin)
    }
    assert.equal((await request({ port, path: panelPath, headers: { origin: 'http://127.0.0.1:19999' } })).status, 403)
    const preflight = await request({ port, path: '/api/v1/sessions/00000000-0000-4000-8000-000000000000/events', method: 'OPTIONS', headers: { origin: panelOrigin, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' } })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers['access-control-allow-origin'], panelOrigin)
    assert(/authorization/.test(preflight.headers['access-control-allow-headers']))
    assert(/PUT/.test(preflight.headers['access-control-allow-methods']))
    assert.equal((await request({ port, path: '/api/v1/sessions/00000000-0000-4000-8000-000000000000/events', method: 'OPTIONS', headers: { origin: 'http://evil.example' } })).status, 403)

    connector = new HostConnector({ url: config.publicOrigin, token: hostToken, home: hostHome, allowLoopbackHttp: true, getContext: async () => ({}), tools: [] })
    await connector.start()
    const created = await request({ port, path: '/api/v1/sessions', method: 'POST', headers: { authorization: 'Bearer ' + userToken }, body: { hostId: 'host', requestId: 'panel_test_1' } })
    assert.equal(created.status, 201)
    const sessionId = created.body.sessionId
    const route = '/api/v1/sessions/' + sessionId

    const denied = await request({ port, path: route + '/panel-token', method: 'POST', headers: { origin: 'http://evil.example' }, body: { credential: created.body.launchCredential } })
    assert.equal(denied.status, 403)
    const token = await request({ port, path: route + '/panel-token', method: 'POST', headers: { origin: panelOrigin }, body: { credential: created.body.launchCredential } })
    assert.equal(token.status, 200)
    assert(token.body.token && token.body.expiresAt > Date.now())
    const replay = await request({ port, path: route + '/panel-token', method: 'POST', headers: { origin: panelOrigin }, body: { credential: created.body.launchCredential } })
    assert.equal(replay.status, 401, '面板票据必须单次使用')

    const bearer = { authorization: 'Bearer ' + token.body.token, origin: panelOrigin }
    const snapshot = await request({ port, path: route, headers: bearer })
    assert.equal(snapshot.status, 200)
    assert.equal(snapshot.body.sessionId, sessionId)
    assert.equal(snapshot.body.userId, 'user')
    assert.equal(snapshot.headers['access-control-allow-origin'], panelOrigin)
    assert(!Object.prototype.hasOwnProperty.call(snapshot.body, 'messages'))

    const connectRagflow = (origin, key, headers = bearer) =>
      request({ port, path: route + '/ragflow', method: 'POST', headers, body: { origin, key } })
    assert.equal((await connectRagflow(config.ragflowOrigin, ragflowKey, {})).status, 401)
    assert.equal((await connectRagflow('http://127.0.0.1:1', ragflowKey)).body.error, 'RAGFLOW_ORIGIN_NOT_ALLOWED')
    assert.equal((await connectRagflow(config.ragflowOrigin, 'ragflow-' + 'z'.repeat(28))).status, 403)
    const connected = await connectRagflow(config.ragflowOrigin, ragflowKey)
    assert.equal(connected.status, 200)
    assert.deepStrictEqual(connected.body.datasets, [{ id: 'handbook', name: '员工手册' }])
    const retrieve = service.plugins.tools.get('ragflow_retrieve')
    const ragflowService = service.plugins.requireService('ragflow')
    assert.equal(retrieve.permission, 'read')
    assert(ragflowService.permits(sessionId, retrieve))
    assert(!ragflowService.permits(crypto.randomUUID(), retrieve))
    const result = JSON.parse(await retrieve.execute({ query: '会议室如何预订', datasetIds: ['handbook'] }, { agent: { serviceBinding: { id: sessionId } } }))
    assert.equal(result.chunks[0].content, '在日历中选择会议室。')
    assert(!JSON.stringify(service.repo.data).includes(ragflowKey))
    console.log('PASS RAGFlow 会话接入、检索、鉴权与密钥隔离')

    const { createWord } = require('../src/main/mcp/documents/ooxml')
    const { writeZip } = require('../src/main/mcp/documents/zip')
    const { modelText, displayMessages } = require('../src/main/service/chat-attachments')
    const document = writeZip(createWord({ paragraphs: [{ text: 'Word正文仅交给模型' }], tables: [[['表格也可读取']]] }))
    const upload = await request({ port, path: route + '/attachments?name=' + encodeURIComponent('说明.docx'), method: 'POST', headers: bearer, body: document })
    assert.equal(upload.status, 201)
    const downloadPath = route + '/attachments/' + upload.body.id
    assert.equal((await request({ port, path: downloadPath })).status, 401)
    assert.deepStrictEqual((await request({ port, path: downloadPath, headers: bearer })).bytes, document)
    const visible = '整理附件\n\n[Agent 附件]\n' + JSON.stringify([upload.body])
    const model = await modelText(path.join(home, 'chat-attachments'), sessionId, visible)
    assert(model.includes('Word正文仅交给模型') && model.includes('表格也可读取'))
    assert.deepStrictEqual(displayMessages([{ role: 'user', content: model }]), [{ role: 'user', content: visible }])
    await assert.rejects(modelText(path.join(home, 'chat-attachments'), crypto.randomUUID(), visible), { message: 'ATTACHMENT_NOT_FOUND' })
    const scopedRead = service.plugins.tools.get('attachment_read')
    const textResult = JSON.parse(await scopedRead.execute({ id: upload.body.id }, { agent: { serviceBinding: service.repo.data.sessions[sessionId] } }))
    assert(textResult.text.includes('Word正文仅交给模型'))
    await assert.rejects(scopedRead.execute({ id: upload.body.id }, { agent: { serviceBinding: { id: sessionId } } }), { message: 'ATTACHMENT_SESSION_REQUIRED' })
    await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: route + '/events/stream', headers: bearer }, res => {
        assert.equal(res.statusCode, 200)
        res.once('data', () => {
          res.once('data', data => {
            assert.match(data.toString(), /data: changed/)
            res.destroy()
            resolve()
          })
          service.repo.event(sessionId, { type: 'status', text: 'stream wake' })
        })
      })
      req.on('error', reject)
      req.setTimeout(1000, () => req.destroy(Error('event stream did not wake')))
    })
    const beforePush = service.repo.events(sessionId, 0).at(-1).sequence
    await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: route + '/events/stream?mode=events&after=' + beforePush + '&epoch=' + snapshot.body.epoch, headers: bearer }, res => {
        try { assert.equal(res.statusCode, 200) } catch (error) { res.destroy(); reject(error); return }
        res.setEncoding('utf8')
        let pending = '', initialized = false
        res.on('data', chunk => {
          try {
            pending += chunk
            const end = pending.indexOf('\n\n')
            if (end < 0) return
            const frame = JSON.parse(pending.slice(6, end))
            pending = pending.slice(end + 2)
            if (!initialized) {
              assert.equal(frame.cursor, beforePush)
              assert.deepStrictEqual(frame.events, [])
              assert.equal(frame.snapshot.sessionId, sessionId)
              assert.deepStrictEqual(frame.approvals, [])
              initialized = true
              service.repo.event(sessionId, { type: 'status', text: '直接推送进度' })
              return
            }
            assert.equal(frame.cursor, beforePush + 1)
            assert.equal(frame.events[0].event.text, '直接推送进度')
            res.destroy()
            resolve()
          } catch (error) { res.destroy(); reject(error) }
        })
      })
      req.on('error', reject)
      req.setTimeout(3000, () => req.destroy(Error('live event stream did not deliver payload')))
    })
    console.log('PASS Word 上传、原件下载、解析隔离与会话推送')

    // A completed result must survive rolling-event eviction, within the same epoch only.
    const final = { type: 'finished', requestId: 'overflow-test', messages: [{ role: 'assistant', content: 'full checkpoint' }], memory: null }
    const completion = service.repo.event(sessionId, final)
    for (let i = 0; i < 601; i++) service.repo.event(sessionId, { type: 'status', text: 'transient ' + i })
    const overflow = await request({ port, path: route + '/events?after=0&epoch=' + snapshot.body.epoch, headers: bearer })
    assert.equal(overflow.body.gap, true)
    assert.equal(overflow.body.events.length, 0)
    assert.equal(overflow.body.checkpoint.sequence, completion.sequence)
    assert.equal(overflow.body.checkpoint.cursor, completion.sequence + 601)
    assert.deepStrictEqual(overflow.body.checkpoint.event, final)
    assert.equal((await request({ port, path: route + '/events?after=0&epoch=old', headers: bearer })).body.checkpoint, null)
    assert.equal((await request({ port, path: route + '/events?after=0&epoch=' + snapshot.body.epoch, headers: { authorization: 'Bearer ' + 'o'.repeat(32) } })).status, 401)
    const oversizedId = crypto.randomUUID(), oldLimit = service.repo.eventBufferMaxBytes
    service.repo.eventBufferMaxBytes = 256
    service.repo.event(oversizedId, final)
    const completeLargeResult = { ...final, messages: [{ role: 'assistant', content: 'x'.repeat(1024) }] }
    service.repo.event(oversizedId, completeLargeResult)
    const largeCheckpoint = service.repo.eventCheckpoint(oversizedId, 0, service.repo.epoch)
    assert.deepStrictEqual(largeCheckpoint.event, completeLargeResult, 'large final result must replace the old checkpoint without truncation')
    assert.equal(service.repo.events(oversizedId, 0).length, 0, 'progress ring remains bounded')
    assert(service.repo.eventGap(oversizedId, 0, service.repo.epoch), 'evicted progress requires recovery')
    assert.equal(service.repo.eventCheckpoint(oversizedId, largeCheckpoint.cursor, service.repo.epoch), null, 'acknowledged results must not repeat')
    service.repo.eventBufferMaxBytes = oldLimit
    assert(!fs.readFileSync(service.repo.file, 'utf8').includes('full checkpoint'), 'checkpoint must not persist')
    console.log('PASS checkpoint recovery: 601 evictions, epoch/auth isolation, exact large latest result and bounded progress ring')

    const crossOriginWrite = await request({ port, path: route + '/cancel', method: 'POST', headers: { authorization: 'Bearer ' + token.body.token, origin: 'http://evil.example' }, body: {} })
    assert.equal(crossOriginWrite.status, 403, '面板令牌的写请求必须来自已登记 Origin')
    assert.equal((await request({ port, path: route + '/cancel', method: 'POST', headers: bearer, body: {} })).status, 200)

    // 模型设置：面板令牌可读可写，但永不回显密钥，且写操作受 Origin 限制。
    const modelView = await request({ port, path: '/api/v1/settings/models', headers: bearer })
    assert.equal(modelView.status, 200)
    assert(Array.isArray(modelView.body.models) && modelView.body.models.length >= 1)
    assert(modelView.body.models.every(model => !Object.prototype.hasOwnProperty.call(model, 'apiKey')))
    const modelId = modelView.body.models[0].id
    const savedModels = await request({ port, path: '/api/v1/settings/models', method: 'PUT', headers: bearer, body: { models: modelView.body.models.map(model => ({ id: model.id, name: '本机模型', baseURL: 'http://127.0.0.1:11434/v1', model: 'qwen-test', apiKey: 'secret-test-key' })), currentModelId: modelId, maxIterations: 42 } })
    assert.equal(savedModels.status, 200)
    assert.equal(savedModels.body.maxIterations, 42)
    assert.equal(savedModels.body.models[0].name, '本机模型')
    assert.equal(savedModels.body.models[0].model, 'qwen-test')
    assert.equal(savedModels.body.models[0].hasApiKey, true)
    assert(!JSON.stringify(savedModels.body).includes('secret-test-key'), '模型接口不得回显密钥')
    assert.equal((await request({ port, path: '/api/v1/settings/models', method: 'PUT', headers: { authorization: 'Bearer ' + token.body.token, origin: 'http://evil.example' }, body: { maxIterations: 5 } })).status, 403)
    assert.equal((await request({ port, path: '/api/v1/settings/models', method: 'PUT', headers: bearer, body: { maxIterations: 0 } })).status, 400)

    const minted = await request({ port, path: route + '/tickets', method: 'POST', headers: { authorization: 'Bearer ' + userToken }, body: {} })
    assert.equal(minted.status, 200)
    assert(minted.body.credential)
    assert.equal((await request({ port, path: route + '/tickets', method: 'POST', headers: { authorization: 'Bearer ' + token.body.token }, body: {} })).status, 401, '面板令牌不能自行续发票据')

    const hostOptions = await request({ port, path: '/api/v1/hosts/self/results', method: 'POST', headers: { authorization: 'Bearer ' + hostToken }, body: { protocolVersion: 1, method: 'heartbeat' } })
    assert.equal(hostOptions.status, 200)

    const oldToken = token.body.token
    await service.close()
    config.port = port
    service = await createService({ home, config })
    for (let attempt = 0; attempt < 100 && !service.plugins.requireService('hostConnector').online('host'); attempt++) await new Promise(resolve => setTimeout(resolve, 50))
    const expired = await request({ port, path: route, headers: { authorization: 'Bearer ' + oldToken, origin: panelOrigin } })
    assert.equal(expired.status, 401, '服务重启后面板令牌必须失效')
    const fresh = await request({ port, path: route + '/panel-token', method: 'POST', headers: { origin: panelOrigin }, body: { credential: minted.body.credential } })
    assert.equal(fresh.status, 200)
    assert((await request({ port, path: route, headers: { authorization: 'Bearer ' + fresh.body.token, origin: panelOrigin } })).status, 200)

    console.log('AgentPanel 入口、CORS、票据与令牌检查通过（测试 Host）')
  } finally {
    if (connector) await connector.close()
    if (service) await service.close()
    if (ragflow) await new Promise(resolve => ragflow.close(resolve))
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(hostHome, { recursive: true, force: true })
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
