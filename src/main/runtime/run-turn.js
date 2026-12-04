'use strict'

// Default agent loop. The Cordis core/agent-loop plugin owns its lifetime.
const { partitionRecovered } = require('../agent/skills')
const { realpathSync } = require('fs')
const { EVENTS, validRetryWorkspace } = require('../contracts')
const capabilityNotice = require('../agent/skills/capability-notice')
const { executionPolicy, isProposalRestatement, isContinuationHandoff, currentProposal, isWorkProposal } = require('../flow/sageflow-planning')
const not = (value) => value ? false : true
const MAX_TOOL_RESULT = 120000
const PLUGIN_TITLES = {
  'builtin/fs-tools': '\u6587\u4ef6\u8bfb\u5199',
  'builtin/search-tools': '\u5185\u5bb9\u641c\u7d22',
  'builtin/shell-tools': '\u547d\u4ee4\u6267\u884c',
  'builtin/browser-tools': '\u6d4f\u89c8\u5668\u81ea\u52a8\u5316',
  'builtin/skill-tools': '\u5185\u7f6e\u6280\u80fd'
}

function safeJsonParse(text) {
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch (error) {
    return null
  }
}

// Waiting is part of the active turn, and must drain immediately on stop/deadline.
function waitForReconnect(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false)
    let settled = false
    let timer = null
    const finish = () => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve(!signal.aborted)
    }
    signal.addEventListener('abort', finish, { once: true })
    timer = setTimeout(finish, ms)
    if (signal.aborted) finish()
  })
}

function rawToolLine(line, complete) {
  const text = line.replace(/^ {0,3}/, '')
  for (const tag of ['<tool_call>', '</tool_call>']) {
    if (text.length < tag.length && tag.startsWith(text)) return complete ? 'ordinary' : 'pending'
    if (!text.startsWith(tag)) continue
    const tail = text.slice(tag.length).trimStart()
    if (!tail) return complete ? 'invalid' : 'pending'
    if (tag === '<tool_call>') {
      if (tail.startsWith('{') || tail.startsWith('</tool_call>')) return 'invalid'
      if (!complete && '</tool_call>'.startsWith(tail)) return 'pending'
    }
    break
  }
  return 'ordinary'
}

// Separate from legacy DSML/XML rescue: raw <tool_call> text is never converted
// into calls. Only hold an ambiguous line head, so ordinary prose still streams.
function createRawToolGuard() {
  let lineStart = 0, scanned = 0, ordinary = false, fence = '', invalid = false
  return (source, final = false) => {
    while (!invalid) {
      const newline = source.indexOf('\n', scanned)
      const end = newline < 0 ? source.length : newline
      scanned = end
      if (!ordinary && !fence) {
        const decision = rawToolLine(source.slice(lineStart, end), newline >= 0 || final)
        if (decision === 'pending') return { end: lineStart, invalid: false }
        if (decision === 'invalid') { invalid = true; break }
        ordinary = true
      }
      if (newline < 0) return { end, invalid: false }
      // Match Markdown fences by delimiter and length; a shorter fence inside
      // a longer one is example text, not a closing boundary.
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)/.exec(source.slice(lineStart, end))
      if (marker) {
        const [, delimiter, remainder] = marker
        if (!fence && (delimiter[0] === '~' || !remainder.includes('`'))) fence = delimiter
        else if (fence && delimiter[0] === fence[0] && delimiter.length >= fence.length && !remainder.trim()) fence = ''
      }
      lineStart = scanned = newline + 1
      ordinary = false
    }
    return { end: lineStart, invalid: true }
  }
}

function canonicalWorkspace(root) {
  try { return realpathSync.native(root) } catch (_) { return '' }
}

