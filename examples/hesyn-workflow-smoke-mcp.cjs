'use strict'

// Local smoke connector for the HESYN navigation and read workflow.
const { randomUUID } = require('node:crypto')
const { createInterface } = require('node:readline')
const http = require('node:http')
const base = 'http://127.0.0.1:3010/api/v1/host'
const description = {
  name: 'inspect_scene',
  description: '按场景名称查找项目，按需切换到场景构建并读取标绘状态。',
  inputSchema: {
    type: 'object',
    properties: {
      projectName: { type: 'string', minLength: 1, maxLength: 100 },
      sessionId: { type: 'string', minLength: 1, maxLength: 128 }
    },
    required: ['projectName'], additionalProperties: false
  }
}

async function inspectScene(projectName, sessionId) {
  const name = typeof projectName === 'string' ? projectName.trim() : ''
  if (!name || name.length > 100) throw Error('请填写 1 至 100 个字符的场景名称')
  async function request(route, token, body) {
    return new Promise((resolve, reject) => {
      const req = http.request(base + route, {
        method: body ? 'POST' : 'GET',
        headers: token ? { authorization: 'Bearer ' + token, 'content-type': 'application/json' } : {}
      }, response => {
        let bytes = 0
        const chunks = []
        response.on('data', chunk => {
          bytes += chunk.length
          if (bytes > 4 * 1024 * 1024) req.destroy(Error('HESYN 响应过大'))
          else chunks.push(chunk)
        })
        response.on('error', reject)
        response.on('end', () => {
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString())
            if (response.statusCode < 200 || response.statusCode >= 300) throw Error('HESYN HTTP ' + response.statusCode + ' ' + (data.code || data.message || ''))
            resolve(data)
          } catch (error) { reject(error) }
        })
      })
      req.on('error', reject)
      req.setTimeout(5000, () => req.destroy(Error('HESYN HTTP 请求超时')))
      req.end(body ? JSON.stringify(body) : undefined)
    })
  }
  const share = await request('/share')
  if (!share.token) throw Error('本地 HESYN 分享授权未开启')
  const get = route => request(route, share.token)
  let windows = []
  for (let attempt = 0; attempt < 10; attempt++) {
    windows = (await get('/sessions')).filter(window =>
      window.online && (!sessionId || window.sessionId === sessionId))
    if (windows.length) break
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  if (!windows.length) throw Error('没有获授权的在线 HESYN 窗口。请打开本机 HESYN 数据中心（端口 5180），待窗口上线再重试。')
  const dataWindows = windows.filter(window => window.page?.kind === 'data' && window.page.ready)
  const candidates = dataWindows.length === 1 ? dataWindows : windows
  if (candidates.length !== 1) throw Error('存在多个候选 HESYN 窗口。只保留一个数据中心窗口，或在节点参数中指定 sessionId。')
  const session = encodeURIComponent(candidates[0].sessionId)
  const discover = () => get('/capabilities?sessionId=' + session)
  async function invoke(catalog, capabilityId, input) {
    const operationId = randomUUID()
    await request('/sessions/' + session + '/operations', share.token, {
      target: catalog.target, operationId, capabilityId, input
    })
    for (let attempt = 0; attempt < 30; attempt++) {
      const receipt = await get('/operations/' + operationId)
      if (receipt.status === 'succeeded') return receipt
      if (!['queued', 'running'].includes(receipt.status)) {
        throw Error(capabilityId + ' ' + receipt.status + ' ' + (receipt.error?.message || receipt.result?.error?.message || '') + ' ' + operationId)
      }
      await new Promise(resolve => setTimeout(resolve, 180))
    }
    throw Error('等待回执超时：' + operationId)
  }
  let catalog = await discover()
  const pageBefore = catalog.page?.kind
  if (!catalog.capabilities.some(cap => cap.id === 'project.list' && cap.available)) throw Error('当前窗口无法查询项目列表')
  const list = (await invoke(catalog, 'project.list', {})).result?.result
  if (!Array.isArray(list)) throw Error('HESYN 未返回可识别的项目列表')
  const matches = list.filter(project => project.name?.trim() === name)
  if (matches.length !== 1) throw Error(matches.length ? '存在多个同名场景：' + name : '找不到场景：' + name)
  const projectId = matches[0].id
  if (!projectId) throw Error('场景缺少项目 ID')
  catalog = await discover()
  const ready = () => catalog.target.projectId === projectId &&
    catalog.capabilities.some(cap => cap.id === 'scene.spatial.get' && cap.available)
  let navigationId = null
  if (!ready()) {
    if (!catalog.howToCall?.navigate) throw Error('当前窗口未开放 app.navigate')
    navigationId = (await invoke(catalog, 'app.navigate', { destination: 'scene', projectId })).operationId
    for (let attempt = 0; attempt < 35; attempt++) {
      catalog = await discover()
      if (ready()) break
      await new Promise(resolve => setTimeout(resolve, 220))
    }
  }
  if (!ready()) throw Error('指定项目的标绘能力尚未就绪')
  const read = await invoke(catalog, 'scene.spatial.get', {})
  return {
    projectName: name, projectId, pageBefore, pageAfter: catalog.page?.kind, navigationId,
    readOperationId: read.operationId, status: read.status,
    annotationCount: read.result?.result?.items?.length ?? null
  }
}

createInterface({ input: process.stdin }).on('line', async line => {
  let message
  try { message = JSON.parse(line) } catch { return }
  const { id, method, params } = message
  if (id === undefined) return
  try {
    let result
    if (method === 'initialize') {
      result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'hesyn-workflow-smoke', version: '1.0.0' } }
    } else if (method === 'tools/list') {
      result = { tools: [description] }
    } else if (method === 'tools/call' && params?.name === description.name) {
      result = { content: [{ type: 'text', text: JSON.stringify(await inspectScene(params.arguments.projectName, params.arguments.sessionId)) }] }
    } else {
      throw Error('不支持的 MCP 请求')
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
  } catch (error) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: error.message } }) + '\n')
  }
})
