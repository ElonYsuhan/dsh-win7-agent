'use strict'

// Versioned example composition. Domain fields stay in this workflow definition.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const directory = path.join(__dirname, 'external-v2-scripts')
function trustedConfig(baseUrl) {
  const scripts = fs.readdirSync(directory).filter(name => name.endsWith('.py')).map(name => {
    const source = fs.readFileSync(path.join(directory, name), 'utf8')
    return { id: name.slice(0, -3), source, sha256: crypto.createHash('sha256').update(source).digest('hex') }
  })
  return {
    workflowPython: { enabled: true, scripts },
    workflowConnectors: [{
      id: 'external-v2', baseUrl, remote: true, methods: ['GET', 'POST'],
      paths: ['/api/v1/projects', '/api/v1/scenarios/freeze', '/api/v1/scenarios/compile',
        '/api/v1/modules/build', '/api/v1/runs/{taskId}', '/api/v1/modules/builds/{buildId}'],
      timeoutMs: 30000, responseBytes: 400000, requestBytes: 400000,
    }],
  }
}
const binding = (nodeId, field = '') => ({ nodeId, path: field })
function createWorkflow() {
  const nodes = []
  const edges = []
  const add = node => { nodes.push(node); return node.id }
  const link = (from, to, outputSlot = 0, slot = 0) => edges.push({ from, to, outputSlot, slot })
  const python = (id, scriptId, bindings) => add({
    id, type: 'python', title: id, python: { version: 1, scriptId }, bindings,
  })
  const rest = (id, endpoint, method, bodyNode) => add({
    id, type: 'rest', title: id, rest: { connectorId: 'external-v2', path: endpoint, method, ...(bodyNode?{bodyField:'body_json'}:{}) },
    ...(bodyNode ? { bindings: { body_json: binding(bodyNode, 'body_json') }, text: '' } : {}),
  })
  const branch = (id, source, field, cases) => add({
    id, type: 'condition', bindings: { value: binding(source, field) },
    branch: { version: 1, cases: cases.map(value => ({
      id: value, name: value, field: 'value', operator: 'eq', value,
    })), default: { id: 'other', name: '其他结果' } },
  })
  const end = (id, source, outcome) => add({
    id, type: 'end', title: id, outcome, bindings: { result: binding(source) },
    deliverable: { format: 'json', name: id },
  })
  add({ id: 'start', type: 'start', startContext: true, inputSchema: {
    type: 'object', additionalProperties: false,
    properties: { requirement: { type: 'string', minLength: 1, maxLength: 20000 },
      project_id: { type: 'string', minLength: 1 }, project_name: { type: 'string' }, session_id: { type: 'string' } },
    required: ['requirement', 'project_id'],
  } })
  rest('projects', '/api/v1/projects', 'GET')
  python('project', 'code_project', {
    http_body: binding('projects', 'rawText'), http_status: binding('projects', 'httpStatus'),
    start_project_id: binding('start', 'inputs.project_id'),
  })
  add({ id: 'plan', type: 'ai', text: '输出此需求对应的 ScenarioPlan V2 JSON 计划。保留明确选择的项目，不执行外部写入。',
    ai: { version: 1, rawText: true, maxTokens: 8192, timeoutMs: 60000 },
    bindings: { requirement: binding('start', 'inputs.requirement'), project: binding('project') } })
  python('clean', 'code_clean', { llm_output: binding('plan', 'text') })
  python('freeze_body', 'code_v2_freeze_body', {
    plan_json: binding('clean', 'spec_json'), source_text: binding('start', 'inputs.requirement'),
    run_key: binding('start', 'run.id'),
  })
  rest('freeze', '/api/v1/scenarios/freeze', 'POST', 'freeze_body')
  python('frozen', 'code_v2_parse_freeze', {
    body: binding('freeze', 'rawText'), status_code: binding('freeze', 'httpStatus'),
  })
  branch('freeze_gate', 'frozen', 'status', ['awaiting_confirmation'])
  add({ id: 'approve', type: 'human', title: '确认冻结计划',
    interaction: { version: 1, type: 'approve', rejectAction: 'terminate' },
    bindings: { frozen: binding('frozen'), project: binding('project') },
    processing: { version: 1, blocks: [
      { type: 'instructions', text: '核对冻结计划、项目和两项摘要。通过将继续原实例；驳回将终止本次构建。' },
      { type: 'reference', source: 'input' }, { type: 'form' }, { type: 'conclusion', title: '备注', required: false },
    ] },
    inputSchema: { type: 'object', properties: { acknowledged: { type: 'boolean', title: '我已核对计划及项目', enum: [true] } },
      required: ['acknowledged'], additionalProperties: false } })
  python('compile_body', 'code_v2_compile_body', {
    scenario_id: binding('frozen', 'scenario_id'), project_id: binding('project', 'project_id'),
    confirmed_hash: binding('frozen', 'scenario_hash'), confirmed_source_hash: binding('frozen', 'source_text_hash'),
    run_key: binding('start', 'run.id'),
  })
  rest('compile', '/api/v1/scenarios/compile', 'POST', 'compile_body')
  python('compiled', 'code_v2_parse_compile', {
    body: binding('compile', 'rawText'), status_code: binding('compile', 'httpStatus'),
  })
  branch('compile_gate', 'compiled', 'status', ['compiled'])
  python('build_body', 'code_v2_build_body', {
    spec_id: binding('compiled', 'spec_id'), project_id: binding('project', 'project_id'),
    run_key: binding('start', 'run.id'),
  })
  rest('build', '/api/v1/modules/build', 'POST', 'build_body')
  python('build_result', 'result_summary', { response: binding('build') })
  branch('running_gate', 'build_result', 'status', ['running'])
  add({ id: 'await_task', type: 'rest_wait', title: '等待已有构建',
    rest: { connectorId: 'external-v2', path: '/api/v1/runs/{taskId}', method: 'GET' },
    bindings: { taskId: binding('build_result', 'run_id') },
    wait: { version: 1, statusPath: 'body.status', pending: ['running', 'pending', 'queued'],
      intervalMs: 200, timeoutMs: 30000, maxQueries: 30 } })
  python('task_result', 'result_summary', { response: binding('await_task') })
  python('sync_result', 'result_summary', { response: binding('build') })
  add({ id: 'result_merge', type: 'merge' })
  branch('outcome', 'result_merge', 'status', ['succeeded', 'partial', 'uncertain'])
  end('success', 'result_merge', 'succeeded')
  end('partial', 'result_merge', 'partial')
  end('uncertain', 'result_merge', 'uncertain')
  end('failure', 'result_merge', 'failed')
  end('freeze_failure', 'frozen', 'failed')
  end('compile_failure', 'compiled', 'failed')
  const main = ['start', 'projects', 'project', 'plan', 'clean', 'freeze_body', 'freeze', 'frozen', 'freeze_gate', 'approve',
    'compile_body', 'compile', 'compiled', 'compile_gate', 'build_body', 'build', 'build_result', 'running_gate']
  main.slice(1).forEach((id, index) => link(main[index], id))
  link('freeze_gate', 'freeze_failure', 1)
  link('compile_gate', 'compile_failure', 1)
  link('running_gate', 'await_task', 0)
  link('await_task', 'task_result')
  link('task_result', 'result_merge', 0, 0)
  link('running_gate', 'sync_result', 1)
  link('sync_result', 'result_merge', 0, 1)
  // The merge receives the selected branch data, not the condition's decision envelope.
  link('result_merge', 'outcome')
  ;['success', 'partial', 'uncertain', 'failure'].forEach((id, index) => link('outcome', id, index))
  return { version: 2, name: '外部计划构建', description: '通用节点承载的 V2 契约重建示例，真实服务需核对原工作流及接口版本。', nodes, edges }
}
module.exports = { createWorkflow, trustedConfig }
if (require.main === module) {
  const value = process.argv[2] === '--runtime'
    ? { version: 1, ...trustedConfig(process.argv[3]) }
    : createWorkflow()
  if (process.argv[2] === '--runtime') require('../../src/main/contracts/workflow-rest').connector(value.workflowConnectors[0])
  process.stdout.write(JSON.stringify(value, null, 2) + '\n')
}
