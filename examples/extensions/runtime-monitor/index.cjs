'use strict'

/**
 * dsh.runtime-monitor — Agent Runtime Monitor 只读查询包（.plugin.pgk）
 *
 * 能力边界（如实声明，不夸大）：
 *   1. 本包**不自建采集**。所有数字来自宿主已挂载的 telemetry 服务
 *      （ctx.get('telemetry')），即 Cordis waterfall 上采到的真实事件。
 *      本包不注册任何采集 listener、不建事件总线、不新增模型调用入口。
 *   2. 本包**只读**。只调用 repository.get / list 与 collector.snapshot，
 *      不触碰 record / drop / dispose / recordRetryDecision。
 *   3. 本包**不能注入前端 UI**（包规范明确：前端不加载包内 HTML/JS）。
 *      状态栏三指标与浮动面板随宿主 renderer 发布；本包提供的是
 *      同一份数据的 text / json / svg 报表出口，供对话内直接查看。
 *   4. 口径纪律：Token 与 TPS 仅 provider 真实口径展示，未获取到一律 —；
 *      上下文恒为估算并标注「非供应商计费数据」；0 只在确为 0 时显示。
 *   5. 隐私：只输出数值与状态标签，不输出提示词、密钥、供应商地址、
 *      工作区路径、工具参数与工具返回内容。
 *
 * 零生产依赖、零网络、零运行时下载；仅使用 Node 16.17.1 已有 API。
 */

var DASH = '\u2014'
var MAX_RECENT = 50

/* ---------------------------------------------------------- 取值与格式化 */

function isNil(value) {
  return value === null || value === undefined
}

function num(value) {
  if (isNil(value)) return null
  var n = Number(value)
  return Number.isFinite(n) ? n : null
}

/** 千分位整数；null → — */
function fmtInt(value) {
  var n = num(value)
  if (n === null) return DASH
  var neg = n < 0
  var s = String(Math.round(Math.abs(n)))
  var out = ''
  while (s.length > 3) {
    out = ',' + s.slice(-3) + out
    s = s.slice(0, -3)
  }
  return (neg ? '-' : '') + s + out
}

/** 保留一位小数；null → — */
function fmtOne(value) {
  var n = num(value)
  return n === null ? DASH : n.toFixed(1)
}

/** 耗时自动单位：ms → s → min */
function fmtDuration(value) {
  var n = num(value)
  if (n === null) return DASH
  if (n < 1000) return Math.round(n) + ' ms'
  if (n < 60000) return (n / 1000).toFixed(1) + ' s'
  var m = Math.floor(n / 60000)
  var sec = Math.round((n % 60000) / 1000)
  return m + ' min ' + sec + ' s'
}

/** 百分比（入参 0~1）；null → — */
function fmtPct(value) {
  var n = num(value)
  if (n === null) return DASH
  return (n * 100).toFixed(1) + '%'
}

/**
 * 口径判定：会话级用 dataClass，turn/请求级用 source（宿主 collector 原字段）。
 * 只有 'provider' 才算真实计量，其余（estimate/unknown）一律不展示数字。
 */
function usageClass(usage) {
  if (isNil(usage)) return 'unknown'
  return usage.dataClass || usage.source || 'unknown'
}

function providerTokens(usage) {
  if (usageClass(usage) !== 'provider') {
    return { ok: false, prompt: null, completion: null, total: null, cacheRead: null, cacheHitRate: null }
  }
  return {
    ok: true,
    prompt: num(usage.promptTokens),
    completion: num(usage.completionTokens),
    total: num(usage.totalTokens),
    cacheRead: num(usage.cacheReadTokens),
    cacheHitRate: num(usage.cacheHitRate)
  }
}

function lastOf(list) {
  return Array.isArray(list) && list.length > 0 ? list[list.length - 1] : null
}

/* ---------------------------------------------------------- 视图构建 */

/**
 * 把一份会话 metrics 收成展示视图。
 * 字段名对齐宿主 collector 的 sessionMetrics 输出（经第三阶段 e2e 验证）。
 */