async function run(userText, history, images, memory, uiActionId, retry) {
  if (this.disposed) {
    throw new Error('AGENT_DISPOSED: this worker is no longer available')
  }
  if (not(this.workspaceRoot)) {
    throw new Error('WORKSPACE_NOT_SET: choose a local workspace directory first')
  }
  const retryWorkspace = !this.settings.data.unattended && !this.serviceBinding && !this.directChat && !uiActionId ? canonicalWorkspace(this.workspaceRoot) : ''
  const rewrite = retry?.kind === 'rewrite'
  let saved, retainedUser
  if (rewrite) {
    saved = this.service('sessions').load(this)
    const last = saved.messages.at(-1)
    if (saved.execution.id !== retry.turnId || saved.execution.status !== 'completed' || last?.role !== 'assistant' ||
      typeof last.content !== 'string' || !last.content.trim() || last.tool_calls?.length) throw new Error('TURN_REWRITE_UNAVAILABLE')
  } else if (retry) {
    saved = this.service('sessions').load(this)
    retainedUser = saved.messages.at(-1)
    const { execution } = saved
    if (execution.id !== retry.turnId || execution.status !== 'failed' || execution.retry?.messageCount !== saved.messages.length || retainedUser?.role !== 'user') {
      throw new Error('TURN_RETRY_UNAVAILABLE')
    }
    if (execution.retry.workspace !== retryWorkspace) throw new Error('TURN_RETRY_WORKSPACE_CHANGED')
    const content = retainedUser.content
    userText = typeof content === 'string' ? content : content?.find(part => part?.type === 'text')?.text || ''
  }
  this.abortController = new AbortController()
  const signal = this.abortController.signal
  const flow = this.service('flow')
  const contracts = this.service('contracts')
  let limits
  let maxIterations
  let started = false
  let modelRequestFailed = false
  let timedOut = false
  let flowCancelled = false
  let deadline = null
  const unattended = this.settings.data.unattended
  const directChat = this.directChat === true && !unattended
  let remainingTokens = unattended ? unattended.tokenBudget : 0
  let taskToolCalls = 0
  let taskRequests = 0
  let taskOutputBytes = 0
  let outputCorrections = 0
  let correctedToolProtocol = false
  let toolCallCorrections = 0
  let inputIndex = -1
  let inputContent
  try {
    limits = contracts.assertLimits(flow.limits(this.settings.data))
    maxIterations = limits.maxSteps
    this.state = saved || this.service('sessions').load(this)
    /* telemetry：首次从磁盘装载且带历史 → session.restored（只报一次，
       每轮 load 都报会把恢复数刷成轮次数）。 */
    if (this.state.sequence > 0 && !this.telemetryRestoredReported) {
      this.telemetryRestoredReported = true
      const telemetry = this.plugins.get('telemetry')
      if (telemetry) telemetry.record({ type: 'telemetry.session.restored', sessionId: String(this.sessionId || 'default'), at: Date.now(), restoredMessages: this.state.messages.length, restoredSequence: this.state.sequence })
    }
    if (this.running) this.record(EVENTS.INTERRUPT, { reason: 'recovered unfinished turn' })
    for (const [requestId, receipt] of Object.entries(this.state.ui.receipts)) {
      if (receipt.status === 'accepted' && requestId !== uiActionId) this.record(EVENTS.UI_ACTION_ABANDON, { requestId, reason: 'previous action was not started; automatic replay is forbidden' })
    }
    if (Array.isArray(history)) this.replaceHistory(this.sanitizeHistory(history))
    if (memory !== undefined || Array.isArray(history)) this.adoptMemory(memory)
    this.record(EVENTS.START, { id: 'turn_' + Date.now().toString(36) + '_' + (this.state.sequence + 1), maxSteps: maxIterations, ...(uiActionId ? { uiActionId } : {}) })
    started = true
    if (rewrite) this.record(EVENTS.TOOLS_DISABLED, {})
    if (this.sessionId && Object.keys(this.state.ui.surfaces).length) this.emit({ type: 'ui:interaction', snapshot: require('../contracts/generative-ui-interaction').snapshot(this.state, this.sessionId) })
    if (limits.turnTimeoutMs > 0) deadline = setTimeout(() => { timedOut = true; this.abort() }, limits.turnTimeoutMs)
    let systemContent = await this.plugins.buildSystemPrompt(this.systemPrompt(), signal, this.executionContext, this)
    if (!unattended && this.plugins.has('memoryStore')) {
      try {
        const memory = await this.plugins.get('memoryStore').context({
          scope: this.workspaceRoot ? 'project' : 'session',
          scopeId: this.workspaceRoot || this.sessionId,
          sessionId: this.sessionId,
          query: String(userText || '')
        })
        if (memory) systemContent += '\n\n' + memory
      } catch (error) { this.emit({ type: 'status', text: '长期记忆暂不可用：' + String(error.message || error).slice(0, 200) }) }
    }
    const preparedHistory = this.messages.slice()
    if (preparedHistory[0] && preparedHistory[0].role === 'system') preparedHistory[0] = { role: 'system', content: systemContent }
    else preparedHistory.unshift({ role: 'system', content: systemContent })
    this.replaceHistory(this.sanitizeHistory(preparedHistory))
    const text = String(userText || '')
    const historyEnd = this.messages.length - (retainedUser ? 1 : 0)
    let directHistory = null
    let directActive = null
    if (!retainedUser && !rewrite) {
      const imageParts = await this.buildImageParts(images)
      const userContent = imageParts.length > 0
        ? (text === '' ? imageParts : [{ type: 'text', text }].concat(imageParts))
        : text
      this.appendMessage({ role: 'user', content: userContent })
      this.emit({ type: 'user', text })
    }
    if (!rewrite && !uiActionId && this.messages[this.messages.length - 1]?.role === 'user') {
      inputIndex = this.messages.length - 1
      inputContent = this.messages[inputIndex].content
    }
    this.plugins.events.emit('agent:beforeRun', { agent: this, userText: text })
    if (!rewrite && !unattended && !this.serviceBinding && !uiActionId) this.steering = []
    while (this.state.execution.step < maxIterations) {
      const iteration = this.state.execution.step
      if (signal.aborted) break
      const steering = this.steering?.splice(0) || []
      for (const instruction of steering) {
        this.appendMessage({ role: 'user', content: instruction })
        this.emit({ type: 'user:steered', text: instruction })
      }
      this.record(EVENTS.STEP, {})
      this.emit({ type: 'status', text: 'thinking (' + (iteration + 1) + '/' + maxIterations + ')' })
      let result = null
      let lastError = null
      let streamedThinking = ''
      let streamedContent = ''
      let dsmlSuppressed = false
      let preparingTools = false
      let requestId = ''
      while (this.state.execution.attempt < limits.maxAttempts) {
        const attempt = this.state.execution.attempt
        if (!rewrite && !unattended && !directChat) await this.ensureContextBudget(systemContent, signal)
        if (signal.aborted) break
        const proposalShown = ['general', 'complex'].includes(this.sageflowWorkMode) &&
          isWorkProposal(this.sageflowWorkMode, currentProposal(this, null, this.sageflowWorkMode))
        const planPolicy = directChat ? executionPolicy(this.hostOperationContext, proposalShown) : null
        const phaseSystem = planPolicy
          ? systemContent.replace(/<!--SAGEFLOW_ENTRY_BEGIN-->[\s\S]*?<!--SAGEFLOW_ENTRY_END-->/u, planPolicy.prompt)
          : systemContent
        const correction = correctedToolProtocol
          ? '上一条响应把工具调用协议写成了普通正文，该响应没有执行任何工具。只通过已声明的工具接口重新生成本次未执行的结构化调用，等真实结果后再报告。不要重复任何已有回执的步骤；若无可用工具，直接说明阻塞，不要声称成功。'
          : flow.outputCorrection
        const requestSystem = (outputCorrections > 0 && correction ? phaseSystem + '\n\n' + correction : phaseSystem) +
          (planPolicy && !phaseSystem.includes('<!--SAGEFLOW_EXECUTION_PHASE-->') ? '\n\n' + planPolicy.prompt : '') +
          (toolCallCorrections > 0 && flow.toolCallRecovery ? '\n\n' + flow.toolCallRecovery(toolCallCorrections) : '') +
          (rewrite ? '\n\n用户通过界面的重新组织回答操作，仅要求重写最新一条助手回答。根据已有上下文和工具结果重新表达；不继续任务、不执行工具、不声称做了任何新操作。' : '')
        let activeMessages = directActive
          ? [...directActive.messages, ...this.messages.slice(directActive.through)]
          : this.messages.slice(historyEnd)
        if (directChat && this.settings.data.contextAutoCompress !== false) {
          const historyReceipts = this.contextService.compactDirectTools(
            directHistory?.messages || this.messages.slice(1, historyEnd), directHistory?.through || 1, Infinity, { plansOnly: true })
          if (historyReceipts) {
            directHistory = { ...directHistory, messages: historyReceipts.messages }
            this.emit({ type: 'context:compressed', scope: 'history-plan-receipts', count: historyReceipts.count, savedTokens: historyReceipts.savedTokens })
          }
          const receipts = this.contextService.compactDirectTools(activeMessages, historyEnd, Infinity, { plansOnly: true })
          if (receipts) {
            directActive = { messages: receipts.messages, through: this.messages.length }
            activeMessages = receipts.messages
            this.emit({ type: 'context:compressed', scope: 'plan-receipts', count: receipts.count, savedTokens: receipts.savedTokens })
          }
        }
        const buildDirectRequest = () => this.buildRequestMessages(requestSystem,
          [this.messages[0], ...(directHistory?.messages || this.messages.slice(1, historyEnd)),
            ...(directActive ? [...directActive.messages, ...this.messages.slice(directActive.through)] : activeMessages)])
        let requestMessages = directHistory || directActive
          ? await buildDirectRequest()
          : await this.buildRequestMessages(requestSystem)
        const requestTools = this.state.execution.toolsEnabled ? this.plugins.getToolDefinitions(this).filter(t => !unattended || unattended.tools.includes(t.function.name)) : []
        const preparingPlan = directChat && proposalShown && !this.hostOperationContext?.planSubmission?.approved
        const holdProposal = directChat && ['general', 'complex'].includes(this.sageflowWorkMode) &&
          this.hostOperationContext?.hostPlanApproval === true && !this.hostOperationContext?.planSubmission
        const requestSettings = preparingPlan ? { ...this.settings.data, thinking: false } : this.settings.data
        if (directChat && requestSettings.contextAutoCompress !== false) {
          const context = this.contextService
          const budget = context.resolveBudget(requestSettings)
          const promptTokens = context.estimateMessagesTokens(requestMessages) +
            context.estimateTextTokens(JSON.stringify(requestTools))
          if (budget.contextWindow > 0 && promptTokens + budget.maxTokens >= budget.contextWindow * budget.threshold) {
            const history = context.compactDirectHistory(this.messages.slice(1, historyEnd))
            if (history && (!directHistory || context.estimateMessagesTokens(history.messages) < context.estimateMessagesTokens(directHistory.messages))) {
              directHistory = history
              this.emit({ type: 'context:compressed', scope: 'history-card', count: history.through })
              this.emit({ type: 'status', text: '已将较早记录整理为任务进度卡，继续当前任务。' })
              requestMessages = await buildDirectRequest()
            }
            let savingsNeeded = context.estimateMessagesTokens(requestMessages) +
              context.estimateTextTokens(JSON.stringify(requestTools)) + budget.maxTokens - budget.contextWindow * budget.threshold
            if (savingsNeeded > 0) {
              const older = context.compactDirectTools(directHistory?.messages || this.messages.slice(1, historyEnd),
                directHistory?.through || 1, savingsNeeded)
              if (older) {
                directHistory = { ...directHistory, messages: older.messages, toolResultsReduced: true }
                requestMessages = await buildDirectRequest()
                savingsNeeded -= older.savedTokens
                this.emit({ type: 'context:compressed', scope: 'history-tools', count: older.count, savedTokens: older.savedTokens })
              }
            }
            if (savingsNeeded > 0) {
              const reduced = context.compactDirectTools(activeMessages, historyEnd, savingsNeeded)
              if (reduced) {
                directActive = { messages: reduced.messages, through: this.messages.length }
                activeMessages = reduced.messages
                requestMessages = await buildDirectRequest()
                this.emit({ type: 'context:compressed', scope: 'active-turn', count: reduced.count, savedTokens: reduced.savedTokens })
                this.emit({ type: 'status', text: '已将本轮较大的工具结果整理为回执摘要，原始记录可回查，继续执行。' })
              }
            }
          }
        }
        if (unattended) {
          const reserved = Buffer.byteLength(JSON.stringify(requestMessages), 'utf8') + Buffer.byteLength(JSON.stringify(requestTools), 'utf8') + Number(this.settings.data.maxTokens) + 1024
          if (++taskRequests > unattended.maxRequests || reserved > remainingTokens) throw new Error('TASK_BUDGET_EXCEEDED: request/token budget')
          remainingTokens -= reserved
        }
        // Decoder state is local to this request/channel; the turn's correction
        // budget is not reset by reconnects or successful tool steps.
        const outputStates = { content: null, thinking: null }
        const scanRawTool = createRawToolGuard()
        let forwardedContent = 0
        const inspectOutput = (channel, text) => {
          if (typeof flow.observeOutput !== 'function') return
          const checked = flow.observeOutput(outputStates[channel], text)
          outputStates[channel] = checked.state
          if (checked.reason) {
            const error = new Error('MODEL_OUTPUT_LOOP: 模型反复描述要执行，却未产生有效进展；已中断本次输出。')
            error.code = 'MODEL_OUTPUT_LOOP'
            throw error
          }
        }
        try {
          this.record(EVENTS.REQUEST, {})
          requestId = this.state.execution.id + ':' + this.state.execution.step + ':' + this.state.execution.attempt
          result = await this.service('llm').request({
            settings: requestSettings,
            messages: requestMessages,
            tools: requestTools,
            localPlanning: directChat && ['general', 'complex'].includes(this.sageflowWorkMode) &&
              this.hostOperationContext?.hostPlanApproval === true,
            ...(preparingPlan ? { toolChoice: 'required' } : {}),
            preferBackendOutputBudget: directChat && ['general', 'complex'].includes(this.sageflowWorkMode),
            /* telemetry：真实会话/轮次/请求标识随请求带下去供 waterfall 关联。
               buildBody 是白名单构造，本字段不会进 HTTP body。 */
            telemetry: { sessionId: String(this.sessionId || 'default'), turnId: String(this.state.execution.id || ''), requestId: requestId, step: this.state.execution.step, attempt: this.state.execution.attempt, model: requestSettings.model },
            signal,
            onDelta: (delta) => {
              if (unattended) {
                taskOutputBytes += Buffer.byteLength(JSON.stringify(delta), 'utf8')
                if (taskOutputBytes > unattended.outputBytes) throw new Error('TASK_OUTPUT_LIMIT')
              }
              if (delta.type === 'content') {
                inspectOutput('content', delta.text)
                streamedContent += delta.text
                /* 流式阶段检测到 DSML 泄漏：停止转发正文增量，等完成后由 skill 清理接管 */
                if (not(dsmlSuppressed) && capabilityNotice.hasLeakMarker(streamedContent)) {
                  dsmlSuppressed = true
                  this.emit({ type: 'status', text: 'malformed tool-call text detected; cleaning up' })
                }
                // Keep accepting structured deltas on this response; only the raw content is suppressed.
                const { end } = scanRawTool(streamedContent)
                if (!dsmlSuppressed && !holdProposal && !planPolicy?.suppressRestatement && end > forwardedContent) {
                  this.emit({ type: 'assistant:delta', requestId, text: streamedContent.slice(forwardedContent, end) })
                  forwardedContent = end
                }
              }
              if (delta.type === 'thinking') {
                inspectOutput('thinking', delta.text)
                streamedThinking += delta.text
                this.emit({ type: 'assistant:thinking', requestId, text: delta.text })
              }
              if (holdProposal && delta.type === 'tool_call_delta' && !preparingTools) {
                preparingTools = true
                this.hostOperationContext?.onPreparationTiming?.('instructions-started')
                this.emit({ type: 'status', text: '正在整理可执行清单' })
              }
            }
          })
          if (unattended && Buffer.byteLength(JSON.stringify(result), 'utf8') > unattended.outputBytes) throw new Error('TASK_OUTPUT_LIMIT')
          contracts.assertModelResult(result)
          if (rewrite && (result.toolCalls?.length || capabilityNotice.hasLeakMarker(result.content) || !result.content?.trim())) {
            throw new Error('TURN_REWRITE_TEXT_REQUIRED')
          }
          if (result.content) {
            const { end, invalid } = (result.content === streamedContent ? scanRawTool : createRawToolGuard())(result.content, true)
            if (invalid && !result.toolCalls?.length) {
              const error = new Error('MODEL_TOOL_PROTOCOL_INVALID: 模型把工具调用写成了正文，未执行该调用。请重试或更换支持结构化工具调用的模型。')
              error.code = 'MODEL_TOOL_PROTOCOL_INVALID'
              throw error
            }
            if (invalid) result = { ...result, content: result.content.slice(0, end).trimEnd() }
          }
          const approvedRepair = directChat && require('../flow/sageflow-plan-repair').pendingRepair(this.hostOperationContext?.planSubmission)
          if (approvedRepair && (!result.toolCalls?.length || result.toolCalls.some(call =>
            call.function?.name === 'request_user_choice' && /继续|确认|执行/u.test(call.function.arguments || '')))) {
            const error = Error('PLAN_REPAIR_REQUIRED: 已确认清单尚有可修复项，必须自动修正并补齐，不能要求再次确认或输入继续。')
            error.code = 'PLAN_REPAIR_REQUIRED'
            throw error
          }
          const unfinishedPreparation = this.hostOperationContext?.stagedPlan?.operations?.length > 0 &&
            !this.hostOperationContext.planSubmission
          if (directChat && ['general', 'complex'].includes(this.sageflowWorkMode) && !result.toolCalls?.length &&
              this.hostOperationContext?.planSubmission?.result?.status !== 'rejected' &&
              (unfinishedPreparation || isContinuationHandoff(result.content))) {
            if (outputCorrections < limits.maxOutputCorrections && attempt + 1 < limits.maxAttempts) {
              const error = Error('MODEL_OUTPUT_LOOP: 原方案未完成，必须自动继续准备或执行；不可要求用户输入继续。必要选择使用 request_user_choice 卡片。')
              error.code = 'MODEL_OUTPUT_LOOP'
              throw error
            }
            // Reuse the existing conversation interaction channel if the model still yields.
            if (this.plugins.getTool('request_user_choice')) {
              result = { ...result, content: '原方案尚未完成，已保留进度。请选择下一步。', toolCalls: [{
                id: 'plan_continue_' + this.state.execution.id + '_' + iteration,
                type: 'function', function: { name: 'request_user_choice', arguments: JSON.stringify({
                  title: '继续原方案', prompt: '继续处理未完成动作，已成功步骤不重复执行。继续按钮不代替原清单的执行确认。',
                  options: [{ id: 'continue', label: '继续执行' }, { id: 'stop', label: '停止本次任务' }]
                }) }
              }] }
              streamedContent = ''
            }
          }
          if (planPolicy?.suppressRestatement && isProposalRestatement(result.content)) {
            if (!result.toolCalls?.length) {
              const error = Error('MODEL_OUTPUT_LOOP: 已展示或确认的方案被重复输出，必须直接推进执行或报告真实回执。')
              error.code = 'MODEL_OUTPUT_LOOP'
              throw error
            }
            // Preserve actual tool calls, but never persist or display the repeated document.
            result = { ...result, content: '' }
            streamedContent = ''
            this.emit({ type: 'status', text: '正在沿用原方案继续处理' })
          }
          if (!streamedContent && result.content) inspectOutput('content', result.content)
          if (attempt > 0) this.emit({ type: 'status', text: '模型已响应，继续执行' })
          lastError = null
          break
        } catch (error) {
          result = null
          lastError = error
          const invalidToolProtocol = error?.code === 'MODEL_TOOL_PROTOCOL_INVALID'
          const proposed = contracts.assertDecision(flow.retry({ error: error && error.message, code: invalidToolProtocol ? 'MODEL_OUTPUT_LOOP' : error?.code, toolsEnabled: this.state.execution.toolsEnabled, attempt, aborted: signal.aborted, contextLengthError: this.contextService.isContextLengthError(error) || this.contextService.isPromptRejection?.(error), outputCorrections, maxOutputCorrections: limits.maxOutputCorrections || 0 }), ['stop', 'without-tools', 'compact', 'reconnect', 'correct-output', 'regenerate-tools', 'repair-plan'])
          // Correction retries retain the existing unattended request/token budgets.
          let retry = unattended && !['reconnect', 'correct-output', 'regenerate-tools'].includes(proposed) || rewrite && proposed === 'compact' ? 'stop' : proposed
          if (directChat && retry === 'compact') {
            const recovered = this.contextService.recoverDirectHistory(this.messages.slice(1, historyEnd), directHistory, requestMessages, error)
            if (recovered) directHistory = recovered
            else {
              const reduced = this.contextService.compactDirectTools(activeMessages, historyEnd)
              if (reduced) {
                directActive = { messages: reduced.messages, through: this.messages.length }
                this.emit({ type: 'context:compressed', scope: 'active-turn', count: reduced.count, savedTokens: reduced.savedTokens })
              } else retry = 'stop'
            }
          }
          if (directChat && (this.contextService.isContextLengthError(error) || this.contextService.isPromptRejection?.(error))) {
            this.emit({ type: 'context:rejected', estimatedInputTokens: this.contextService.estimateMessagesTokens(requestMessages) +
              this.contextService.estimateTextTokens(JSON.stringify(requestTools)), contextWindow: requestSettings.contextWindowTokens,
              reservedOutputTokens: requestSettings.maxTokens, retry })
          }
          if (unattended && ['reconnect', 'correct-output', 'regenerate-tools'].includes(retry) && taskRequests >= unattended.maxRequests) {
            lastError = new Error('TASK_BUDGET_EXCEEDED: request/token budget')
            retry = 'stop'
          }
          if (attempt + 1 >= limits.maxAttempts) {
            if (retry === 'reconnect') lastError = new Error('MODEL_RECONNECT_EXHAUSTED: ' + String(error && error.message || error))
            retry = 'stop'
          }
          this.record(EVENTS.REQUEST_FAILED, { reason: String(error && error.message || error), decision: retry })
          /* telemetry：决策在抛错之后才算出，回填到已记录的失败请求上 */
          { const telemetry = this.plugins.get('telemetry'); if (telemetry && telemetry.collector) telemetry.collector.recordRetryDecision(String(this.sessionId || 'default'), requestId, retry) }
          if (retry === 'stop') {
            if (invalidToolProtocol && !signal.aborted) this.emit({ type: 'assistant:retry', requestId, reason: 'output-stopped', text: '已停止无效的工具调用输出，未执行该调用；已有工具回执仍保留。', delayMs: 0 })
            else if (error?.code === 'MODEL_OUTPUT_LOOP' && !signal.aborted) this.emit({ type: 'assistant:retry', requestId, reason: 'output-stopped', text: '已停止模型的重复输出；不会把口头承诺当作工具执行成功。请调整任务或更换模型后重试。', delayMs: 0 })
            break
          }
          const delayMs = retry === 'reconnect' ? ((limits.reconnectDelaysMs || [])[attempt] || 0) : 0
          const correctionNotice = invalidToolProtocol ? '模型把工具调用写成了正文，正在纠偏一次；不会重放已完成的工具步骤。' : '检测到模型重复描述操作，正在纠偏一次；不会重放已完成的工具步骤。'
          const text = retry === 'repair-plan' ? '正在沿用原确认自动修正剩余动作，已成功项不会重复执行。' : retry === 'regenerate-tools' ? '模型本段工具参数未生成完整，正在自动缩小分片重新准备；已完成操作不重复执行。' : retry === 'correct-output' ? correctionNotice : retry === 'reconnect'
            ? '模型连接中断，' + (delayMs ? (delayMs / 1000 + ' 秒后') : '即将') + '自动重连（第 ' + (attempt + 2) + '/' + limits.maxAttempts + ' 次）；不会重放已完成的工具步骤。'
            : (retry === 'without-tools' ? '模型不支持工具调用，正在重新生成本次回复。' :
              directChat ? '正在整理上下文，随后继续执行。' : '正在调整上下文并重新生成本次回复。')
          if (retry === 'compact' && directChat) this.emit({ type: 'status', text })
          if (retry === 'regenerate-tools' && !planPolicy?.suppressRestatement) {
            // Text already shown before the interrupted arguments remains useful.
            // Preserve it without committing any of that response's tool calls.
            const content = streamedContent || (typeof error.content === 'string' ? error.content : '')
            if (content && !capabilityNotice.hasLeakMarker(content) &&
                !(content === streamedContent ? scanRawTool : createRawToolGuard())(content, true).invalid) {
              this.appendMessage({ role: 'assistant', content, finishReason: 'length' })
              if (!holdProposal) this.emit({ type: 'assistant:message', requestId, text: content })
            }
          }
          // Uncommitted output belongs to the failed request, never to the next one.
          this.emit({ type: 'assistant:retry', requestId, reason: retry, text, attempt: attempt + 2, maxAttempts: limits.maxAttempts, delayMs })
          streamedThinking = ''
          streamedContent = ''
          dsmlSuppressed = false
          if (retry === 'repair-plan') continue
          if (retry === 'regenerate-tools') {
            toolCallCorrections += 1
            continue
          }
          if (retry === 'correct-output') {
            outputCorrections += 1
            correctedToolProtocol = invalidToolProtocol
            continue
          }
          if (retry === 'reconnect') {
            if (not(await waitForReconnect(delayMs, signal))) break
            this.emit({ type: 'status', text: '正在重新连接模型服务（第 ' + (attempt + 2) + '/' + limits.maxAttempts + ' 次）' })
            continue
          }
          if (retry === 'without-tools') {
            this.record(EVENTS.TOOLS_DISABLED, {})
            this.emit({ type: 'status', text: 'model does not support tools; continuing without tools' })
            continue
          }
          if (directChat) continue
          const changed = await this.compact({ force: true, aggressive: attempt > 0, signal, systemContent })
          if (not(changed)) {
            const hardChanged = await this.compact({ force: true, aggressive: true, hard: true, signal, systemContent })
            if (not(hardChanged)) break
          }
        }
      }
      if (signal.aborted) break
      if (not(result)) {
        // Only the first model step can fail without any earlier tool or steering effects.
        modelRequestFailed = Boolean(lastError && iteration === 0 && !steering.length && !this.steering?.length && this.messages.at(-1)?.role === 'user')
        throw (lastError || new Error('LLM_NO_RESULT'))
      }
      const assistant = { role: 'assistant', content: result.content || null,
        ...(rewrite ? { rewritten: true } : {}), ...(result.finishReason ? { finishReason: result.finishReason } : {}) }
      const calls = flow.normalizeCalls(result.toolCalls, this.state.execution.id + '_' + iteration)
      /* 内置 skill：模型把工具调用当正文打印时抢救成真实调用，走统一闸口 */
      if (assistant.content && capabilityNotice.hasLeakMarker(assistant.content)) {
        const rescued = this.skills.transformContent(assistant.content)
        const partitioned = partitionRecovered(rescued.recoveredCalls, (name) => this.plugins.getTool(name), this.settings.data.disabledPlugins)
        const missingTitles = partitioned.missing.map((item) => PLUGIN_TITLES[item.plugin] || item.plugin)
        const enabledRecovered = partitioned.enabled
        if (missingTitles.length > 0 && enabledRecovered.length === 0) {
          /* 全部缺失：不进执行循环、不显示原始内容，直接一句话说明 */
          const shortText = '\u5f53\u524d\u4e0d\u5177\u5907\u300c' + missingTitles.join('\u3001') + '\u300d\u80fd\u529b\uff0c\u76f8\u5173\u63d2\u4ef6\u5df2\u505c\u7528\uff1b\u5982\u9700\u4f7f\u7528\u8bf7\u5728 \u8bbe\u7f6e \u2192 \u63d2\u4ef6 \u4e2d\u91cd\u65b0\u5f00\u542f\u3002'
          assistant.content = shortText
          this.emit({ type: 'capability:missing', plugin: missingTitles.join(','), text: shortText })
        } else {
          assistant.content = rescued.text === '' ? null : rescued.text
          for (const enabledCall of enabledRecovered) calls.push(enabledCall)
          if (calls.length > 0 && not(assistant.tool_calls)) assistant.tool_calls = calls.slice()
          if (enabledRecovered.length > 0) {
            this.emit({ type: 'status', text: 'recovered ' + enabledRecovered.length + ' tool call(s) from text' })
          }
          if (missingTitles.length > 0) {
            this.emit({ type: 'capability:missing', plugin: missingTitles.join(','), text: '\u90e8\u5206\u8c03\u7528\u5df2\u8df3\u8fc7\uff1a\u7f3a\u5c11\u300c' + missingTitles.join('\u3001') + '\u300d\u80fd\u529b\uff08\u63d2\u4ef6\u5df2\u505c\u7528\uff09' })
          }
        }
      }
      /* 关键：assistant 必须携带 tool_calls，否则下一轮请求里 role:'tool' 消息没有前置 tool_calls，模型服务返回 400 */
      if (calls.length > 0) assistant.tool_calls = calls.slice()
      this.appendMessage(assistant)
      const awaitingManifest = directChat && ['general', 'complex'].includes(this.sageflowWorkMode) &&
        this.hostOperationContext?.hostPlanApproval === true && !this.hostOperationContext?.planSubmission
      const proposal = awaitingManifest && currentProposal(this, null, this.sageflowWorkMode)
      const proposalReady = awaitingManifest && isWorkProposal(this.sageflowWorkMode, proposal)
      const isDraft = awaitingManifest && (calls.length > 0 || result.finishReason === 'length' || proposalReady)
      if (assistant.content && !isDraft) this.emit({ type: 'assistant:message', requestId, text: assistant.content })
      if (proposalReady)
        this.hostOperationContext?.onPreparationTiming?.('proposal-ready')
      if (result.finishReason === 'length' && calls.length === 0 && assistant.content) {
        this.emit({ type: 'status', text: '模型本段输出未结束，正在接着补全；不会重复已完成操作。' })
        if (!systemContent.includes('<!--MODEL_OUTPUT_CONTINUE-->')) systemContent += '\n\n<!--MODEL_OUTPUT_CONTINUE-->上一段因供应商 length 原因截断。保留已输出内容，从断点接着完成当前方案或回答，不重复开头、不重新列已完成的表格、不把截断当作完成。原任务与授权范围保持不变。'
        this.saveSession()
        continue
      }
      if (isDraft && calls.length === 0 && proposalReady) {
        this.emit({ type: 'status', text: '正在整理可执行清单，完成后显示方案与确认卡' })
        this.saveSession()
        continue
      }
      const action = contracts.assertDecision(flow.next({ phase: 'assistant', execution: this.state.execution, calls, deniedCount: this.state.execution.deniedCount, maxDenied: limits.maxDenied, aborted: signal.aborted }), ['cancel', 'complete', 'tools', 'blocked'])
      if (action === 'cancel') { flowCancelled = true; break }
      if (action === 'blocked') {
        this.record(EVENTS.BLOCK, { reason: 'flow policy blocked execution' })
        this.emit({ type: 'done', text: assistant.content || '' })
        return
      }
      if (action === 'complete') {
        if (this.steering?.length && this.state.execution.step < maxIterations) continue
        const finalText = assistant.content || streamedThinking || ''
        if (not(assistant.content) && streamedThinking) {
          this.emit({ type: 'assistant:message', requestId, text: streamedThinking })
        }
        if (not(assistant.content) && not(streamedThinking)) {
          this.emit({ type: 'assistant:message', requestId, text: 'The model returned no final content. Check the tool results or try again.' })
        }
        this.record(EVENTS.COMPLETE, {})
        this.saveSession()
        this.emit({ type: 'done', text: finalText })
        return
      }
      for (const call of calls) {
        if (signal.aborted) break
        const name = call.function.name
        const args = safeJsonParse(call.function.arguments)
        this.record(EVENTS.TOOL_START, { id: call.id, name })
        this.emit({ type: 'tool:start', requestId, id: call.id, name, args: args || {} })
        let toolResult = ''
        if (unattended && unattended.maxToolCalls && ++taskToolCalls > unattended.maxToolCalls) {
          toolResult = 'DENIED: unattended tool call limit reached'
        } else if (not(args)) {
          toolResult = 'ERROR: invalid JSON arguments for ' + name
        } else {
          try {
            this.plugins.events.emit('tool:before', { name, args, agent: this })
            toolResult = await this.plugins.executeTool(name, args, {
              workspaceRoot: this.workspaceRoot,
              settings: this.settings.data,
              signal,
              approve: this.approve,
              agent: this,
              toolCallId: call.id
            })
            this.plugins.events.emit('tool:after', { name, args, result: toolResult, agent: this })
          } catch (error) {
            toolResult = 'ERROR: ' + error.message
            this.plugins.events.emit('tool:error', { name, args, error, agent: this })
          }
        }
        const resultText = String(toolResult)
        const toolContent = directChat ? resultText : resultText.slice(0, MAX_TOOL_RESULT)
        if (resultText.startsWith('DISABLED:')) {
          /* 能力缺失：弹窗提示用户（思考流同步留痕） */
          const pluginMatch = resultText.match(/disabled plugin (\S+)/)
          const pluginName = pluginMatch ? pluginMatch[1] : ''
          const noticeText = '\u63d2\u4ef6\u300c' + (pluginName || 'unknown') + '\u300d\u5df2\u505c\u7528\uff0c\u5de5\u5177 ' + name + ' \u65e0\u6cd5\u6267\u884c\uff1b\u5982\u9700\u8be5\u80fd\u529b\u8bf7\u5230\u8bbe\u7f6e\u2192\u63d2\u4ef6\u91cd\u65b0\u5f00\u542f'
          this.emit({ type: 'capability:missing', plugin: pluginName, text: noticeText })
        }
        this.appendMessage({ role: 'tool', tool_call_id: call.id, content: toolContent })
        const outcome = flow.outcome(toolContent, signal.aborted)
        this.record(EVENTS.TOOL_END, { id: call.id, name, outcome })
        this.emit({ type: 'tool:result', id: call.id, name, outcome, result: toolContent })
        this.saveSession()
        if (name === 'request_user_choice' && call.id.startsWith('plan_continue_')) {
          const choice = safeJsonParse(toolContent)
          if (choice?.choiceId !== 'continue') { flowCancelled = true; break }
        }
        if (unattended && ['denied', 'disabled'].includes(outcome)) {
          for (const skipped of calls.slice(calls.indexOf(call) + 1)) this.appendMessage({ role: 'tool', tool_call_id: skipped.id, content: 'DENIED: unattended batch halted after blocked operation' })
          break
        }
      }
      if (flowCancelled) break
      // A successful approved manifest needs no extra model round to restate its
      // receipts. Reuse the existing durable UI tool and permission/state path.
      const lastTool = this.messages[this.messages.length - 1]
      const lastPlanReceipt = lastTool?.role === 'tool' && safeJsonParse(lastTool.content)
      const finishedPlan = directChat && !signal.aborted && !this.steering?.length && calls.length === 1 &&
        calls[0].function.name === 'host__hesyn__hesyn_plan' &&
        lastTool.tool_call_id === calls[0].id && lastPlanReceipt?.status === 'succeeded' &&
        lastPlanReceipt.planId === this.hostOperationContext?.planSubmission?.plan?.planId &&
        require('../flow/sageflow-plan-result').planResult(this.hostOperationContext?.planSubmission, this.state.execution.id, this.hostOperationContext?.capabilityTitles)
      if (finishedPlan) {
        let published = false
        const renderer = this.rendererCapabilities
        if (renderer?.versions?.includes(2) && ['column', 'text', 'table'].every(kind => renderer.components?.includes(kind))) {
          const id = 'plan_result_' + this.state.execution.id
          const args = { operation: 'create', expectedRevision: 0, surface: finishedPlan.surface }
          this.appendMessage({ role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name: 'render_ui', arguments: JSON.stringify(args) } }] })
          this.record(EVENTS.TOOL_START, { id, name: 'render_ui' })
          let output
          try {
            output = await this.plugins.executeTool('render_ui', args, { workspaceRoot: this.workspaceRoot,
              settings: this.settings.data, signal, approve: this.approve, agent: this, toolCallId: id })
            published = safeJsonParse(output)?.recorded === true
          } catch (error) { output = 'ERROR: ' + error.message }
          this.appendMessage({ role: 'tool', tool_call_id: id, content: String(output) })
          this.record(EVENTS.TOOL_END, { id, name: 'render_ui', outcome: published ? 'success' : 'error' })
        }
        if (!published) {
          this.appendMessage({ role: 'assistant', content: finishedPlan.text })
          this.emit({ type: 'assistant:message', requestId, text: finishedPlan.text })
        }
        this.record(EVENTS.COMPLETE, {})
        this.saveSession()
        this.emit({ type: 'done', text: finishedPlan.text })
        return
      }
      const afterTools = contracts.assertDecision(flow.next({ phase: 'tools', execution: this.state.execution, calls, deniedCount: this.state.execution.deniedCount, maxDenied: limits.maxDenied, aborted: signal.aborted }), ['cancel', 'complete', 'tools', 'blocked'])
      if (afterTools === 'cancel') { flowCancelled = true; break }
      if (afterTools === 'complete') {
        if (this.steering?.length && this.state.execution.step < maxIterations) continue
        this.record(EVENTS.COMPLETE, {})
        this.emit({ type: 'done', text: assistant.content || '' })
        return
      }
      if (afterTools === 'blocked') {
        const text = unattended ? '无人值守任务遇到未授权操作，已拒绝并停止，请查看被拦截的操作。' : 'Permission mode is read-only, so file writes and commands are blocked. Please switch the permission mode to Workspace edit or Full access and try again.'
        const finalMessage = { role: 'assistant', content: text }
        this.appendMessage(finalMessage)
        this.record(EVENTS.BLOCK, { reason: 'repeated permission denial' })
        this.emit({ type: 'assistant:message', text })
        this.saveSession()
        this.emit({ type: 'done', text })
        return
      }
    }
    if (signal.aborted || flowCancelled) {
      this.record(timedOut ? EVENTS.TIMEOUT : EVENTS.CANCEL, { reason: timedOut ? 'turn deadline reached' : (flowCancelled ? 'flow policy cancelled execution' : 'aborted') })
      this.emit({ type: 'status', text: timedOut ? 'turn deadline reached' : (flowCancelled ? 'stopped by flow policy' : 'stopped by user') })
    } else {
      this.record(EVENTS.EXHAUST, { reason: 'step limit reached' })
      this.emit({ type: 'status', text: 'reached max iterations' })
    }
  } catch (error) {
    if (this.running) {
      try {
        const outcome = timedOut ? EVENTS.TIMEOUT : (signal.aborted || error?.message === 'ABORTED') ? EVENTS.CANCEL : EVENTS.FAIL
        const retryable = outcome === EVENTS.FAIL && modelRequestFailed && validRetryWorkspace(retryWorkspace)
        this.record(outcome, { reason: String(error.message || error), ...(retryable ? { retryWorkspace } : {}) })
      } catch (persistenceError) {
        this.emit({ type: 'error', message: persistenceError.message, ...(retry ? { retryRequestId: retry.requestId } : {}) })
      }
    }
    if (signal.aborted || (error && error.message === 'ABORTED')) {
      this.emit({ type: 'status', text: timedOut ? 'turn deadline reached' : (flowCancelled ? 'stopped by flow policy' : 'stopped by user') })
    } else {
      const friendly = directChat && this.contextService.contextFailureMessage?.(error)
      const event = friendly
        ? { type: 'error', code: 'CONTEXT_RECOVERY_BLOCKED', message: friendly, diagnostic: String(error.message || error) }
        : { type: 'error', message: error && error.message ? error.message : String(error) }
      this.emit(retry ? { ...event, retryRequestId: retry.requestId } : event)
    }
  } finally {
    const deferred = this.steering
    this.steering = null
    for (const text of deferred || []) this.emit({ type: 'user:steer-deferred', text })
    if (deadline) clearTimeout(deadline)
    if (started) this.saveSession()
    this.abortController = null
    this.plugins.events.emit('agent:afterRun', { agent: this })
    const completedMessages = this.messages
    const completedMemory = this.memory
    const stoppedInput = this.state.execution.status === 'cancelled' ? completedMessages[inputIndex] : null
    const stoppedUserIndex = stoppedInput?.role === 'user' && (stoppedInput.content === inputContent ||
      JSON.stringify(stoppedInput.content) === JSON.stringify(inputContent)) ? inputIndex : undefined
    const completion = started
      ? { type: 'finished', messages: completedMessages, memory: completedMemory, execution: this.state.execution,
          ui: require('../contracts/generative-ui-interaction').snapshot(this.state, this.sessionId || ''),
          ...(stoppedUserIndex === undefined ? {} : { stoppedUserIndex }) }
      : { type: 'finished' }
    this.emit(retry ? { ...completion, retryRequestId: retry.requestId, ...(rewrite ? { rewrite: true } : {}) } : completion)
    /* 完整历史由渲染层持有，并会在下一次 run 重新传入。空闲 worker 只需要保留
       浏览器等会话资源；继续攥着几 MB 的消息数组会让 maxWorkers 倍增常驻内存。 */
    this.releaseConversation()
  }
}

module.exports = { run }
