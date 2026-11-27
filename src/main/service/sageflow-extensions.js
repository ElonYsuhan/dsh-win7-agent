'use strict'

const { id: knowledgeId } = require('../contracts/knowledge')
const { WORK_ENTRY_ID } = require('./sageflow-work-entry')

function extensionPolicy(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('SAGEFLOW_EXTENSIONS_INVALID')
  function names(value, pattern) {
    if (value === undefined) return new Set()
    if (!Array.isArray(value) || value.length > 100 ||
        !value.every(name => typeof name === 'string' && pattern.test(name))) throw Error('SAGEFLOW_EXTENSIONS_INVALID')
    return new Set(value)
  }
  const projects = raw.projectKnowledge === undefined ? {} : raw.projectKnowledge
  if (!projects || typeof projects !== 'object' || Array.isArray(projects)) throw Error('SAGEFLOW_EXTENSIONS_INVALID')
  return {
    skillIds: new Set([WORK_ENTRY_ID, ...names(raw.skillIds, /^[\w./-]{1,256}$/)]),
    mcpTools: names(raw.mcpTools, /^mcp__[a-zA-Z0-9_-]{1,200}$/),
    projectKnowledge: new Map(Object.entries(projects).map(([projectId, baseId]) => [projectId, knowledgeId(baseId)]))
  }
}

function sessionExtensions(policy, plugins, knowledgeBase) {
  const skillIds = policy.skillIds.size
    ? (plugins.get('skillLibrary')?.list() || [])
      .filter(skill => skill.enabled && policy.skillIds.has(skill.id)).map(skill => skill.id)
    : []
  const growth = plugins.tools.get('amf_search')?.plugin === 'agent.amf-growth' ? 'amf' : 'memory'
  function permits(tool) {
    if (tool.plugin === 'builtin/skill-tools' && ['load_skill', 'search_skills'].includes(tool.name)) return skillIds.length > 0
    if (tool.plugin === 'core/knowledge-tools') return ['knowledge_search', 'knowledge_read_source'].includes(tool.name) && Boolean(knowledgeBase())
    if (tool.plugin === 'core/mcp') return policy.mcpTools.has(tool.name) || undefined
    if (tool.plugin === 'agent.amf-growth' && ['amf_search', 'amf_remember'].includes(tool.name)) return growth === 'amf'
    if (tool.plugin === 'core/memory-store' && ['memory_search', 'memory_remember'].includes(tool.name)) return growth === 'memory'
  }
  return { skillIds, growth, knowledgeBase, permits }
}

module.exports = { extensionPolicy, sessionExtensions }