function buildView(metrics) {
  var turns = Array.isArray(metrics.turns) ? metrics.turns : []
  var turn = lastOf(turns)
  var context = metrics.context || {}

  var turnTok = providerTokens(turn ? turn.usage : null)
  var sessTok = providerTokens(metrics.usage)

  /* TPS：本轮优先，本轮无则退回会话口径；仅 provider 有效 */
  var tpsRaw = null
  var tpsClass = 'unknown'
  if (turn && num(turn.tps) !== null) {
    tpsRaw = num(turn.tps)
    tpsClass = turn.tpsDataClass || 'unknown'
  } else if (num(metrics.tps) !== null) {
    tpsRaw = num(metrics.tps)
    tpsClass = 'provider'
  }
  var tps = tpsClass === 'provider' ? tpsRaw : null

  var requests = turn && Array.isArray(turn.requests) ? turn.requests : []
  var tools = turn && Array.isArray(turn.tools) ? turn.tools : []

  return {
    sessionId: metrics.sessionId,
    running: Boolean(metrics.running),
    lifecycle: metrics.lifecycle || null,
    turnStatus: turn ? (turn.status || null) : null,
    turnCount: metrics.turnCount || 0,
    steps: metrics.steps || 0,

    /* 本轮 Token（provider 口径） */
    turnPrompt: turnTok.prompt,
    turnCompletion: turnTok.completion,
    turnTotal: turnTok.total,
    turnCacheRead: turnTok.cacheRead,
    turnIsProvider: turnTok.ok,

    /* 会话累计 Token */
    sessionPrompt: sessTok.prompt,
    sessionCompletion: sessTok.completion,
    sessionTotal: sessTok.total,
    sessionCacheHitRate: sessTok.cacheHitRate,
    sessionIsProvider: sessTok.ok,

    /* TPS */
    tps: tps,
    tpsDataClass: tpsClass,

    /* 上下文：恒为估算 */
    contextTokens: num(context.totalTokens),
    contextMethod: context.method || 'estimated',
    contextSystem: num(context.systemTokens),
    contextToolDefs: num(context.toolDefinitionTokens),
    contextConversation: num(context.conversationTokens),
    contextMessages: context.messageCount || 0,
    contextTools: context.toolCount || 0,

    /* 请求与工具 */
    modelRequests: metrics.modelRequests || 0,
    modelFailed: metrics.modelFailed || 0,
    modelCancelled: metrics.modelCancelled || 0,
    toolCalls: metrics.toolCalls || 0,
    toolFailed: metrics.toolFailed || 0,
    retries: metrics.retries || 0,
    modelDurationMs: num(metrics.modelDurationMs),
    toolDurationMs: num(metrics.toolDurationMs),

    /* 本轮明细 */
    turnRequests: requests.map(function (r) {
      return {
        requestId: r.requestId || null,
        step: num(r.step),
        attempt: num(r.attempt),
        status: r.status || null,
        model: r.model || null,
        ttftMs: num(r.ttftMs),
        durationMs: num(r.durationMs),
        tps: num(r.tps),
        tpsDataClass: r.tpsDataClass || 'unknown',
        totalTokens: usageClass(r.usage) === 'provider' ? num(r.usage.totalTokens) : null,
        errorKind: r.errorKind || null,
        retryDecision: r.retryDecision || null,
        toolCallCount: r.toolCallCount || 0
      }
    }),
    turnTools: tools.map(function (t) {
      return {
        toolName: t.toolName || null,
        status: t.status || null,
        durationMs: num(t.durationMs),
        resultBytes: num(t.resultBytes),
        errorKind: t.errorKind || null
      }
    })
  }
}

/* ---------------------------------------------------------- 报表 */

