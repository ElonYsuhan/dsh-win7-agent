'use strict'

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { createHash } = require('crypto')
const { setTimeout: delay } = require('timers/promises')
const { Settings } = require('../src/main/agent/settings')
const { PluginHost } = require('../src/main/plugins/plugin-host')
const { AgentPool } = require('../src/main/agent/agent-pool')
const { readZip } = require('../src/main/mcp/documents/zip')
const { packOfficePptx } = require('./pack-office-pptx')

const plugin = 'agent.office-pptx'
const ppt = 'office_pptx_create'
const word = 'mcp__documents__docx_create'
const brief = {
  title: '社区夜读试点', duration: '4 周', evenings: '周二、周四', hours: '19:00–21:00',
  capacity: 24, volunteers: 2, review: '第 4 周末', measures: '到访、满座、提前离场'
}
const doc = {
  output: '社区夜读试点-样章.docx',
  paragraphs: [
    { text: brief.title + '实施方案', heading: 1 },
    { text: '本章为虚构示例，供试点执行与复盘使用。' },
    { text: '一、试点目标', heading: 2 },
    { text: `在 ${brief.duration} 内验证晚间开放是否有稳定需求，并记录座位是否够用。本方案不预设试点结论。` },
    { text: '二、开放安排', heading: 2 },
    { text: `每周${brief.evenings} ${brief.hours} 开放，共 ${brief.capacity} 个座位。每晚由 ${brief.volunteers} 名志愿者值班，一人负责签到与候补，另一人巡查座位并在闭馆前提醒读者。` },
    { text: '三、记录与复盘', heading: 2 },
    { text: `逐场记录${brief.measures}，只汇总人数，不记录姓名。${brief.review}对比两晚的需求和志愿者负担，再决定继续、调整或结束试点。` }
  ],
  tables: [[['观察项', '记录口径'], ['到访', '当晚实际入座人数'], ['满座', '第一次满座时间；未满记无'], ['提前离场', '闭馆前离场的总人数']]]
}
const deck = {
  output: '社区夜读试点-样片.pptx',
  slides: [
    { layout: 'cover', title: brief.title, lines: [`${brief.duration}晚间开放方案`, '合成资料 · 验收样片'] },
    { layout: 'content', title: '试点要回答什么', lines: ['晚间开放是否有稳定需求', '现有座位是否够用', '目前不预设试点结论'] },
    { layout: 'content', title: '开放安排', lines: [`每周${brief.evenings}`, `开放时间 ${brief.hours}`, `${brief.capacity} 个座位，满座后候补`] },
    { layout: 'content', title: '每晚如何值班', lines: [`每晚安排 ${brief.volunteers} 名志愿者`, '一人负责签到与候补', '一人巡查座位并提醒闭馆'] },
    { layout: 'content', title: '逐场记录', lines: ['到访：记录实际入座人数', '满座：记录首次满座时间', '提前离场：记录人数，不记录姓名'] },
    { layout: 'content', title: '复盘与决策', lines: [`${brief.review}复盘`, '比较周二与周四的需求和人员负担', '决定继续、调整或结束试点'] }
  ]
}
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const call = (name, args) => ({ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } })

