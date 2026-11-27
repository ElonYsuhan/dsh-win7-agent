'use strict'
const assert = require('assert')
const { hesynWorkflowPrompt, HESYN_WORKFLOW_INSTRUCTIONS } = require('../src/main/service/hesyn-workflow')
const { message } = require('../src/main/contracts/host-integration')
const repository = { data: { sessions: {
  scene: { workspace: '/scene', tools: { host__hesyn__hesyn_call: 'fingerprint' } },
  other: { workspace: '/other', tools: { host__other__lookup: 'fingerprint' } }
} } }
repository.data.sessions.scene.id = 'scene'
repository.data.sessions.other.id = 'other'
assert.equal(hesynWorkflowPrompt(repository, { serviceBinding: repository.data.sessions.scene }), HESYN_WORKFLOW_INSTRUCTIONS)
assert.equal(hesynWorkflowPrompt(repository, { serviceBinding: repository.data.sessions.other }), '')
assert.equal(hesynWorkflowPrompt(repository, { workspaceRoot: '/scene' }), '', 'desktop workspace must not inherit service policy')
assert.equal(hesynWorkflowPrompt(repository, { serviceBinding: { id: 'scene' } }), '', 'foreign binding must not inherit service policy')
for (const term of ['直接提交场景操作', '遵守现有工具审批', '一次提交同一项目的实体、动画和字幕变更', 'attachment_read', '不自动重放不确定的写入']) assert(HESYN_WORKFLOW_INSTRUCTIONS.includes(term), term)
for (const term of ['第一轮仅提出计划', '开始前，必须先用 memory_search']) assert(!HESYN_WORKFLOW_INSTRUCTIONS.includes(term), term)
assert.equal(message({ text: 'x'.repeat(100000), requestId: 'long_text_1', history: Array.from({ length: 2000 }, () => ({ role: 'user', content: 'old' })) }).history.length, 2000)
assert.throws(() => message({ text: 'test', requestId: 'invalid_role_1', history: [{ role: 'system', content: 'not allowed' }] }), /HISTORY_INVALID/)
const { ServiceRepository } = require('../src/main/service/repository')
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'large-event-test-'))
const repo = new ServiceRepository(home, { eventBufferMaxBytes: 12 * 1024 * 1024 })
try {
  const id = crypto.randomUUID()
  repo.event(id, { type: 'finished', messages: [{ role: 'assistant', content: 'x'.repeat(5 * 1024 * 1024) }], memory: null })
  assert.equal(repo.events(id, 0).length, 1, 'large accepted history must not lose its finished event at the old 4MiB ceiling')
  assert.equal(repo.eventGap(id, 0, repo.epoch), false)
} finally { repo.close(); fs.rmSync(home, { recursive: true, force: true }) }
console.log('PASS HESYN workflow policy, long-history contract and large completion event (not a model behavior acceptance test)')
