'use strict'

// 远程会话只注入实际可用的能力提示；压缩完整流程索引，降低本地小模型的预填充耗时。
const DROP = [
  /Built-in mcp__documents/,
  /Knowledge associated with this conversation/,
  /A live capability directory is available/,
  /For multi-step tasks, publish a concise plan/,
  /adaptive_plan and adaptive_recommend/,
  /设计依赖外部接口的流程时/,
  /For workflow design use the bundled process-design guide/
]

function compactWorkflows(line) {
  const marker = 'SAVED_WORKFLOWS_JSON:'
  const index = line.indexOf(marker)
  if (index < 0) return line
  try {
    const data = JSON.parse(line.slice(index + marker.length))
    return '远程会话可启动已保存流程；仅在用户明确要求时调用 workflow_run。SAVED_WORKFLOWS_JSON:' + JSON.stringify({
      workflows: (data.workflows || []).map(item => ({ id: item.id, name: item.name, revision: item.revision })),
      total: data.total,
      truncated: data.truncated
    })
  } catch (_) { return line }
}

function filterServicePrompt(text) {
  return String(text || '')
    .split('\n')
    .filter(line => !DROP.some(pattern => pattern.test(line)))
    .map(compactWorkflows)
    .join('\n')
}

module.exports = { filterServicePrompt }