async function main() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'office-pilot-'))
  const workspaceRoot = path.join(home, 'boundary')
  let host, pool, extensions, workflows, receipts
  async function stop() {
    try { if (pool) await pool.dispose() } finally {
      pool = null
      if (host) await host.dispose()
      host = null
    }
  }
  async function start() {
    const settings = new Settings(home)
    settings.update({ workspacePath: home, model: 'office-fixture', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'fixture' })
    host = new PluginHost({ workspaceRoot: home, settings })
    host.loadBuiltins()
    await host.ready()
    await host.get('mcp').ready()
    extensions = host.get('extensions')
    await extensions.attach(host)
    await host.replace('core/llm', { name: 'core/llm', apply(ctx) {
      ctx.provide('llm', { request: async ({ messages, tools }) => {
        assert.deepStrictEqual(tools.map(tool => tool.function.name).sort(), ['read_file', ppt, word].sort())
        assert(messages.some(m => m.role === 'user' && m.content.includes('OFFICE_PILOT')))
        const results = messages.filter(m => m.role === 'tool')
        if (!results.length) return { content: '', toolCalls: [call('read_file', { path: 'input.txt' })] }
        assert(results[0].content.includes(brief.title) && results[0].content.includes(brief.hours), results[0].content)
        if (results.length === 1) return { content: '', toolCalls: [call(word, doc)] }
        assert.strictEqual(JSON.parse(results[1].content).path, doc.output)
        if (results.length === 2) return { content: '', toolCalls: [call(ppt, deck)] }
        assert.strictEqual(results.length, 3)
        receipts = [JSON.parse(results[1].content), JSON.parse(results[2].content)]
        assert.strictEqual(receipts[1].path, deck.output)
        assert.strictEqual(receipts[1].slideCount, deck.slides.length)
        return { content: JSON.stringify({ outcome: 'completed', result: receipts.map(item => item.path) }), toolCalls: [] }
      } })
    } })
    pool = new AgentPool({ settings, pluginHost: host, sessionRoot: path.join(home, 'sessions'),
      emit() {}, approve: async () => { throw Error('Office fixture must not ask for approval') } })
    host.get('workflowAgent').attach(pool)
    workflows = host.get('workflows')
  }
  const available = () => host.getToolDefinitions().some(tool => tool.function.name === ppt)
  const tool = (args, options) => host.executeTool(ppt, args, {
    workspaceRoot, settings: { permissionMode: 'workspace' }, ...options
  })
  const collect = async (run, item) => Buffer.from((await workflows.artifact({ id: run.id, artifactId: item.id })).bytes, 'base64')

  try {
    fs.mkdirSync(workspaceRoot)
    await start()
    const packFile = path.join(home, 'office-pptx.plugin.pgk')
    packOfficePptx(packFile)
    const preview = await extensions.inspect({ filename: path.basename(packFile), data: fs.readFileSync(packFile).toString('base64') })
    assert.strictEqual((await extensions.install({ token: preview.token })).packageId, plugin)
    assert.strictEqual(extensions.list().packages.find(item => item.id === plugin).enabled, false)
    assert(!available())
    await extensions.enable({ id: plugin, enabled: true })
    assert(available())

    assert.match(await tool(deck, { settings: { permissionMode: 'readonly' } }), /^DENIED:/)
    for (const output of ['../outside.pptx', 'sub\\outside.pptx', 'COM1.pptx', 'name.pptx\n', 'C:outside.pptx']) {
      await assert.rejects(() => tool({ ...deck, output }), /PPTX_INVALID_OUTPUT/)
    }
    await assert.rejects(() => tool(deck, { workspaceRoot: '.' }), /PPTX_WORKSPACE_REQUIRED/)
    await assert.rejects(() => tool({ ...deck, slides: Array(9).fill(deck.slides[0]) }), /LIMIT|items|范围|array/i)
    await assert.rejects(() => tool({ ...deck, slides: [{ layout: 'cover', title: '封面', lines: ['一', '二', '三'] }] }), /PPTX_INVALID_SLIDE/)
    await assert.rejects(() => tool({ ...deck, slides: [{ layout: 'cover', title: '非法\u0000字符', lines: ['一'] }] }), /PPTX_INVALID_TEXT/)
    const controller = new AbortController()
    const cancelled = tool(deck, { signal: controller.signal })
    controller.abort()
    await assert.rejects(cancelled, /ABORTED/)
    assert.deepStrictEqual(fs.readdirSync(workspaceRoot), [])
    const [first, second] = await Promise.allSettled([tool(deck), tool(deck)])
    const winner = [first, second].find(result => result.status === 'fulfilled')
    const loser = [first, second].find(result => result.status === 'rejected')
    assert(winner && loser && /EEXIST/.test(loser.reason.message))
    const saved = path.join(workspaceRoot, deck.output)
    assert.strictEqual(sha(fs.readFileSync(saved)), JSON.parse(winner.value).sha256)
    await assert.rejects(() => tool({ ...deck, slides: [deck.slides[0]] }), /EEXIST/)
    assert.strictEqual(sha(fs.readFileSync(saved)), JSON.parse(winner.value).sha256)
    assert.deepStrictEqual(fs.readdirSync(workspaceRoot), [deck.output])
    await stop()
    await start()
    assert(available(), 'extension must reactivate on restart')
    const routing = host.get('workflowAgent').catalog().skills.find(item => item.id.endsWith('/tencent-docs-routing') || item.id === 'tencent-docs-routing')
    assert(routing, 'offline routing Skill must be available')

    const outputs = [doc.output, deck.output]
    const flow = workflows.save({ name: '本地出件试点', version: 2, nodes: [
      { id: 'brief', type: 'input', text: JSON.stringify(brief) },
      { id: 'office', type: 'agent', text: 'OFFICE_PILOT：读取 input.txt，根据中文资料生成 Word 样章和六页 PPT。',
        skills: [routing.id], agent: { tools: ['read_file', word, ppt], permission: 'workspace' } },
      { id: 'deliver', type: 'output', deliverable: { format: 'files', files: outputs.map(file => ({ nodeId: 'office', path: file })) } }
    ], edges: [{ from: 'brief', to: 'office' }, { from: 'office', to: 'deliver' }] })
    const run = workflows.run({ id: flow.id, confirmed: true })
    let detail = workflows.detail({ id: run.id })
    const deadline = Date.now() + 25000
    while (['pending', 'running'].includes(detail.status) && Date.now() < deadline) {
      await delay(25)
      detail = workflows.detail({ id: run.id })
    }
    assert.strictEqual(detail.status, 'succeeded', JSON.stringify(detail.steps.map(s => ({ id: s.id, status: s.status, error: s.error, timeline: s.timeline?.slice(-8) }))))
    assert.deepStrictEqual(detail.artifacts.map(item => item.name), outputs)
    const timeline = detail.steps.find(step => step.id === 'office').timeline
    for (const name of ['read_file', word, ppt]) assert(timeline.some(event => event.tool === name), name)
    const archived = await Promise.all(detail.artifacts.map(item => collect(run, item)))
    for (const [i, bytes] of archived.entries()) {
      assert.strictEqual(sha(bytes), detail.artifacts[i].sha256)
      assert.strictEqual(sha(bytes), receipts[i].sha256 || receipts[i].revision)
      assert.strictEqual(bytes.length, receipts[i].bytes)
    }
    const document = readZip(archived[0]).get('word/document.xml').toString('utf8')
    assert(document.includes('<w:tblGrid><w:gridCol') && document.includes('w:header="720" w:footer="720" w:gutter="0"'))
    assert(document.includes(brief.title) && document.includes(brief.hours))
    const parts = readZip(archived[1])
    assert.strictEqual([...parts.keys()].filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name)).length, deck.slides.length)
    for (const [i, slide] of deck.slides.entries()) {
      const xml = parts.get(`ppt/slides/slide${i + 1}.xml`).toString('utf8')
      assert(xml.includes(`<a:t>${slide.title}</a:t>`))
      assert.strictEqual((xml.match(/<p:txBody>/g) || []).length, slide.lines.length + 2)
      assert.strictEqual((xml.match(/<a:buChar /g) || []).length, slide.layout === 'cover' ? 0 : slide.lines.length)
    }
    await extensions.enable({ id: plugin, enabled: false })
    assert(!available())
    await assert.rejects(() => tool(deck), /UNKNOWN_TOOL/)
    await extensions.remove({ id: plugin })
    assert(!extensions.list().packages.some(item => item.id === plugin))
    await stop()
    await start()
    assert(!available())
    for (const [i, item] of detail.artifacts.entries()) assert.deepStrictEqual(await collect(run, item), archived[i])

    if (process.env.OFFICE_PILOT_OUTPUT) {
      const destination = path.resolve(process.env.OFFICE_PILOT_OUTPUT)
      for (const [i, name] of outputs.entries()) fs.writeFileSync(path.join(destination, name), archived[i], { flag: 'wx' })
    }
    console.log(`Office pilot: ${process.version}; real Agent workflow, document MCP, packaged Cordis PPTX, write boundaries, restart, disable/uninstall and archive recovery passed`)
    for (const [i, name] of outputs.entries()) console.log(`${name} ${archived[i].length} bytes ${sha(archived[i])}`)
  } finally {
    try { await stop() } finally { fs.rmSync(home, { recursive: true, force: true }) }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
