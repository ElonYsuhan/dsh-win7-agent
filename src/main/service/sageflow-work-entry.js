'use strict'

const fs = require('fs')
const path = require('path')
const { SKILLS_ROOT, stripFrontmatter } = require('../agent/md-skills')

const WORK_ENTRY_ID = '01-app-builtin/sageflow-work-entry'
const MODE_TITLES = { simple: '简单指令', general: '一般操作', complex: '复杂流程' }
const PAGES = {
  主页: 'home', 首页: 'home', 主页面: 'home', 项目首页: 'home',
  数据管理: 'data', 数据中心: 'data', 概念设计: 'concept',
  场景: 'scene', 场景构建: 'scene', 汇报演示: 'presentation'
}

function pageNavigation(command, context) {
  const page = /^(?:打开|进入(?:到)?|切换到|返回(?:到)?|回(?:到)?|去)(主页|首页|主页面|项目首页|数据管理|数据中心|概念设计|场景构建|场景|汇报演示)[。！!]?$/u.exec(command)
  if (page) {
    const destination = PAGES[page[1]]
    if (destination === 'home' || destination === 'data')
      return { mode: 'simple', capabilityId: 'app.navigate', label: page[1], input: { destination } }
    if (typeof context.projectId === 'string' && context.projectId && context.sceneId === context.projectId)
      return { mode: 'simple', capabilityId: 'app.navigate', label: page[1],
        input: { destination, projectId: context.projectId } }
  }
  const quoted = /^(?:打开|进入|切换到)\s*(?:名为)?[「“"]([^」”"]+)[」”"](?:的)?(?:项目|场景)?[。！!]?$/u.exec(command)
  const typed = /^(?:打开|进入|切换到)\s*(?:名为)?([^，。！？、\n]{1,120}?)(?:的)?(?:项目|场景)[。！!]?$/u.exec(command)?.[1].trim()
  const bare = /^(?:打开|进入|切换到)\s*([^，。！？、\n]{1,120}?)[。！!]?$/u.exec(command)?.[1].trim()
  const listed = bare && Array.isArray(context.visibleProjects) && context.visibleProjects.some(project => project?.name === bare)
  const identifier = bare && /^[a-z][a-z0-9._-]{0,119}$/i.test(bare)
  const compound = /(?:并|然后|之后|再)\s*(?:查看|查询|确认|读取|检查|打开|创建|修改|添加|切换)/u
  const projectName = quoted?.[1].trim() || ((listed || identifier) && bare) || (typed && !compound.test(typed) && typed)
  return projectName ? { mode: 'simple', capabilityId: 'app.navigate', projectName } : null
}

function selectWork(text, context, canDispatch) {
  const command = text.trim().replace(/^(?:请(?:帮我)?|帮我)\s*/u, '')
  if (canDispatch) {
    const canListProjects = Array.isArray(context.capabilities) &&
      context.capabilities.some(item => item?.id === 'project.list' && item.available === true)
    if (canListProjects) {
      if (/^(?:查看项目列表|列出(?:所有)?项目|有哪些项目)[。？?！!]?$/u.test(command)) {
        return { mode: 'simple', capabilityId: 'project.list', input: {} }
      }
      const description = /^(?:查看|查询|读取)\s*(?:[「“"]([^」”"\n]+)[」”"]|([^，。！？、\n]+?))\s*的(?:项目描述|项目简介)[。？?！!]?$/u.exec(command)
      const name = (description?.[1] || description?.[2])?.trim()
      if (name && (description[1] || /^[a-z][a-z0-9._-]*$/i.test(name) ||
          (Array.isArray(context.visibleProjects) && context.visibleProjects.some(project => project?.name === name)))) {
        return { mode: 'simple', capabilityId: 'project.list', projectName: name }
      }
    }
    const ordinal = /^(?:是的[，,]\s*)?(?:进入(?:到)?|打开|切换到)\s*(?:列表(?:里|中|的)?\s*)?第\s*([1-9]\d?|100|[一二三四五六七八九十])\s*个项目[。！!]?$/u.exec(command)?.[1]
    const last = /^(?:是的[，,]\s*)?(?:进入(?:到)?|打开|切换到)\s*(?:最后一个项目(?:[，,]\s*列表(?:里|中|的)?\s*最后一个)?|列表(?:里|中|的)?\s*最后一个(?:项目)?)[。！!]?$/u.test(command)
    if ((ordinal || last) && context.page?.kind === 'home' && context.page.ready === true && Array.isArray(context.visibleProjects)) {
      const index = last ? context.visibleProjects.length
        : Number(ordinal) || '一二三四五六七八九十'.indexOf(ordinal) + 1
      const project = context.visibleProjects[index - 1]
      if (typeof project?.id === 'string' && typeof project.name === 'string') {
        return { mode: 'simple', capabilityId: 'app.navigate', label: '第 ' + index + ' 个项目「' + project.name + '」的场景构建',
          input: { destination: 'scene', projectId: project.id, projectIndex: index } }
      }
    }
    const page = pageNavigation(command, context)
    if (page) return page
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
    prompt: (mode, approvalMode, planRequired) => skill + '\n\n当前工作模式：' + MODE_TITLES[mode] +
      '。按本模式完成当前请求。\n当前 SageFlow 权限：' + (approvalMode === 'full' ? '完全权限' : '用户确认') +
      (planRequired ? '。一般操作和复杂流程的写入必须经宿主清单确认。' : '。写入前检查宿主是否提供清单确认能力。')
  }
}

function projectMatches(projects, name) {
  const normalize = value => value.trim().normalize('NFKC').toLowerCase()
  return Array.from(new Map(projects
    .filter(project => typeof project?.id === 'string' && project.id &&
      typeof project.name === 'string' && normalize(project.name) === normalize(name))
    .map(project => [project.id, project])).values())
}

module.exports = { WORK_ENTRY_ID, loadWorkEntry, projectMatches }
