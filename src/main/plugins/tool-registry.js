'use strict'

const not = (value) => value ? false : true
const defaultPolicy = require('../agent/permission-policy')
const defaultContracts = require('../contracts')
const { delegatesHesynApproval, requiresHesynPlan, isHesynTransientControl } = require('../flow/service-policy')
const { needsScenePlan, proposalProblem, currentProposal } = require('../flow/sageflow-planning')

class ToolRegistry {
  constructor(policy, contracts, authorize) {
    this.authorize = authorize || (() => true)
    this.contracts = contracts || defaultContracts
    this.policy = policy || defaultPolicy
    this.tools = new Map()
  }

  register(tool) {
    this.contracts.assertTool(tool)
    if (not(tool) || typeof tool !== 'object') {
      throw new Error('PLUGIN_TOOL_INVALID: tool must be an object')
    }
    if (not(tool.name) || typeof tool.name !== 'string') {
      throw new Error('PLUGIN_TOOL_INVALID: tool.name is required')
    }
    if (typeof tool.execute !== 'function') {
      throw new Error('PLUGIN_TOOL_INVALID: tool.execute is required for ' + tool.name)
    }
    if (this.tools.has(tool.name)) {
      throw new Error('PLUGIN_TOOL_DUPLICATE: ' + tool.name)
    }
    const entry = {
      name: tool.name,
      description: tool.description || '',
      parameters: tool.parameters || { type: 'object', properties: {} },
      execute: tool.execute,
      available: tool.available,
      permission: tool.permission || 'write',
      plugin: tool.plugin || 'unknown',
      active: true,
      pending: new Set(),
      controllers: new Set()
    }
    this.tools.set(tool.name, entry)
    return async () => {
      entry.active = false
      for (const controller of entry.controllers) controller.abort()
      if (this.tools.get(tool.name) === entry) this.tools.delete(tool.name)
      await Promise.allSettled(Array.from(entry.pending))
    }
  }

  get(name) {
    return this.tools.get(name)
  }

  list() {
    return Array.from(this.tools.values())
  }

  permitted(tool, context) {
    const agent = context && context.agent
    const policy = agent && agent.serviceToolPolicy
    const serviceMode = agent && agent.plugins && agent.plugins.options && agent.plugins.options.serviceOnly
    if (agent && agent.serviceBinding) return Boolean(policy && policy(tool))
    return serviceMode ? false : (!policy || policy(tool))
  }