function reportText(v, recent, windowTokens) {
  var lines = []
  lines.push('Agent Runtime Monitor（只读，数据未持久化）')
  lines.push('  会话：' + String(v.sessionId || DASH) +
    '  状态：' + (v.running ? '运行中' : (v.turnStatus || DASH)) +
    '  轮次：' + v.turnCount)

  lines.push('  Token（本轮）：' + (v.turnIsProvider
    ? fmtInt(v.turnPrompt) + ' / ' + fmtInt(v.turnCompletion) + '（输入 / 输出，provider 口径）'
    : DASH + '（本轮无 provider usage）'))
  lines.push('  Token（会话）：' + (v.sessionIsProvider
    ? fmtInt(v.sessionPrompt) + ' / ' + fmtInt(v.sessionCompletion) +
      '，缓存命中 ' + fmtPct(v.sessionCacheHitRate)
    : DASH + '（无 provider usage）'))

  lines.push('  TPS：' + (v.tps === null
    ? DASH + '（仅 provider 口径有效时展示）'
    : fmtOne(v.tps) + ' tokens/s'))

  var ratio = occupancyRatio(v.contextTokens, windowTokens)
  lines.push('  上下文：' + (v.contextTokens === null
    ? DASH
    : fmtInt(v.contextTokens) + ' tokens' +
      (ratio === null ? '' : '（占窗口 ' + fmtPct(ratio) + '）') +
      '（估算，非供应商计费数据）'))
  if (v.contextTokens !== null) {
    lines.push('    系统 ' + fmtInt(v.contextSystem) +
      ' · 工具定义 ' + fmtInt(v.contextToolDefs) +
      ' · 对话 ' + fmtInt(v.contextConversation) +
      ' · 消息 ' + v.contextMessages + ' 条 · 工具 ' + v.contextTools + ' 个')
  }

  lines.push('  模型请求：' + v.modelRequests + ' 次（失败 ' + v.modelFailed +
    '，取消 ' + v.modelCancelled + '，重试 ' + v.retries + '）' +
    '  累计耗时 ' + fmtDuration(v.modelDurationMs))
  lines.push('  工具调用：' + v.toolCalls + ' 次（失败 ' + v.toolFailed + '）' +
    '  累计耗时 ' + fmtDuration(v.toolDurationMs))

  if (recent > 0 && v.turnRequests.length > 0) {
    var tail = v.turnRequests.slice(-recent)
    lines.push('  本轮请求明细（最近 ' + tail.length + ' 条）：')
    for (var i = 0; i < tail.length; i += 1) {
      var r = tail[i]
      lines.push('    step ' + (r.step === null ? DASH : r.step) +
        ' / attempt ' + (r.attempt === null ? DASH : r.attempt) +
        '  ' + (r.status || DASH) +
        '  TTFT ' + fmtDuration(r.ttftMs) +
        '  耗时 ' + fmtDuration(r.durationMs) +
        '  TPS ' + (r.tpsDataClass === 'provider' ? fmtOne(r.tps) : DASH) +
        '  tokens ' + fmtInt(r.totalTokens) +
        (r.errorKind ? '  错误 ' + r.errorKind : '') +
        (r.retryDecision ? '  决策 ' + r.retryDecision : ''))
    }
  }
  if (recent > 0 && v.turnTools.length > 0) {
    var tt = v.turnTools.slice(-recent)
    lines.push('  本轮工具明细（最近 ' + tt.length + ' 条）：')
    for (var j = 0; j < tt.length; j += 1) {
      var t = tt[j]
      lines.push('    ' + (t.toolName || DASH) + '  ' + (t.status || DASH) +
        '  耗时 ' + fmtDuration(t.durationMs) +
        '  结果 ' + (t.resultBytes === null ? DASH : fmtInt(t.resultBytes) + ' B') +
        (t.errorKind ? '  错误 ' + t.errorKind : ''))
    }
  }
  return lines.join('\n')
}

function escapeXml(value) {
  return String(isNil(value) ? '' : value).replace(/[&<>"']/g, function (c) {
    if (c === '&') return '&amp;'
    if (c === '<') return '&lt;'
    if (c === '>') return '&gt;'
    if (c === '"') return '&quot;'
    return '&#39;'
  })
}

/** 上下文占用环：r=28、stroke=6、dasharray = C×pct/100、rotate(-90 32 32) */
function ringSvg(ratio, radius, stroke, color) {
  var r = radius || 28
  var w = stroke || 6
  var c = 2 * Math.PI * r
  var p = isNil(ratio) ? 0 : Math.max(0, Math.min(1, ratio))
  var dash = (c * p) / 100
  return '<circle cx="32" cy="32" r="' + r + '" fill="none" stroke="#3a4048" stroke-width="' + w + '"/>' +
    '<circle cx="32" cy="32" r="' + r + '" fill="none" stroke="' + color + '" stroke-width="' + w +
    '" stroke-linecap="round" stroke-dasharray="' + dash.toFixed(2) + ' ' + (c - dash).toFixed(2) +
    '" transform="rotate(-90 32 32)"/>'
}

