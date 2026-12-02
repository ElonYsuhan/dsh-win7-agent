'use strict'

const quotedName = /「[^」\n]+」|『[^』\n]+』|“[^”\n]+”|"[^"\n]+"/u
const quotedTarget = new RegExp('^(?:(对象|实体|装备|设备|图层)\\s*)?(' + quotedName.source + ')$', 'u')
const quotedReference = new RegExp('(?:定位(?:到)?|飞到|打开|进入|切换到)\\s*(?:(?:对象|实体|装备|设备|图层)\\s*)?(?:' + quotedName.source + ')', 'gu')
const clausesPattern = new RegExp('(?:' + quotedName.source + '|[^,，。;；!?！？\\n])+', 'gu')
const namePunctuation = /[「」『』“”"\s]+/g
const preserve = /^(?:别|不要|不)(?:动|改|修改|改变|切换|切)(?:我(?:的)?隐藏的(?:对象|实体|设备|装备)|隐藏(?:对象|实体|设备|装备)(?:的显隐)?|显隐|可见性|项目|视图|视图模式|2d(?:\/3d)?|3d)$/iu
const keepCamera = /^(?:别|不要|不)(?:动|改|切|切换)(?:相机|镜头)$/u
const overview = [
  /^(?:给我)?(?:看(?:一下|下|看|一眼)?|飞到)(?:(?:(?:当前|本)场景(?:里的|的)?)?(?:全部|所有)(?:的)?(?:实体|实提|对象|设备|装备)|整(?:个)?场景|全场景)$/u,
  /^(?:跳到|切到|切换到|打开|进入)?(?:当前|整个)?(?:场景的?)?(?:全量|全局|全景)(?:视角|视图)$/u,
  /^拉远(?:一点|点)?看(?:看|一下|下|个)?(?:全貌|全景|整个场景)$/u,
  /^把(?:全部|所有)(?:实体|对象|设备|装备)(?:尽量)?放进画面$/u
]
const listNames = /^(?:(?:把)?(?:全部|所有)(?:实体|对象|设备|装备)(?:的名字|的名称)?(?:都)?列出来|(?:列出|列一下)(?:全部|所有)(?:实体|对象|设备|装备)(?:的名字|的名称)?|(?:给我)?(?:看|读|报)(?:一下|下)?(?:全部|所有)(?:实体|对象|设备|装备)的(?:名字|名称))$/u
const listCount = /^(?:当前场景|场景里|这里)?(?:一共|总共)?有多少(?:个|件)?(?:实体|对象|设备|装备)$/u
const crowdedView = /^(?:这个|这|当前)?(?:画面|镜头|视野)(?:太近|太挤|很挤|有点挤|挤得慌)(?:了)?$/u
const pullBack = /^(?:把)?(?:镜头|相机|视野)?(?:退开|退后|拉远|退远)(?:一点|一些|点|些)?$/u
const fitTogether = /^(?:让|把)(?:(?:当前|本)?场景(?:里的|中的|里|的))?(?:全部|所有|这些)?(?:实体|对象|设备|装备)(?:尽量)?(?:都|一起|同时)(?:入镜|放进画面|放进来|看得见)$/u
const panels = {
  实体列表: 'content', 对象列表: 'content', 左侧内容栏: 'content',
  资源面板: 'resource', 属性面板: 'properties', 右边栏: 'properties', 右侧栏: 'properties',
  时间轴: 'timeline', 时间轴面板: 'timeline', 动画面板: 'timeline'
}

function cameraForbidden(text) {
  return /(?:别|不要|不(?:用|要|必)?)(?:动|改|移动|切(?:换)?)(?:相机|镜头)/u.test(
    text.normalize('NFKC').replace(quotedReference, '·').replace(namePunctuation, ''))
}

function simple(intentId, capabilityId, input, success) {
  return { mode: 'simple', sceneIntent: true, intentId, capabilityId, input, success }
}

function available(context, id) {
  return Array.isArray(context.capabilities) && context.capabilities.some(item => item?.id === id && item.available === true)
}

function overviewWork(context) {
  const work = simple('VIEW_SCENE_OVERVIEW', 'workbench.view.set', { view: 'all-equipment' }, '已切到全量视角。')
  if (Array.isArray(context.equipment) && context.equipment.length === 0 && context.page?.kind === 'scene' && context.page.ready === true)
    work.reply = '当前场景没有可见实体。'
  return work
}

function checkSceneWork(work, context) {
  if (!work) return
  if (context.page?.kind !== 'scene') return { ...work, reply: work.intentId === 'VIEW_SCENE_OVERVIEW'
    ? '请先打开场景构建，再使用全量视角。' : '请先打开场景构建。' }
  if (context.page.ready !== true) return { ...work, reply: '场景正在加载，请稍后再试。' }
  if (!available(context, work.capabilityId) || (work.lookup && !available(context, work.lookup.id)))
    return { ...work, reply: '当前场景没有开放这项操作。' }
  return work
}

function selectSceneIntent(text, context) {
  const parts = (text.normalize('NFKC').match(clausesPattern) || []).map(part => part.trim().replace(/^(?:请(?:帮我)?|帮我)\s*/u, '')).filter(Boolean)
  const forbidCamera = cameraForbidden(text)
  const keepMode = parts.some(part => /^(?:别|不要|不)切(?:换)?(?:视图(?:模式)?|2d(?:\/3d)?|3d)$/iu.test(part.replace(/\s+/g, '')))
  const actions = parts.filter(part => !preserve.test(part.replace(/\s+/g, '')) && !keepCamera.test(part.replace(namePunctuation, '')))
  const clauses = actions.map(part => part.replace(/\s+/g, ''))
  if (!forbidCamera && clauses.some(part => pullBack.test(part)) && clauses.some(part => fitTogether.test(part)) &&
      clauses.every(part => crowdedView.test(part) || pullBack.test(part) || fitTogether.test(part)))
    return checkSceneWork(overviewWork(context), context)
  if (actions.length !== 1) return
  const phrase = actions[0]
  const command = phrase.replace(/\s+/g, '')
  let work
  if (listNames.test(command) || listCount.test(command)) {
    work = { ...simple('LIST_ENTITIES', 'entity.list', {}), countOnly: listCount.test(command) }
  } else if (!forbidCamera && overview.some(pattern => pattern.test(command))) {
    work = overviewWork(context)
  } else if (!forbidCamera && !keepMode && /^(?:切到|切换到|切换为|进入)(?:三维|3d)(?:视图|视角)?$/iu.test(command)) {
    work = simple('SET_VIEW', 'workbench.view.set', { view: 'global' }, '已切到三维视图。')
  } else if (/^(?:暂停(?:一下|播放)?|继续播放)$/u.test(command)) {
    const pause = command.startsWith('暂停')
    work = simple('CONTROL_PREVIEW', 'animation.playback', { action: pause ? 'pause' : 'play' }, pause ? '已暂停播放。' : '已继续播放。')
  } else {
    const panel = /^(打开|展开|显示|收起|关闭|隐藏)(.+)$/u.exec(command)
    if (panel && Object.prototype.hasOwnProperty.call(panels, panel[2])) {
      const visible = /^(?:打开|展开|显示)$/u.test(panel[1])
      work = simple('SET_PANEL', 'workbench.panel.set', { panel: panels[panel[2]], visible }, '已' + (visible ? '打开' : '收起') + panel[2] + '。')
    } else if (!forbidCamera && /^(?:带我看下|带我看看|定位(?:到)?)(?:刚选的这台|选中的实体|当前选中对象)$/u.test(command)) {
      const selected = context.selection?.entityIds
      work = simple('LOCATE_ENTITY', 'workbench.entity.locate', { entityId: selected?.[0] }, '已定位到选中的实体。')
      if (!Array.isArray(selected) || selected.length !== 1 || !selected[0]) work.reply = '请先选中一个实体。'
    } else if (!forbidCamera) {
      const destination = /^(?:定位(?:到)?|飞到)\s*(.{1,106}?)$/u.exec(phrase)?.[1]
      const quoted = destination && quotedTarget.exec(destination)
      if (destination && (quoted || !/(?:[「」『』“”"]|然后|顺便|以及|并(?:把|且|隐藏|显示|保存|删除|调整)|再(?:切|保存|隐藏|修改)|选中|全部|所有)/u.test(destination))) {
        const name = (quoted ? quoted[2].slice(1, -1) : destination).trim()
        if (name) {
          const isLayer = quoted?.[1] ? quoted[1] === '图层' : name.endsWith('图层')
          work = isLayer
            ? { ...simple('LOCATE_LAYER', 'layer.fly-to'), lookup: { id: 'layer.list', name, field: 'layerId', stripLayerSuffix: name.endsWith('图层') } }
            : { ...simple('LOCATE_ENTITY', 'workbench.entity.locate'), lookup: { id: 'entity.list', name, field: 'entityId' } }
        }
      }
    }
  }
  return checkSceneWork(work, context)
}

function isSceneIntentCandidate(text, context) {
  if (context.page?.kind !== 'scene' || context.page.ready !== true) return false
  const clauses = text.normalize('NFKC').split(/[,，。;；!?！？\n]+/u).map(x => x.trim().replace(/\s+/g, ''))
  const actions = clauses.filter(x => !preserve.test(x) && !keepCamera.test(x.replace(namePunctuation, ''))).join('，')
  const viewOrControl = /(?:镜头|画面|视野|视角|入镜|取景|俯视|全貌|拉远|退开|面板|时间轴|播放|暂停)/u.test(actions)
  const readOrLocate = /(?:列出|列一下|多少|几个|哪些|定位|飞到|看下)[^，]{0,36}(?:实体|对象|设备|图层|名字|名称)|(?:实体|对象|设备).{0,12}(?:名字|名称)/u.test(actions)
  return (viewOrControl || readOrLocate) &&
    !/(?:创建|新建|新增|删除|部署|保存|改名|修改|替换|更新|编排|绑定|导入|发布|资产|批量|绘制|添加|切换项目|写入|调整显隐|隐藏(?:的)?(?:实体|对象|设备)|(?:地图|底图|图层)(?:配置|管理)|(?:显示|隐藏|开启|关闭).*?(?:标注|图层|底图|注记))/u.test(actions)
}

async function resolveSceneIntent(text, context, request) {
  const commands = {
    VIEW_SCENE_OVERVIEW: '看全部实体', LIST_ENTITIES: '列出全部实体', COUNT_ENTITIES: '有多少对象',
    LOCATE_SELECTED: '定位当前选中对象', PAUSE_PREVIEW: '暂停一下', PLAY_PREVIEW: '继续播放',
    SHOW_CONTENT: '打开实体列表', HIDE_RIGHT_PANEL: '收起右边栏', SHOW_TIMELINE: '打开时间轴'
  }
  const unresolved = { mode: 'simple', sceneIntent: true, intentId: 'INTENT_UNRESOLVED', reply: '请说明要查看场景、修改单个对象，还是编排完整场景。' }
  const result = await request([
    { role: 'system', content: '判定本次需求级别及意图，只输出 JSON {"level":"L1|L2|L3|CHAT","intent":"枚举","target":"可选的原文对象名"}。L1 是即时查看、定位、导航或预览控制。L2 是单对象编辑或参数已知的独立批量操作。L3 是多个对象协同、分阶段场景或需要统筹部署、动画、字幕、镜头的任务，用户未写出全部细节也按完整目标判断。CHAT 是普通对话。即时意图枚举：' +
      Object.keys(commands).join('、') + '、LOCATE_ENTITY、LOCATE_LAYER、CLARIFY、OTHER。退开看全貌归 VIEW_SCENE_OVERVIEW，文字名录归 LIST_ENTITIES。' +
      'LOCATE_ENTITY 和 LOCATE_LAYER 需要原话里明确写出的名称。对否定要求保留限制。持久修改、跨项目任务、多步任务和暂不能映射的操作归 OTHER。不要输出能力名、坐标、参数或回复正文。' },
    { role: 'user', content: JSON.stringify({ text, scope: context.page?.kind,
      hasSelectedObject: context.selection?.entityIds?.length === 1, cameraForbidden: cameraForbidden(text) }) }
  ])
  let parsed
  try { parsed = JSON.parse(result.content.trim().replace(/^```(?:json)?\s*|\s*```$/giu, '')) }
  catch { return unresolved }
  if (parsed?.level === 'L3') return { mode: 'complex' }
  if (['L2', 'CHAT'].includes(parsed?.level)) return { mode: 'general' }
  const intent = parsed?.intent
  if (intent === 'OTHER') return unresolved
  let canonical = Object.prototype.hasOwnProperty.call(commands, intent) ? commands[intent] : undefined
  if (intent === 'LOCATE_ENTITY' || intent === 'LOCATE_LAYER') {
    const target = typeof parsed.target === 'string' ? parsed.target.trim() : ''
    if (target && target.length <= 100 && !/[,，。;；!?！？\n]/u.test(target) && normalizeName(text).includes(normalizeName(target))) {
      canonical = '定位' + target + (intent === 'LOCATE_LAYER' && !target.endsWith('图层') ? '图层' : '')
    }
  }
  if (!canonical) return unresolved
  const work = selectSceneIntent(canonical, context)
  if (!work || (cameraForbidden(text) && ['VIEW_SCENE_OVERVIEW', 'LOCATE_ENTITY', 'LOCATE_LAYER'].includes(work.intentId)))
    return unresolved
  return work
}

function verifiedItems(result) {
  if (!Array.isArray(result?.items) || (Number.isSafeInteger(result.total) && result.total !== result.items.length) ||
      (Number.isSafeInteger(result.equipmentCount) && result.equipmentCount !== result.items.length) ||
      result.hasMore === true || result.nextCursor || result.nextOffset != null)
    throw Error('SCENE_LIST_INCOMPLETE: 宿主未返回完整清单。')
  return result.items
}

function normalizeName(name) { return String(name ?? '').normalize('NFKC').trim().toLowerCase() }

async function runSceneIntent(work, call) {
  if (work.reply) return work.reply
  let input = work.input
  let success = work.success
  if (work.lookup) {
    const { id, name, field, stripLayerSuffix } = work.lookup
    const lookup = normalizeName(name)
    const candidates = verifiedItems(await call(id, {}))
    const exact = candidates.filter(item => normalizeName(item?.name ?? item?.title) === lookup)
    const matches = exact.length || !stripLayerSuffix ? exact
      : candidates.filter(item => normalizeName(item?.name ?? item?.title) === lookup.slice(0, -2))
    const unique = [...new Map(matches.filter(item => typeof item.id === 'string' && item.id).map(item => [item.id, item])).values()]
    if (unique.length === 0) return '当前场景找不到「' + name + '」。'
    if (unique.length > 1) return '有多个「' + name + '」，请在工作台选中要定位的对象。'
    input = { [field]: unique[0].id }
    success = '已定位到「' + (unique[0].name ?? unique[0].title) + '」。'
  }
  const result = await call(work.capabilityId, input)
  if (work.intentId !== 'LIST_ENTITIES') return success
  const items = verifiedItems(result)
  if (!items.length) return '当前场景没有实体。'
  if (work.countOnly) return '当前场景有 ' + items.length + ' 个实体。'
  if (!items.every(item => typeof item?.name === 'string' && item.name)) throw Error('SCENE_LIST_INCOMPLETE: 宿主未返回完整名称。')
  return '共 ' + items.length + ' 个实体：' + items.map(item => '「' + item.name + '」').join('、') + '。'
}

module.exports = { selectSceneIntent, runSceneIntent, cameraForbidden, isSceneIntentCandidate, resolveSceneIntent }
