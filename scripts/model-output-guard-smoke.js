'use strict'
// Real Cordis Agent and loopback SSE; no credentials or external tool effects.
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const guard = require('../src/main/flow/output-guard')
const flow = require('../src/main/flow/turn-flow')
const contracts = require('../src/main/contracts')
const { PluginHost } = require('../src/main/plugins/plugin-host')
const { Agent } = require('../src/main/agent/agent')
const LOOP = '我调用 write_file。\n' + '好。\n执行。\n写。\n调用。\n'.repeat(80)
const RUN_LOOP = [
  '我跑。', '调用。', '好。', '让我跑 renderer-smoke。', '调用 run_command。', '好。', '输出。',
  '我跑。', '调用。', '好。', '让我跑 renderer-smoke。', '调用。', '好。', '输出。'
].join('\n\n') + '\n\n'
const NL = '\n'
const RAW_TOOL = '<tool_call>{"name":"counter","arguments":{"value":999}}</tool_call>'
const EXAMPLES = '引用：`<tool_call>` 或 “<tool_call>”。\n> <tool_call>\n    <tool_call>\n<tool_call> 是普通标记示例。\n````xml\n```\n' + RAW_TOOL + '\n````\n~~~xml\n</tool_call>\n~~~'
function frame(delta) { return 'data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n' }
function inspect(text, width) {
  let state = null, reason = '', consumed = 0
  for (let i = 0; i < text.length; i += width) {
    const result = guard.observe(state, text.slice(i, i + width))
    state = result.state; reason = result.reason; consumed = i + width
    assert(state.units.length <= 32 && state.line.length <= 8192)
    if (reason) break
  }
  return { state, reason, consumed }
}
async function main() {
  for (const width of [1, 7, 4096]) assert(inspect(LOOP, width).reason, 'chunk-independent action loop detection')
  assert(inspect(LOOP, 1).consumed < 160, 'stop before the repeated promises consume the response budget')
  for (const width of [1, 7, 4096]) {
    assert(inspect(RUN_LOOP.repeat(2), width).reason, 'detect repeated Chinese run intent mixed with acknowledgements')
    assert.strictEqual(inspect(RUN_LOOP, width).reason, '', 'allow a short action discussion')
  }
  for (const text of [
    '我先查看文件，然后根据结果给出结论。',
    'write_file 是文件写入工具，但本题只解释概念，无需执行。',
    '> ' + '执行。写。调用。'.repeat(1500),
    '```js' + NL + '执行。写。调用。'.repeat(1500) + NL + '```',
    '```js\n' + LOOP + '```\n正常解释。',
    '~~~text\n' + LOOP + '~~~\n正常解释。',
    LOOP.split(NL).map(line => '> ' + line).join(NL),
    Array.from({ length: 60 }, (_, i) => (i + 1) + '. 执行任务并检查结果').join(NL),
    Array.from({ length: 60 }, (_, i) => '不同的分析结论 ' + i + '：需要检查参数和具体上下文。').join(NL)
  ]) assert.strictEqual(inspect(text, 3).reason, '', 'ordinary answers/code/quotes/lists are allowed')
  assert(inspect('I will execute the operation now.\n'.repeat(20), 5).reason)
  assert.strictEqual(flow.retry({ code: 'MODEL_OUTPUT_LOOP', maxOutputCorrections: 1, outputCorrections: 0 }), 'correct-output')
  assert.strictEqual(flow.retry({ code: 'MODEL_OUTPUT_LOOP', maxOutputCorrections: 1, outputCorrections: 1 }), 'stop')
  assert.strictEqual(flow.retry({ code: 'MODEL_OUTPUT_LOOP', maxOutputCorrections: 1, aborted: true }), 'stop')
  assert.strictEqual(flow.retry({ code: 'LLM_TOOL_CALL_INCOMPLETE' }), 'regenerate-tools')
  assert.strictEqual(flow.retry({ error: 'LLM_TOOL_CALL_INCOMPLETE: token limit interrupted a tool call' }), 'regenerate-tools')
  assert.strictEqual(flow.retry({ code: 'LLM_TOOL_CALL_INCOMPLETE', aborted: true }), 'stop')
  assert.throws(() => contracts.assertLimits({ ...flow.limits({}), maxOutputCorrections: 2 }), /maxOutputCorrections/)
  console.log('PASS bounded pure detection, chunk boundaries, normal prose/code/quotes/lists and correction policy')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-output-guard-'))
  const settings = { data: { model: 'guard-test', maxIterations: 5, contextAutoCompress: false }, workspacePath: root }
  const host = new PluginHost({ workspaceRoot: root, settings })
  const agents = []
  let scenario = '', requests = [], effects = 0, interrupted = 0, sequence = 0
  const server = http.createServer((request, response) => {
    let raw = ''
    request.setEncoding('utf8'); request.on('data', chunk => { raw += chunk })
    request.on('end', () => {
      requests.push(JSON.parse(raw)); const n = requests.length
      const loop = scenario === 'fail' || scenario === 'budget' || scenario === 'cancel' || scenario === 'deadline'
        || (scenario === 'recover' && n === 2) || (scenario === 'tool-after' && n === 1)
        || (scenario === 'thinking' && n === 1) || (scenario === 'reconnect-first' && n === 2) || (scenario === 'no-tools' && n === 2)
        || (scenario === 'across-steps' && (n === 1 || n === 3))
      if (scenario === 'no-tools' && n === 1) { response.writeHead(400, { 'Content-Type': 'text/plain' }); response.end('model does not support tools'); return }
      if (scenario === 'reconnect-first' && n === 1) { response.destroy(); return }
      if ((scenario === 'json' || scenario === 'protocol-json') && n === 1) {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ choices: [{ message: { content: scenario === 'json' ? LOOP : '我将调用工具。\n<tool_call>' }, finish_reason: 'stop' }] })); return
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.flushHeaders()
      const writeByChar = text => { for (const char of text) response.write(frame({ content: char })) }
      const rawProtocol = (scenario === 'protocol-after' && n === 2) || scenario === 'protocol-repeat' || (scenario === 'protocol-mixed' && n === 1)
      if (rawProtocol || scenario === 'protocol-example') {
        writeByChar(scenario === 'protocol-example' ? EXAMPLES : '准备调用。\r\n  ' + (scenario === 'protocol-repeat' && n === 2 ? '<tool_call>' : RAW_TOOL))
        if (scenario !== 'protocol-mixed') { response.end('data: [DONE]\n\n'); return }
        response.write(frame({ tool_calls: [{ index: 0, id: 'structured-write', type: 'function', function: { name: 'guarded_counter', arguments: '{"value":1}' } }] }))
        response.end('data: [DONE]\n\n'); return
      }
      if (scenario === 'length-text' && n === 1) {
        response.write(frame({ content: '阶段一已经列好，后续内容' }))
        response.end('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] }) + '\n\ndata: [DONE]\n\n')
        return
      }
      const cutTool = scenario.startsWith('length-tool') &&
        (scenario === 'length-tool-after' ? n === 2 : scenario === 'length-tool-repeat' ? n <= 2 : n === 1)
      if (cutTool) {
        response.write(frame({ content: scenario === 'length-tool-protocol' ? RAW_TOOL : '已展示的普通教学方案，保留这段正文。' }))
        response.write(frame({ tool_calls: [
          { index: 0, id: 'not-dispatched-complete', type: 'function', function: { name: 'counter', arguments: '{"value":999}' } },
          { index: 1, id: 'not-dispatched-partial', type: 'function', function: { name: 'counter', arguments: '{"value":' } }
        ] }))
        response.end('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] }) + '\n\ndata: [DONE]\n\n')
        return
      }
      if (loop) {
        let sent = 0, ended = false
        // Intentionally never send [DONE]. The client must terminate this stream.
        const timer = setInterval(() => {
          response.write(frame({ [scenario === 'thinking' ? 'reasoning_content' : 'content']: scenario === 'deadline' ? '正在分析不同条件。' : RUN_LOOP }))
          sent += 1
        }, scenario === 'deadline' ? 100 : 2)
        const safety = setTimeout(() => { ended = true; response.end('data: [DONE]\n\n') }, 1500)
        response.once('close', () => { clearInterval(timer); clearTimeout(safety); if (!ended && sent) interrupted += 1 })
        return
      }
      const call = (scenario === 'recover' && n === 1) || (scenario === 'tool-after' && n === 2) || (scenario === 'across-steps' && n === 2)
        || (['length-tool', 'length-tool-protocol'].includes(scenario) && n === 2) || (scenario === 'length-tool-repeat' && n === 3)
        || (scenario === 'length-tool-after' && (n === 1 || n === 3)) || (scenario === 'protocol-after' && (n === 1 || n === 3))
      if (call) {
        response.write(frame({ content: '检查已完成，直接调用工具。' }))
        response.write(frame({ tool_calls: [{ index: 0, id: 'effect-' + n, type: 'function', function: { name: 'counter', arguments: JSON.stringify({ value: 1, example: LOOP }) } }] }))
      } else response.write(frame({ content: scenario === 'protocol-json' ? '无可用工具，未执行此操作。' : '已根据实际结果完成；普通回答不要求工具调用。' }))
      response.end('data: [DONE]\n\n')
    })
  })
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    settings.data.baseURL = 'http://127.0.0.1:' + server.address().port + '/v1'
    host.use({ name: 'test/output-guard-counter', apply(ctx) {
      const tool = { name: 'counter', permission: 'read', parameters: { type: 'object', properties: { value: { type: 'integer' }, example: { type: 'string' } }, required: ['value'] }, execute() { effects += 1; return 'effect-result-' + effects } }
      ctx.registerTool(tool)
      ctx.registerTool({ ...tool, name: 'guarded_counter', permission: 'write' })
    } })
    await host.ready()
    await host.replace('core/flow', { name: 'core/flow', apply(ctx) { ctx.provide('flow', { ...flow, limits: config => ({ ...flow.limits(config), reconnectDelaysMs: [0, 0, 0, 0, 0] }) }) } })
    function create(onEvent) {
      const events = [], dir = path.join(root, 'session-' + (++sequence)); let agent
      agent = new Agent(settings, event => { events.push(event); if (onEvent) onEvent(event, agent) }, async () => true, dir, host)
      agents.push(agent); return { agent, events }
    }
    for (const mode of ['recover', 'tool-after', 'thinking', 'json', 'reconnect-first', 'no-tools', 'normal']) {
      scenario = mode; requests = []; effects = 0
      let persisted = false
      const test = create((event, agent) => {
        if (event.type === 'assistant:retry' && event.reason === 'correct-output') {
          const journal = fs.readFileSync(path.join(agent.sessionDir, 'events.jsonl'), 'utf8').trim().split(NL).map(JSON.parse)
          persisted = journal.some(item => item.type === 'request.failed' && item.data.decision === 'correct-output')
        }
      })
      await test.agent.run('验证模型输出保护', [])
      const saved = host.get('sessions').load(test.agent)
      assert.strictEqual(saved.execution.status, 'completed', saved.execution.reason)
      assert.strictEqual(requests.length, ['recover', 'tool-after', 'reconnect-first', 'no-tools'].includes(mode) ? 3 : mode === 'normal' ? 1 : 2)
      assert.strictEqual(effects, ['recover', 'tool-after'].includes(mode) ? 1 : 0)
      const corrections = test.events.filter(e => e.type === 'assistant:retry' && e.reason === 'correct-output')
      assert.strictEqual(corrections.length, mode === 'normal' ? 0 : 1)
      if (mode !== 'normal') {
        assert(persisted, 'correction decision must be durable before notification')
        const guided = requests.find(body => body.messages.some(m => m.role === 'system' && m.content.includes(guard.correction)))
        assert(guided, 'one correction must contain explicit structured-tool/blocker guidance')
      }
      assert(!saved.messages.some(m => typeof m.content === 'string' && m.content.includes('好。\n执行。\n写。\n调用。')))
      if (mode === 'no-tools') assert(requests.slice(1).every(body => !body.tools || body.tools.length === 0), 'correction cannot re-enable unsupported tools')
      if (mode === 'recover') {
        assert(saved.messages.some(m => m.role === 'tool' && m.content === 'effect-result-1'))
        assert.strictEqual(requests[2].messages.filter(m => m.role === 'tool').length, 1)
      }
      console.log('PASS ' + mode + ': early interruption/correction, valid final state, no fabricated or replayed tools')
    }
    scenario = 'length-text'; requests = []; effects = 0
    const partial = create()
    await partial.agent.run('补完一个普通教学方案', [])
    const partialSaved = host.get('sessions').load(partial.agent)
    assert.strictEqual(requests.length, 2, 'a truncated text response must continue automatically')
    assert.strictEqual(partialSaved.execution.status, 'completed')
    assert(partialSaved.messages.some(message => message.finishReason === 'length' && message.content === '阶段一已经列好，后续内容'))
    assert(requests[1].messages.some(message => message.role === 'system' && message.content.includes('MODEL_OUTPUT_CONTINUE')))
    assert.strictEqual(effects, 0, 'text continuation must not invent tool effects')
    console.log('PASS provider length response preserves partial text and continues without a fake completion or user prompt')
    for (const mode of ['length-tool', 'length-tool-after', 'length-tool-repeat']) {
      scenario = mode; requests = []; effects = 0
      const test = create(); await test.agent.run('按原清单完成普通机房演示', [])
      const saved = host.get('sessions').load(test.agent)
      assert.strictEqual(saved.execution.status, 'completed', saved.execution.reason)
      assert.strictEqual(requests.length, mode === 'length-tool' ? 3 : 4)
      assert.strictEqual(effects, mode === 'length-tool-after' ? 2 : 1)
      assert(!saved.messages.some(message => message.tool_calls?.some(call => call.id.startsWith('not-dispatched-'))), 'no call from a truncated response may be committed or dispatched')
      const retries = test.events.filter(event => event.type === 'assistant:retry' && event.reason === 'regenerate-tools')
      assert.strictEqual(retries.length, mode === 'length-tool-repeat' ? 2 : 1)
      assert(requests.some(body => body.messages.some(message => message.role === 'system' && message.content.includes('最多准备 8 个'))))
      assert(saved.messages.some(message => message.role === 'assistant' && message.content === '已展示的普通教学方案，保留这段正文。' && !message.tool_calls))
      assert(requests.some(body => body.messages.some(message => message.role === 'assistant' && message.content === '已展示的普通教学方案，保留这段正文。')), 'already shown text must survive recovery')
      if (mode === 'length-tool-repeat') assert(requests.some(body => body.messages.some(message => message.role === 'system' && message.content.includes('最多准备 4 个'))))
      if (mode === 'length-tool-after') {
        assert.strictEqual(requests[2].messages.filter(message => message.role === 'tool' && message.content === 'effect-result-1').length, 1, 'previous receipt must remain in the recovery request')
        assert.strictEqual(saved.messages.filter(message => message.role === 'tool' && message.content === 'effect-result-1').length, 1)
      }
      console.log('PASS ' + mode + ': automatic smaller-call recovery, no partial dispatch and no replay')
    }
    for (const mode of ['protocol-after', 'protocol-repeat', 'protocol-json', 'protocol-mixed', 'length-tool-protocol']) {
      scenario = mode; requests = []; effects = 0
      if (mode === 'protocol-mixed') settings.data.permissionMode = 'readonly'
      const test = create(); await test.agent.run('执行并根据实际工具回执报告', [])
      delete settings.data.permissionMode
      const saved = host.get('sessions').load(test.agent)
      assert.strictEqual(saved.execution.status, mode === 'protocol-repeat' ? 'failed' : 'completed', saved.execution.reason)
      const retries = test.events.filter(event => event.type === 'assistant:retry')
      assert.strictEqual(retries.filter(event => event.reason === 'correct-output').length, ['protocol-mixed', 'length-tool-protocol'].includes(mode) ? 0 : 1)
      assert.strictEqual(requests.length, mode === 'protocol-after' ? 4 : mode === 'length-tool-protocol' ? 3 : 2)
      assert.strictEqual(effects, mode === 'protocol-after' ? 2 : mode === 'length-tool-protocol' ? 1 : 0)
      assert(!JSON.stringify(saved.messages).includes('<tool_call>'), 'raw protocol cannot become a persisted answer')
      assert(requests.every(body => !JSON.stringify(body.messages).includes('<tool_call>')), 'raw protocol cannot enter the next model request')
      assert(!test.events.filter(event => ['assistant:delta', 'assistant:message', 'done'].includes(event.type)).map(event => event.text).join('').includes('<tool'), 'not even a split tag prefix can reach the output')
      if (mode === 'protocol-after') {
        const recovery = requests[2].messages
        assert.strictEqual(recovery.filter(message => message.role === 'tool' && message.content === 'effect-result-1').length, 1)
        assert(recovery.some(message => message.role === 'system' && message.content.includes('只通过已声明的工具接口重新生成')))
        assert.deepStrictEqual(test.events.filter(event => event.type === 'tool:start').map(event => event.id), ['effect-1', 'effect-3'])
      } else if (mode === 'protocol-repeat') {
        assert(saved.execution.reason.startsWith('MODEL_TOOL_PROTOCOL_INVALID:'))
        assert(!test.events.some(event => event.type === 'done'))
        assert(retries.some(event => event.reason === 'output-stopped'))
      } else if (mode === 'protocol-mixed') {
        assert.deepStrictEqual(test.events.filter(event => event.type === 'tool:start').map(event => event.id), ['structured-write'])
        assert(saved.messages.some(message => message.role === 'tool' && message.tool_call_id === 'structured-write' && message.content.startsWith('DENIED:')))
      } else if (mode === 'length-tool-protocol') {
        assert.strictEqual(retries.filter(event => event.reason === 'regenerate-tools').length, 1)
        assert.deepStrictEqual(test.events.filter(event => event.type === 'tool:start').map(event => event.id), ['effect-2'])
      }
      console.log('PASS ' + mode + ': no raw protocol or replay, real calls keep existing policy')
    }
    scenario = 'protocol-example'; requests = []; effects = 0
    const example = create(); await example.agent.run('只解释工具调用标记，不要执行', [])
    const exampleSaved = host.get('sessions').load(example.agent)
    assert.strictEqual(exampleSaved.execution.status, 'completed')
    assert.strictEqual(requests.length, 1); assert.strictEqual(effects, 0)
    assert.strictEqual(example.events.filter(event => event.type === 'assistant:delta').map(event => event.text).join(''), EXAMPLES)
    assert.strictEqual(exampleSaved.messages.at(-1).content, EXAMPLES)
    console.log('PASS quoted, inline, indented and fenced protocol examples remain intact across split deltas')
    scenario = 'length-tool-cancel'; requests = []; effects = 0
    const toolCancelled = create((event, agent) => { if (event.type === 'assistant:retry' && event.reason === 'regenerate-tools') agent.abort() })
    await toolCancelled.agent.run('取消自动补全', [])
    assert.strictEqual(host.get('sessions').load(toolCancelled.agent).execution.status, 'cancelled')
    assert.strictEqual(requests.length, 1); assert.strictEqual(effects, 0)
    scenario = 'length-tool-budget'; requests = []; effects = 0
    settings.data.maxTokens = 1000
    settings.data.unattended = { maxRequests: 1, tokenBudget: 1000000, outputBytes: 100000, maxToolCalls: 1, tools: ['counter'] }
    const toolBudget = create(); await toolBudget.agent.run('恢复仍遵守显式任务预算', [])
    assert.strictEqual(host.get('sessions').load(toolBudget.agent).execution.status, 'failed')
    assert.strictEqual(requests.length, 1); assert.strictEqual(effects, 0)
    delete settings.data.unattended
    for (const mode of ['fail', 'across-steps']) {
      scenario = mode; requests = []; effects = 0
      const test = create(); await test.agent.run('验证重复退化停止', [])
      const saved = host.get('sessions').load(test.agent)
      assert.strictEqual(saved.execution.status, 'failed')
      assert(saved.execution.reason.startsWith('MODEL_OUTPUT_LOOP:'))
      assert.strictEqual(requests.length, mode === 'fail' ? 2 : 3)
      assert.strictEqual(effects, mode === 'fail' ? 0 : 1)
      assert.strictEqual(test.events.filter(e => e.type === 'assistant:retry' && e.reason === 'correct-output').length, 1)
      assert(test.events.some(e => e.type === 'assistant:retry' && e.reason === 'output-stopped'))
      assert(!test.events.some(e => e.type === 'done'))
      console.log('PASS ' + mode + ': only one correction per turn, then failed (not completed/cancelled)')
    }
    scenario = 'cancel'; requests = []
    const cancelled = create((event, agent) => { if (event.type === 'assistant:retry') agent.abort() })
    await cancelled.agent.run('纠偏时取消', [])
    assert.strictEqual(host.get('sessions').load(cancelled.agent).execution.status, 'cancelled')
    assert.strictEqual(requests.length, 1)
    scenario = 'budget'; requests = []
    settings.data.maxTokens = 1000
    settings.data.unattended = { maxRequests: 1, tokenBudget: 1000000, outputBytes: 100000, maxToolCalls: 1, tools: [] }
    const budget = create(); await budget.agent.run('纠偏不绕过预算', [])
    assert.strictEqual(host.get('sessions').load(budget.agent).execution.status, 'failed')
    assert.strictEqual(requests.length, 1)
    assert(!budget.events.some(e => e.type === 'assistant:retry' && e.reason === 'correct-output'))
    delete settings.data.unattended
    scenario = 'deadline'; requests = []; settings.data.turnTimeoutMs = 30
    const deadline = create(); await deadline.agent.run('请求截止', [])
    assert.strictEqual(host.get('sessions').load(deadline.agent).execution.status, 'timed_out')
    assert.strictEqual(requests.length, 1)
    assert(interrupted >= 5, 'actual non-terminating SSE streams must be closed by the client')
    console.log('PASS cancellation, deadline, unattended budget and real SSE request cleanup')
    delete settings.data.turnTimeoutMs
    let localRequests = 0
    await host.replace('core/llm', { name: 'core/llm', apply(ctx) { ctx.provide('llm', { async request() { localRequests += 1; return { content: localRequests === 1 ? LOOP : '替换模型服务的正常最终回答', toolCalls: [] } } }) } })
    const nonStreaming = create(); await nonStreaming.agent.run('非流式替换服务也需要防护', [])
    assert.strictEqual(localRequests, 2)
    assert.strictEqual(host.get('sessions').load(nonStreaming.agent).execution.status, 'completed')
    console.log('PASS model service without onDelta receives the same bounded guard and correction')
  } finally {
    for (const agent of agents) await agent.dispose()
    await host.dispose()
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