/**
 * 占用比例：估算上下文 / 窗口。
 * 窗口未知或 <=0，或估算值缺失 → null（环留空、显示 —，绝不猜）。
 */
function occupancyRatio(contextTokens, windowTokens) {
  var c = num(contextTokens)
  var w = num(windowTokens)
  if (c === null || w === null || w <= 0) return null
  return Math.max(0, Math.min(1, c / w))
}

function ringColor(ratio) {
  if (ratio === null) return '#8a8f98'
  if (ratio >= 0.9) return '#e5484d'
  if (ratio >= 0.75) return '#f5a524'
  return '#30a46c'
}

function reportSvg(v, windowTokens) {
  var ratio = occupancyRatio(v.contextTokens, windowTokens)
  var ctxColor = ringColor(ratio)
  var ctxLabel = v.contextTokens === null
    ? DASH
    : fmtInt(v.contextTokens) + (ratio === null ? '' : '（' + fmtPct(ratio) + '）')
  var tokLine = (v.turnIsProvider || v.sessionIsProvider)
    ? '本轮 ' + fmtInt(v.turnPrompt) + ' / ' + fmtInt(v.turnCompletion) +
      ' · 会话 ' + fmtInt(v.sessionPrompt) + ' / ' + fmtInt(v.sessionCompletion)
    : '本轮与会话均无 provider usage'
  var tpsLabel = v.tps === null ? DASH : fmtOne(v.tps)
  var rows = [
    { k: '上下文（估算）', v: ctxLabel + (v.contextTokens === null ? '' : ' tokens') },
    { k: 'TPS（provider 口径）', v: tpsLabel + (v.tps === null ? '' : ' tok/s') },
    { k: '模型请求', v: String(v.modelRequests) + '（失败 ' + v.modelFailed + '）' },
    { k: '工具调用', v: String(v.toolCalls) + '（失败 ' + v.toolFailed + '）' }
  ]
  var body = ''
  for (var i = 0; i < rows.length; i += 1) {
    var y = 96 + i * 22
    body += '<text x="84" y="' + y + '" fill="#9aa3ae" font-size="11">' + escapeXml(rows[i].k) + '</text>' +
      '<text x="388" y="' + y + '" fill="#e8ebef" font-size="11" text-anchor="end">' +
      escapeXml(rows[i].v) + '</text>'
  }
  return '<svg viewBox="0 0 400 190" width="400" height="190" xmlns="http://www.w3.org/2000/svg"' +
    ' font-family="Segoe UI, Microsoft YaHei, sans-serif">' +
    '<rect x="0" y="0" width="400" height="190" rx="12" fill="#1c1f24" stroke="#2e343c"></rect>' +
    '<g transform="translate(16,16)">' + ringSvg(ratio, 28, 6, ctxColor) + '</g>' +
    '<text x="84" y="34" fill="#e8ebef" font-size="15" font-weight="600">Runtime Monitor</text>' +
    '<text x="84" y="54" fill="#9aa3ae" font-size="11">' + escapeXml(tokLine) + '</text>' +
    '<text x="84" y="72" fill="#8a929c" font-size="10">' +
      escapeXml('会话 ' + String(v.sessionId || DASH) + ' · ' + (v.running ? '运行中' : (v.turnStatus || '空闲'))) +
    '</text>' +
    body +
    '<text x="16" y="178" fill="#8a929c" font-size="10">' +
      '上下文为估算值，非供应商计费数据 · Token/TPS 仅 provider 口径 · 数据未持久化' +
    '</text>' +
    '</svg>'
}

/* ---------------------------------------------------------- 会话解析 */

/** 优先显式参数 → 工具上下文里的会话 → 最近一个已知会话 */
function resolveSession(repository, args, context) {
  var explicit = args && !isNil(args.session) ? String(args.session) : ''
  if (explicit) return explicit
  var fromCtx = context && context.agent && context.agent.sessionId
    ? String(context.agent.sessionId) : ''
  if (fromCtx) return fromCtx
  var ids = repository.list()
  return ids.length > 0 ? String(ids[ids.length - 1]) : ''
}

/* ---------------------------------------------------------- 插件本体 */

