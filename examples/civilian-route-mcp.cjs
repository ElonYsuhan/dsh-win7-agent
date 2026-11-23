'use strict'

const readline = require('node:readline')
const { solveRoute } = require('./civilian-route-workflow.cjs')

const tool = {
  name: 'solve_civilian_fixture_route',
  description: '从固定虚构民用航段网络中寻找满足单段距离限制的最短路径。',
  inputSchema: {
    type: 'object',
    properties: { origin: { type: 'string' }, destination: { type: 'string' },
      maxLegKm: { type: 'number', exclusiveMinimum: 0 } },
    required: ['origin', 'destination', 'maxLegKm'],
    additionalProperties: false
  }
}
const coordinates = {
  晨湾: { lon: -27, lat: -18, alt: 500 },
  浅滩: { lon: -26.96, lat: -17.98, alt: 500 },
  云桥: { lon: -26.86, lat: -17.93, alt: 520 },
  松湾: { lon: -26.89, lat: -17.77, alt: 510 },
  青屿: { lon: -26.71, lat: -17.85, alt: 500 }
}

function serve() {
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  let phase = 'new'
  const reply = (id, payload) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n')
  lines.on('line', line => {
    let message
    try { message = JSON.parse(line) } catch {
      return reply(null, { error: { code: -32700, message: 'Parse error' } })
    }
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string')
      return reply(message?.id ?? null, { error: { code: -32600, message: 'Invalid request' } })
    const { id, method, params } = message
    if (method === 'notifications/initialized' && id === undefined && phase === 'initializing') phase = 'ready'
    if (id === undefined) return
    if (method === 'initialize' && phase === 'new') {
      phase = 'initializing'
      return reply(id, { result: { protocolVersion: '2025-11-25',
        capabilities: { tools: {} }, serverInfo: { name: 'civilian-route-fixture', version: '1.0.0' } } })
    }
    if (phase !== 'ready') return reply(id, { error: { code: -32002, message: 'Server not initialized' } })
    if (method === 'tools/list') return reply(id, { result: { tools: [tool] } })
    if (method === 'tools/call' && params?.name === tool.name) {
      try {
        const args = params.arguments
        if (!args || Object.keys(args).some(key => !tool.inputSchema.required.includes(key)))
          throw Error('航路参数无效')
        const route = solveRoute(args.origin, args.destination, args.maxLegKm)
        const result = { ...route, points: route.waypoints.map(name => coordinates[name]) }
        return reply(id, { result: { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result } })
      } catch (error) {
        return reply(id, { result: { content: [{ type: 'text', text: error.message }], isError: true } })
      }
    }
    return reply(id, { error: { code: -32601, message: 'Method not found' } })
  })
}

if (require.main === module) serve()
