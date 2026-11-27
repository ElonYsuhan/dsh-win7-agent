'use strict'

const fs = require('fs')
const path = require('path')
const { SKILLS_ROOT, stripFrontmatter } = require('../agent/md-skills')

const WORK_ENTRY_ID = '01-app-builtin/sageflow-work-entry'
const MODE_TITLES = { simple: '简单指令', general: '一般操作', complex: '复杂流程' }

function selectWork(text, context, canDispatch) {
  const command = text.trim()
  if (canDispatch) {
    if (/^(?:查看项目列表|列出(?:所有)?项目|有哪些项目)[。？?！!]?$/u.test(command) &&
        Array.isArray(context.capabilities) &&
        context.capabilities.some(item => item?.id === 'project.list' && item.available === true)) {
      return { mode: 'simple', capabilityId: 'project.list', input: {} }
    }
    const ordinal = /^(?:是的[，,]\s*)?(?:进入(?:到)?|打开|切换到)第\s*([1-9]\d?|100|[一二三四五六七八九十])\s*个项目[。！!]?$/u.exec(command)
    if (ordinal && context.page?.kind === 'home' && context.page.ready === true && Array.isArray(context.visibleProjects)) {
      const index = Number(ordinal[1]) || '一二三四五六七八九十'.indexOf(ordinal[1]) + 1
      const project = context.visibleProjects[index - 1]
      if (typeof project?.id === 'string' && typeof project.name === 'string') {
        return { mode: 'simple', capabilityId: 'app.navigate', projectName: project.name,
          input: { destination: 'scene', projectId: project.id, projectIndex: index } }
      }
    }
  }
  const explicitWorkflow = /(?:工作流|复杂流程)|(?:创建|新建|设计|编辑|修改|运行|执行|启动|查看|查询|推荐)[^，。！？\n]{0,24}流程/u
  const dependentSteps = /先[^。！？\n]+(?:再|然后|之后)[^。！？\n]+/u
  const fullScene = /(?:制作|搭建|构建|编排)[^。！？\n]{0,24}(?:完整|整套|大型)[^。！？\n]{0,16}(?:场景|演示)/u
  return { mode: explicitWorkflow.test(command) || dependentSteps.test(command) || fullScene.test(command) ? 'complex' : 'general' }
}

function loadWorkEntry() {
  const skill = stripFrontmatter(fs.readFileSync(path.join(SKILLS_ROOT, WORK_ENTRY_ID, 'SKILL.md'), 'utf8')).trim()
  if (!skill) throw Error('SAGEFLOW_WORK_ENTRY_EMPTY')
  return {
    select: selectWork,
    prompt: mode => skill + '\n\n当前工作模式：' + MODE_TITLES[mode] + '。按本模式完成当前请求。'
  }
}

module.exports = { WORK_ENTRY_ID, loadWorkEntry }