module.exports = {
  name: 'dsh.runtime-monitor',
  version: '1.0.0',
  description: '只读复用宿主 telemetry 采集层，输出运行时 Token/TPS/上下文/工具监控报表。',
  cordis: true,
  inject: ['tools', 'telemetry'],

  apply: function (ctx) {
    /* 只读取服务引用，不持有 collector 的写方法 */
    function readRepository() {
      var tele = ctx.get('telemetry')
      if (isNil(tele) || isNil(tele.repository)) return null
      return tele.repository
    }

    ctx.effect(function () {
      return ctx.tools.register({
        name: 'runtime_monitor_report',
        plugin: 'dsh.runtime-monitor',
        permission: 'read',
        description: '查询 Agent 运行时监控指标（只读，复用宿主 telemetry 采集层）。' +
          'Token 与 TPS 仅 provider 真实口径展示，未获取到显示 —；上下文为估算值且非计费口径。' +
          '不输出提示词、密钥、地址、路径与工具参数。format 可选 text/json/svg。',
        parameters: {
          type: 'object',
          properties: {
            format: { type: 'string', enum: ['text', 'json', 'svg'], description: '输出格式，默认 text。' },
            session: { type: 'string', description: '会话 id；省略则用当前会话或最近一个已知会话。' },
            recent: { type: 'integer', minimum: 0, maximum: 50, description: '附带最近 N 条明细，默认 0。' }
          }
        },
        execute: async function (args, context) {
          var repository = readRepository()
          if (isNil(repository)) {
            return '运行时监控不可用：宿主 telemetry 服务未加载。'
          }
          var sessionId = resolveSession(repository, args, context)
          if (!sessionId) return '运行时监控：暂无会话数据。'
          var metrics = repository.get(sessionId)
          if (isNil(metrics)) return '运行时监控：会话 ' + sessionId + ' 无采集数据。'

          var view = buildView(metrics)
          var format = (args && args.format) || 'text'
          var recent = Math.max(0, Math.min(MAX_RECENT, Number(args && args.recent) || 0))
          /* 窗口值只从宿主 settings 读；拿不到就不显示占用比例（不猜） */
          var windowTokens = context && context.settings
            ? context.settings.contextWindowTokens : null
          if (format === 'svg') return reportSvg(view, windowTokens)
          if (format === 'json') {
            return JSON.stringify({
              session: sessionId,
              contextWindowTokens: num(windowTokens),
              occupancyRatio: occupancyRatio(view.contextTokens, windowTokens),
              view: view,
              recent: recent
            }, null, 2)
          }
          return reportText(view, recent, windowTokens)
        }
      })
    })

    ctx.effect(function () {
      return ctx.tools.register({
        name: 'runtime_monitor_sessions',
        plugin: 'dsh.runtime-monitor',
        permission: 'read',
        description: '列出当前有采集数据的会话及其关键指标（只读，不含任何文本内容）。',
        parameters: { type: 'object', properties: {} },
        execute: async function () {
          var repository = readRepository()
          if (isNil(repository)) return '运行时监控不可用：宿主 telemetry 服务未加载。'
          var ids = repository.list()
          if (ids.length === 0) return '运行时监控：暂无会话数据。'
          var lines = ['运行时监控会话列表（只读，数据未持久化）']
          for (var i = 0; i < ids.length; i += 1) {
            var m = repository.get(ids[i])
            if (isNil(m)) continue
            var v = buildView(m)
            lines.push('  ' + v.sessionId +
              '  ' + (v.running ? '运行中' : (v.turnStatus || '空闲')) +
              '  轮次 ' + v.turnCount +
              '  请求 ' + v.modelRequests + '（失败 ' + v.modelFailed + '）' +
              '  工具 ' + v.toolCalls + '（失败 ' + v.toolFailed + '）' +
              '  上下文 ' + fmtInt(v.contextTokens) + '（估算）' +
              '  TPS ' + (v.tps === null ? DASH : fmtOne(v.tps)))
          }
          return lines.join('\n')
        }
      })
    })
  }
}

/* 纯函数导出，仅供测试与宿主复用；扩展加载器只读 name/version/apply。 */
module.exports._internals = {
  fmtInt: fmtInt,
  fmtOne: fmtOne,
  fmtDuration: fmtDuration,
  fmtPct: fmtPct,
  usageClass: usageClass,
  providerTokens: providerTokens,
  buildView: buildView,
  reportText: reportText,
  reportSvg: reportSvg,
  ringSvg: ringSvg,
  escapeXml: escapeXml
}
