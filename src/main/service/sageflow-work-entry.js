'use strict'

const fs = require('fs')
const path = require('path')
const { SKILLS_ROOT, stripFrontmatter } = require('../agent/md-skills')
const { selectSceneIntent } = require('./sageflow-scene-intent')
const { listHostCapabilities } = require('./host-context-summary')

const WORK_ENTRY_ID = '01-app-builtin/sageflow-work-entry'
const MODE_TITLES = { simple: '简单指令', general: '一般操作', complex: '复杂流程' }
const PAGES = {
  主页: 'home', 首页: 'home', 主页面: 'home', 项目首页: 'home',
  数据管理: 'data', 数据中心: 'data', 概念设计: 'concept',
  场景: 'scene', 场景构建: 'scene', 汇报演示: 'presentation'
}

function pageNavigation(command, context) {
  const page = /^(?:打开|进入(?:到)?|切换到|返回(?:到)?|回(?:到)?|去)(主页|首页|主页面|项目首页|数据管理|数据中心|GIS ?资源管理|概念设计|场景构建|场景|汇报演示)[。！!]?$/iu.exec(command)
  if (page) {
    if (/^gis/i.test(page[1])) return { mode: 'simple', capabilityId: 'app.navigate', label: page[1], input: { destination: 'data', dataPage: 'gis' } }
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

function selectWork(text, context, canDispatch, binding) {
  const command = text.trim().replace(/^(?:请(?:帮我)?|帮我)\s*/u, '')
  if (canDispatch) {
    const question = command.replace(/[。！？?!！]+$/u, '').trim()
    if (/^(?:你)?(?:能|可以)(?:做|干)什么$/u.test(question) ||
        /^(?:给我)?(?:列出|查看|显示)(?:当前(?:可用的)?|可用的?|全部|所有)?(?:能力|功能)(?:清单|列表)?$/u.test(question) ||
        /^(?:你)?(?:把)?(?:你)?(?:能(?:做|干|用)的)?(?:全部|所有)?(?:能力|功能)(?:全部|都)?列出来(?:给我看看|我看看)?$/u.test(question)) {
      return { mode: 'simple', intentId: 'LIST_HOST_CAPABILITIES', reply: listHostCapabilities(context, binding) }
    }
    const sceneIntent = selectSceneIntent(command, context)
    if (sceneIntent) return sceneIntent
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
  const fullScene = /(?:制作|搭建|构建|编排|策划|规划|生成|设计)[^。！？\n]{0,40}(?:场景|演示|教学|展览)/u
  const structuredScene = /场景|演示/u.test(command) && /阶段|时间轴/u.test(command) && /字幕/u.test(command)
  const phasedScene = /(?:做|制作|设计|搭建|构建|编排)/u.test(command) && /(?:场景|演示|教学|展览)/u.test(command) &&
    /(?:按阶段|多阶段|分(?:为|成)?(?:[0-9]+|[两二三四五六七八九十]+)?个?阶段)/u.test(command)
  if (explicitWorkflow.test(command) || dependentSteps.test(command) || fullScene.test(command) || phasedScene || structuredScene)
    return { mode: 'complex' }
  const singleUnit = /(?:一个|一台|一架|一辆|一块|一条|单个)(?:对象|实体|设备|飞机|车辆|标记|模型|提示牌|动画|轨道)/u.test(command)
  return { mode: 'general', needsClassification: !singleUnit && /部署|编排|策划|搭建|构建|制作|设计|演示场景/u.test(command) }
}

function loadWorkEntry() {
  const skill = stripFrontmatter(fs.readFileSync(path.join(SKILLS_ROOT, WORK_ENTRY_ID, 'SKILL.md'), 'utf8')).trim()
  if (!skill) throw Error('SAGEFLOW_WORK_ENTRY_EMPTY')
  const l1 = skill.indexOf('\n## L1 ')
  const l2 = skill.indexOf('\n## L2 ')
  const l3 = skill.indexOf('\n## L3 ')
  const shared = skill.indexOf('\n## 审批与回执')
  const instructions = l1 > 0 && l1 < l2 && l2 < l3 && l3 < shared ? {
    simple: skill.slice(0, l2) + skill.slice(shared),
    general: skill.slice(0, l1) + skill.slice(l2),
    complex: skill.slice(0, l1) + skill.slice(l3)
  } : {}
  return {
    select: selectWork,
    prompt: (mode, approvalMode, planRequired, resumePlan) => '<!--SAGEFLOW_ENTRY_BEGIN-->\n' +
      (resumePlan ? require('../flow/sageflow-planning').executionPolicy({ resumePlan }).prompt : (instructions[mode] || skill)) + '\n\n当前工作模式：' + MODE_TITLES[mode] +
      '。按本模式完成当前请求。\n当前 SageFlow 权限：' + (approvalMode === 'full' ? '完全权限' : '用户确认') +
      (resumePlan ? '\n沿用原方案和原回执，不重新展示方案正文。' : planRequired
        ? '。L2/L3 在同一次模型响应生成一份完整方案正文和全部操作指令，用一次 action=execute 提交整单。程序校验通过后同时发布方案与确认卡，不能先只回复方案再另起一轮补清单。不按业务阶段或几十项数量人为拆成多轮。仅当一次输出确实放不下时才用同一 planId 的 action=stage 内部暂存，最后一片直接 execute。后续不重发方案、不分批重复确认。完全权限同样保留一次整单确认。选择或澄清用 request_user_choice 卡片。确认后宿主有序执行到底，整单成功直接返回回执，不再让模型重想方案。'
        : '。写入前检查宿主是否提供清单确认能力。') + '\n<!--SAGEFLOW_ENTRY_END-->'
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
