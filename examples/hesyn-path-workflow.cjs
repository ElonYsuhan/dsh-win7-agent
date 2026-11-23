'use strict'

const { validate } = require('../src/main/contracts/workflows')

function buildPathWorkflow(entityId, host = 'host', solvedRoute) {
  if (!/^[\w.-]{1,128}$/.test(entityId || '')) throw Error('请输入测试场景中的实体 ID')
  if (!/^[a-zA-Z0-9_-]{1,24}$/.test(host)) throw Error('宿主 ID 无效')
  const points = solvedRoute?.points ?? [
    { lon: -27.000, lat: -18.000, alt: 500 },
    { lon: -26.995, lat: -17.998, alt: 520 },
    { lon: -26.990, lat: -17.994, alt: 500 }
  ]
  if (!Array.isArray(points) || points.length < 2 || points.length > 32 ||
      points.some(point => !Number.isFinite(point?.lon) || Math.abs(point.lon) > 180 ||
        !Number.isFinite(point.lat) || Math.abs(point.lat) > 90 || !Number.isFinite(point.alt)))
    throw Error('求解结果的航点坐标无效')
  const preview = points.map(({ lon, lat, alt }, i) =>
    `${i + 1}. ${solvedRoute?.waypoints?.[i] ?? ''} ${lon}°, ${lat}°, ${alt} 米`).join('\n')
  const tool = (id, title, capabilityId, input, permission) => ({
    id, title, type: 'tool',
    tool: { name: `host__${host}__hesyn_call`, arguments: { capabilityId, input }, permission }
  })
  const nodes = [
    { id: 'start', type: 'start', title: '开始', text: solvedRoute ? '虚构民用航路求解结果' : '固定虚构航点演示' },
    { id: 'preview', type: 'human', title: '预览并确认', interaction: { version: 1, type: 'approve' },
      processing: { version: 1, blocks: [{ type: 'instructions', title: '将写入的航点',
        text: `测试实体 ${entityId}\n${solvedRoute ? '总距离 ' + solvedRoute.distanceKm + ' km\n' : ''}坐标顺序为经度、纬度、高度。\n${preview}` }] } },
    tool('write', '写入路径动画', 'animation.preset.add', { kind: 'path', target: entityId, points, durationUs: 6000000 }, 'workspace'),
    tool('read', '回读实体动画', 'animation.get', { targetEntityId: entityId, includeFrame: false, limit: 50 }, 'workspace'),
    { id: 'end', type: 'end', title: '完成', deliverable: { format: 'json', name: '路径动画回读' } }
  ]
  return validate({ version: 2, editor: 'steps', name: '固定航点动画验证', nodes,
    edges: nodes.slice(1).map((node, index) => ({ from: nodes[index].id, to: node.id, slot: 0, outputSlot: 0 })) })
}

function buildCivilianMcpWorkflow(entityId, host = 'hesyn') {
  const graph = buildPathWorkflow(entityId, host)
  const [start, preview, write, read, end] = graph.nodes
  const number = { type: 'number' }
  const string = { type: 'string', minLength: 1 }
  const object = (properties, additionalProperties = false) => ({
    type: 'object', properties, required: Object.keys(properties), additionalProperties
  })
  const receipt = result => object({ status: { type: 'string', enum: ['succeeded', 'replayed'] }, result }, true)
  const solve = {
    id: 'solve', title: '求解虚构民用航路', type: 'tool',
    tool: { name: 'mcp__civilian__solve_civilian_fixture_route', permission: 'readonly',
      arguments: { origin: '晨湾', destination: '青屿', maxLegKm: 21 } },
    outputSchema: object({
      waypoints: { type: 'array', items: string, minItems: 2, maxItems: 32 },
      distanceKm: number,
      maxLegKm: number,
      points: { type: 'array', minItems: 2, maxItems: 32, items: object({
        lon: { ...number, minimum: -180, maximum: 180 },
        lat: { ...number, minimum: -90, maximum: 90 }, alt: number
      }) }
    })
  }
  start.text = '从隔离 MCP 航段网络求解，再经人工确认绘制'
  preview.processing = { version: 1, blocks: [
    { type: 'instructions', title: '预览民用航路', text: '核对航点顺序、坐标及距离后批准绘制。' },
    { type: 'reference', source: 'input' }
  ] }
  write.bindings = { points: { nodeId: 'solve', path: 'points' } }
  write.tool.arguments.input.points = '{{bound:points}}'
  write.outputSchema = receipt(object({ animationRevision: string, trackId: string, clipId: string }, true))
  const save = {
    id: 'save', title: '保存动画工程', type: 'tool',
    bindings: { revision: { nodeId: 'write', path: 'result.animationRevision' } },
    tool: { name: write.tool.name, permission: 'workspace', arguments: {
      capabilityId: 'animation.project.save', input: { expectedAnimationRevision: '{{bound:revision}}' }
    } },
    outputSchema: receipt(object({ saved: { type: 'boolean', enum: [true] } }, true))
  }
  read.bindings = { trackId: { nodeId: 'write', path: 'result.trackId' } }
  read.tool.arguments.input.trackIds = ['{{bound:trackId}}']
  read.outputSchema = receipt(object({}, true))
  const nodes = [start, solve, preview, write, save, read, end]
  return validate({ version: 2, editor: 'steps', name: '民用航路绘制验证', nodes,
    edges: nodes.slice(1).map((node, index) => ({ from: nodes[index].id, to: node.id, slot: 0, outputSlot: 0 })) })
}

if (require.main === module) {
  const [entityId, host] = process.argv.slice(2).filter(arg => arg !== '--mcp')
  // Register civilian-route-mcp.cjs as a read-only stdio server named "civilian".
  const build = process.argv.includes('--mcp') ? buildCivilianMcpWorkflow : buildPathWorkflow
  process.stdout.write(JSON.stringify(build(entityId, host), null, 2) + '\n')
}

module.exports = { buildPathWorkflow, buildCivilianMcpWorkflow }
