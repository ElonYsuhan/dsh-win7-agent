'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

// Fictional civilian corridor network. Distances are fixture values in kilometres.
const corridors = [
  { from: '晨湾', to: '浅滩', km: 5, closed: true },
  { from: '浅滩', to: '青屿', km: 5 },
  { from: '晨湾', to: '云桥', km: 18 },
  { from: '云桥', to: '青屿', km: 19 },
  { from: '晨湾', to: '松湾', km: 28 },
  { from: '松湾', to: '青屿', km: 22 },
  { from: '云桥', to: '松湾', km: 20 }
]

function solveRoute(origin, destination, maxLegKm) {
  const points = new Set(corridors.flatMap(({ from, to }) => [from, to]))
  if (!points.has(origin) || !points.has(destination) || origin === destination ||
      !Number.isFinite(maxLegKm) || maxLegKm <= 0) throw Error('航路输入无效')
  const distances = new Map([[origin, 0]])
  const previous = new Map()
  while (points.size) {
    let current
    let distance = Infinity
    for (const point of points) {
      const candidate = distances.get(point) ?? Infinity
      if (candidate < distance) {
        current = point
        distance = candidate
      }
    }
    if (current === undefined) break
    if (current === destination) {
      const waypoints = [current]
      while (current !== origin) {
        current = previous.get(current)
        waypoints.unshift(current)
      }
      return { waypoints, distanceKm: distance, maxLegKm }
    }
    points.delete(current)
    for (const leg of corridors) {
      if (leg.from !== current || !points.has(leg.to) || leg.closed || leg.km > maxLegKm) continue
      const candidate = distance + leg.km
      if (candidate < (distances.get(leg.to) ?? Infinity)) {
        distances.set(leg.to, candidate)
        previous.set(leg.to, current)
      }
    }
  }
  throw Error('没有满足航段开放和单段距离限制的航路')
}

async function main() {
  const { Settings } = require('../src/main/agent/settings')
  const { PluginHost } = require('../src/main/plugins/plugin-host')
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-civilian-route-'))
  const settings = new Settings(home)
  settings.update({ workspacePath: home })
  const host = new PluginHost({ workspaceRoot: home, settings })
  const routeFile = path.join(home, 'approved-route.json')
  try {
    assert.throws(() => solveRoute('晨湾', '青屿', 17), /没有满足/)
    assert.deepEqual(solveRoute('晨湾', '青屿', 35).waypoints, ['晨湾', '云桥', '青屿'])
    host.loadBuiltins()
    await host.ready()
    const tools = host.get('tools')
    const register = (name, permission, execute) => tools.register({
      name, permission, execute, description: '隔离民用航路验证', plugin: 'example', parameters: { type: 'object' }
    })
    register('civilian_demo_solve', 'read', ({ origin, destination, maxLegKm }) =>
      JSON.stringify(solveRoute(origin, destination, maxLegKm)))
    register('civilian_demo_write', 'write', ({ plan }) => {
      const approved = JSON.parse(plan)
      fs.writeFileSync(routeFile, JSON.stringify(approved), { flag: 'wx' })
      return JSON.stringify({ saved: true })
    })
    register('civilian_demo_read', 'read', () => fs.readFileSync(routeFile, 'utf8'))
    const tool = (id, name, args, permission = 'readonly') => ({
      id, title: id, type: 'tool', tool: { name, arguments: args, permission }
    })
    const workflows = host.get('workflows')
    const draft = workflows.save({
      version: 2,
      name: '隔离民用航路验证',
      nodes: [
        { id: 'start', type: 'start' },
        tool('solve', 'civilian_demo_solve', { origin: '晨湾', destination: '青屿', maxLegKm: 21 }),
        { id: 'preview', type: 'human', title: '预览并确认民用航路',
          interaction: { version: 1, type: 'approve' },
          processing: { version: 1, blocks: [{ type: 'reference', source: 'input' }] } },
        tool('write', 'civilian_demo_write', { plan: '{{input1}}' }, 'workspace'),
        tool('read', 'civilian_demo_read', {}),
        { id: 'end', type: 'end', deliverable: { format: 'json', name: '民用航路回读' } }
      ],
      edges: [
        { from: 'start', to: 'solve' }, { from: 'solve', to: 'preview' },
        { from: 'solve', to: 'write', slot: 0 }, { from: 'preview', to: 'write', slot: 1 },
        { from: 'write', to: 'read' }, { from: 'read', to: 'end' }
      ]
    })
    const run = workflows.run({ id: draft.id, confirmed: true })
    async function waitFor(status) {
      for (let attempt = 0; attempt < 200; attempt++) {
        const detail = workflows.detail({ id: run.id })
        if (detail.status === status) return detail
        if (detail.status === 'failed') throw Error(JSON.stringify(detail.steps.filter(step => step.status === 'failed')))
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      throw Error('等待工作流状态超时：' + status)
    }
    const waiting = await waitFor('waiting')
    const preview = waiting.steps.find(step => step.id === 'preview')
    const plan = JSON.parse(preview.input)
    assert.deepEqual(plan, { waypoints: ['晨湾', '云桥', '青屿'], distanceKm: 37, maxLegKm: 21 })
    assert.equal(fs.existsSync(routeFile), false)
    // Test harness simulates the human approval action after observing the waiting state.
    workflows.submit({ id: run.id, nodeId: 'preview', taskId: preview.taskId,
      decision: 'approve', reviewed: true, conclusion: '批准隔离测试写入' })
    const completed = await waitFor('succeeded')
    assert.deepEqual(JSON.parse(completed.steps.find(step => step.id === 'read').output), plan)
    assert.deepEqual(JSON.parse(fs.readFileSync(routeFile, 'utf8')), plan)
    console.log('PASS 隔离民用航路：晨湾 → 云桥 → 青屿，37 km；确认前无写入，确认后落盘并回读一致')
  } finally {
    await host.dispose()
    fs.rmSync(home, { recursive: true, force: true })
  }
}

if (require.main === module) main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})

module.exports = { solveRoute }
