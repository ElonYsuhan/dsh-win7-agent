'use strict'

// Trusted Service policy, not instructions supplied by Host business context.
// Uses the existing Agent loop, conversation history and permission checks.
const HESYN_WORKFLOW_INSTRUCTIONS = `HESYN 场景编辑工作流程：
- 创建、修订或只读验证工作流时直接使用流程工具。保存工作流定义不执行场景写入。启动已定义工作流时沿用节点授权。
- 用户已明确要求执行且目标和必要参数齐全时，直接提交场景操作。目标有歧义或缺关键参数时，集中询问。仍遵守现有工具审批、会话授权和宿主要求的确认；“继续”只延续原任务范围。
- 优先使用用户指令和会话中已有的附件解析结果。需要续读已上传的文件时用 attachment_read，并使用附件 ID。用户仅给本机路径时，请他上传文件。修改已有场景时，只查询相关对象和轨道，缺少能力参数定义时再查对应能力。用户要求使用知识库或缺少必要背景时再选一个合适的检索工具。
- 只使用会话已暴露的工具。存在宿主场景批量工具时，优先一次提交同一项目的实体、动画和字幕变更。存在依赖时按工具定义关联新建对象；必需的真实 ID 还未知且工具没有引用机制时分批。创建时直接填写已知属性。旧宿主仅提供单项入口时，按必要依赖执行。
- 使用真实 ID、项目版本和操作回执。回执已提供足够结果时无需逐项回读。网络失败不代表操作未发生，不自动重放不确定的写入，先查回执或相关场景。分别报告已应用、已保存和画面就绪，未确认的状态明确说明。
- 用户要求核对相机轨道或画面时，在有关时间点读取实际画面。仅依据已取得的图片判断构图、遮挡和主体是否出画。确认需调整后再写入，不默认修改用户场景。`

function hesynWorkflowPrompt(repository, context) {
  const binding = context && context.serviceBinding
  const session = binding && repository.data.sessions[binding.id] === binding ? binding : null
  return session && Object.keys(session.tools || {}).some(name => name.endsWith('__hesyn_call'))
    ? HESYN_WORKFLOW_INSTRUCTIONS : ''
}
module.exports = { HESYN_WORKFLOW_INSTRUCTIONS, hesynWorkflowPrompt }