  definitions(context) {
    return this.list().filter(tool => this.permitted(tool, context) && (!tool.available || tool.available(context || {}))).map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters
      }
    }))
  }

  async execute(name, args, context) {
    this.authorize()
    const unattended = context && context.settings && context.settings.unattended
    if (unattended && !unattended.tools.includes(name)) return 'DENIED: unattended ' + name + ': outside task tool allowlist'
    const tool = this.get(name)
    if (not(tool) || !tool.active) {
      if (unattended) return 'DENIED: unattended ' + name + ': tool unavailable'
      throw new Error('UNKNOWN_TOOL: ' + name)
    }
    if (!this.permitted(tool, context)) return 'DENIED: ' + name + ': outside session tool policy'
    if (unattended && unattended.toolContracts && unattended.toolContracts[name] !== JSON.stringify({name:tool.name,permission:tool.permission,plugin:tool.plugin,parameters:tool.parameters})) return 'DENIED: tool definition changed during workflow execution'
    if (unattended && unattended.skillIds && name === 'load_skill' && !unattended.skillIds.includes(args && args.name)) return 'DENIED: skill is not bound to this workflow node'
    const controller = new AbortController()
    const signal = context && context.signal
    const onAbort = () => controller.abort()
    if (signal) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    tool.controllers.add(controller)
    const input = Object.assign({}, context, { signal: controller.signal })
    const pending = this.executeEntry(tool, name, args, input)
    tool.pending.add(pending)
    try { return await pending } finally {
      tool.pending.delete(pending)
      tool.controllers.delete(controller)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
  }

  async executeEntry(tool, name, args, context) {
    this.contracts.assertArguments(tool.parameters, args || {})
    const settings = (context && context.settings) || {}
    /* 热插拔兜底：插件被禁用后，即使模型仍拿着旧定义调用也拒绝执行 */
    const disabled = Array.isArray(settings.disabledPlugins) ? settings.disabledPlugins : []
    if (disabled.indexOf(tool.plugin) !== -1) {
      return (settings.unattended ? 'DENIED: unattended ' : 'DISABLED: ') + name + ' belongs to disabled plugin ' + tool.plugin
    }
    if (settings.unattended) {
      const reason = require('../flow/unattended-policy').blocked(tool, args || {}, settings)
      if (reason) return 'DENIED: unattended ' + name + ': ' + reason
    }
    if (tool.available && !tool.available(context || {})) return 'DENIED: ' + name + ': client capability unavailable'
    const mode = settings.permissionMode || 'workspace'
    const permission = tool.permission || 'write'
    const workMode = context?.agent?.sageflowWorkMode
    const host = context?.agent?.hostOperationContext
    if (tool.plugin === 'service/host-connector') host?.refreshContext?.()
    const planRequired = requiresHesynPlan(host, workMode)
    if ((planRequired || workMode === 'complex') && tool.plugin === 'service/host-connector' && permission !== 'read') {
      if (name === 'host__hesyn__hesyn_plan' || name === 'host__hesyn__hesyn_batch') {
        const operations = name === 'host__hesyn__hesyn_plan' ? require('../flow/sageflow-planning').assembledPlan(host, args).operations : args.operations
        const unsupported = planRequired && operations.find(step =>
          !host.planWriteCapabilities?.has(step.capabilityId) && !(host.registeredReadCapabilities || host.readCapabilities)?.has(step.capabilityId))
        if (unsupported)
          return 'NOT_READY: 当前页面尚未就绪的能力 ' + unsupported.capabilityId + '。请核对宿主能力目录和目标模块。'
        if (planRequired && args.action !== 'stage' && !host?.planSubmission?.approved) {
          const level = workMode === 'complex' || needsScenePlan(operations) ? 'complex' : 'general'
          if (level !== workMode) {
            context.agent.sageflowWorkMode = level
            host.onWorkMode?.(level)
          }
          const problem = proposalProblem(level, currentProposal(context.agent, context.toolCallId, level))
          if (problem) return 'ERROR: PROPOSAL_REQUIRED: ' + problem + '。按对应模板生成方案正文，并在同一次响应提交完整清单；程序校验通过后一起显示方案与确认卡。当前尚未向宿主下发操作。'
          require('../flow/sageflow-plan-compiler').assertProposalActions(
            currentProposal(context.agent, context.toolCallId, level), host.capabilityDefinitions)
          const coverage = require('../flow/sageflow-planning').coverageProblem(level,
            currentProposal(context.agent, context.toolCallId, level), operations)
          if (coverage) return 'ERROR: INCOMPLETE_PLAN: ' + coverage
        }
      } else if (!(name === 'host__hesyn__hesyn_call' &&
          (host?.readCapabilities?.has(args?.capabilityId) || (!settings.unattended && isHesynTransientControl(host, workMode, args))))) {
        return 'DENIED: 当前工作模式的宿主写入必须提交原子操作清单，由宿主按权限设置处理'
      }
    }
    // 唯一的权限闸口：deny 直接拒绝，ask 先走审批，allow 才落到工具本体
    let decision = this.policy.decideToolPermission(permission, mode, args || {}, settings)
    if (decision === 'allow' && permission !== 'read' && context && context.agent && context.agent.serviceBinding) decision = 'ask'
    if (decision === 'deny') {
      return 'DENIED: ' + name + ' is blocked by read-only permission'
    }
    if (decision === 'ask' && !settings.unattended && tool.plugin === 'service/host-connector' &&
        name.startsWith('host__hesyn__') &&
        delegatesHesynApproval(name.slice('host__hesyn__'.length), context?.agent?.hostOperationContext, context?.agent?.sageflowWorkMode))
      decision = 'allow'
    if (decision === 'ask' && settings.unattended && !context?.agent?.workflowToolApproval) return 'DENIED: unattended ' + name + ' requires human approval'
    if (decision === 'ask') {
      if (not(context) || typeof context.approve !== 'function') {
        return 'DENIED: ' + name + ' requires approval but no approver is available'
      }
      const approved = await new Promise((resolve, reject) => {
        const abort = () => reject(new Error('ABORTED'))
        if (context.signal.aborted) return abort()
        context.signal.addEventListener('abort', abort, { once: true })
        // 同一措辞面向普通用户：说明将要发生的业务动作，技术参数仅在折叠详情中展示。
        const request = this.policy.buildApprovalRequest(permission, args || {}, name)
        Promise.resolve().then(() => context.approve(request, context.signal)).then(resolve, reject)
          .finally(() => context.signal.removeEventListener('abort', abort))
      })
      if (not(approved)) return 'DENIED: ' + name + ' was not approved'
    }
    if (context.signal.aborted) throw new Error('ABORTED')
    if (!tool.active) return 'DISABLED: ' + name + ' was unloaded while awaiting approval'
    if (!this.permitted(tool, context)) return 'DENIED: ' + name + ': session tool policy changed'
    this.authorize() // Recheck after a potentially long permission prompt.
    try { return await tool.execute(args || {}, context || {}) } catch (error) {
      if (settings.unattended && /PATH_ESCAPE|COMMAND_BLOCKED/.test(error.message)) return 'DENIED: unattended ' + name + ': ' + error.message
      throw error
    }
  }
}

module.exports = { ToolRegistry }
