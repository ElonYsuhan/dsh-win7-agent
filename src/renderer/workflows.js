'use strict'
;(function(){
 const $=id=>document.getElementById(id),page=$('workflowPage');if(!page)return
 const controls={back:$('workflowBack'),save:$('workflowSave'),close:$('workflowClose')},pageHeader=page.querySelector('.workflow-header'),mainToolbar=$('workflowMainToolbar')
 // 创建入口收敛成一个分段按钮：主体直接新建流程，右侧下拉才展开另一种创建方式。
 const createEntry={host:$('workflowCreate'),main:$('workflowNew'),toggle:$('workflowCreateToggle'),menu:$('workflowCreateMenu')}
 let mapCollapsed=false,executionViewport=null,executionMapCleanup=()=>{}
 const labels={paused:'已暂停',pending:'等待执行',running:'执行中',waiting:'待人工处理',succeeded:'已结束',failed:'失败',cancelled:'已停止',interrupted:'已中断',skipped:'未执行',partial:'部分完成',uncertain:'结果待核对','business-failure':'业务失败'}
 const NODE_CONFIG_FIELDS=['interaction','inputSchema','outputSchema','bindings','skills','agent','tool','deliverable','processing','branch','python','wait','ai','startContext','outcome']
 const FALLBACK_NODES=[
  {type:'input',name:'文本输入',description:'提供初始文本'},
  {type:'ai',name:'AI 处理',description:'调用当前配置的内网模型'},
  {type:'template',name:'文本整理',description:'用 {{input}}、{{input1}}、{{input2}} 引用上游内容'},
  {type:'output',name:'保存结果',description:'保存本次实例的文本产物'}
 ]
 const PARAM_HINTS={
  agent:'在固定白名单和限额内完成多步任务，不在节点内部请求人工授权。缺少资料或需要判断时转外层人工待办；绑定技能提供专业方法，不扩大权限。',
  tool:'固定调用一个已启用的工具，不请求模型。JSON 参数中的文本支持 {{input}} 引用上游内容。文件访问范围为本实例工作目录。',
  human:'完成办理、审阅或审批后进入下一步；驳回时填写原因，退回指定的人工环节修改。附件和填写项按业务需要添加。',
  input:'提供流程的初始输入文本。',
  start:'流程起点，可填写初始文本或运行目标。',
  end:'流程终点，汇总上游内容并保存为实例产物。',
  rest:'填写受控连接器和相对接口路径，或使用宿主允许的 HTTP/HTTPS 地址；请求体可从结构化字段绑定。写请求失败不自动重试。',
  rest_wait:'查询已存在的外部任务，只执行 GET 状态查询；不会重复提交任务。',
  python:'使用宿主已登记的离线 Python 脚本，通过结构化输入输出传递数据。',
  evaluate:'填写评估标准。使用当前模型给出依据、结论、风险和建议；不代替人工审批。',
  ai:'输入 AI 处理指令；默认自动附加上游输入，也可在指令中用 {{input}}、{{input1}}、{{input2}} 指定引用位置。',
  template:'使用 {{input}} 引用全部上游内容，或用 {{input1}}、{{input2}} 分别引用输入1、输入2端口。',
  output:'将上游汇聚的文本保存为本次执行的产物文件（可留空节点内容）。'
 }
 let data={workflows:[],runs:[],nodes:FALLBACK_NODES.slice()},mode='flows',filter='',activeRun='',editing=null,graph=null,canvas=null,selectedNode=null,refreshing=false,refreshAgain=false,detailSignature='',disposed=false,dirty=false,runSelection='',runDetail=null,pinnedSelection=false,canvasMode='select',restoringFlow=false
 /* 列表重绘签名：定时刷新只有数据变化时才重建 DOM，否则会打断 hover/focus 并造成闪烁 */
 let flowsRenderKey='',runsRenderKey=''
 const taskForms=new Map()
 const humanModes=n=>Array.isArray(n.humanModes)?n.humanModes:[n.humanKind||'review']
 // 旧节点没有 interaction 时，按已有处理方式归纳成三种预设之一，不再保留「保留原有组合配置」。
 const interactionPreset=props=>{const type=props&&props.interaction&&props.interaction.type;if(type==='handle'||type==='review'||type==='approve')return type;const modes=humanModes(props||{});return modes.includes('approval')?'approve':modes.includes('read')?'review':'handle'}
 let cardTheme=null
 const api=(action,payload)=>window.dsh.workflowRequest(action,payload)
 const node=(tag,text,cls)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e}
 function notice(text){const el=$('workflowNotice');if(el)el.textContent=text||''}
 function button(text,fn,title){
  const b=node('button',text);b.type='button'
  if(title){b.title=title;b.setAttribute('aria-label',title)}
  b.addEventListener('click',async()=>{if(b.disabled)return;b.disabled=true;try{await fn()}catch(e){notice(e.message)}finally{b.disabled=b.id==='workflowStopAll'&&(stoppingAll||!data.runs.some(run=>(!filter||run.workflowId===filter)&&stoppable(run)))}})
  return b
 }
 const stoppable=run=>['pending','running','waiting','paused'].includes(run.status)
 const stoppingRuns=new Set()
 let stoppingAll=false
 const stopAll=button('全部停止',async()=>{
  const runs=data.runs.filter(run=>(!filter||run.workflowId===filter)&&stoppable(run)&&!stoppingRuns.has(run.id))
  if(!runs.length)return
  const scope=filter?'当前流程':'全部流程'
  if(!await window.appDialogs.confirm('停止'+scope+'的 '+runs.length+' 个未结束实例？已生成的产物和执行记录会保留；已经发生的外部操作不会撤销。'))return
  stoppingAll=true
  try{
   const failures=[]
   for(const run of runs){try{await stopListRun(run)}catch(e){failures.push(run.name+'：'+e.message)}}
   notice(failures.length?'部分实例停止失败：'+failures.join('；'):'已请求停止 '+runs.length+' 个实例。')
  }finally{stoppingAll=false;await refresh()}
 })
 stopAll.id='workflowStopAll';stopAll.classList.add('hidden');mainToolbar.insertBefore(stopAll,controls.close)
 async function stopListRun(run){
  if(stoppingRuns.has(run.id))return
  stoppingRuns.add(run.id)
  try{await api('stop',{id:run.id})}finally{stoppingRuns.delete(run.id)}
 }
 function glyph(name,cls){const icon=node('span',undefined,'icon'+(cls?' '+cls:''));icon.setAttribute('aria-hidden','true');if(window.renderIcon)icon.innerHTML=window.renderIcon(name);return icon}
 function formatBytes(size){return size<1024?size+' 字节':size<1024*1024?(size/1024).toFixed(1)+' KB':(size/1024/1024).toFixed(1)+' MB'}
 async function copyText(text){
  if(typeof window.copyToClipboard==='function'&&await window.copyToClipboard(text))return
  if(navigator.clipboard&&typeof navigator.clipboard.writeText==='function'){await navigator.clipboard.writeText(text);return}
  const ta=document.createElement('textarea');ta.value=text;ta.style.position='fixed';ta.style.opacity='0';document.body.appendChild(ta);ta.select();document.execCommand('copy');ta.remove()
 }
 function nodeTitle(entry){const title=node('strong',undefined,'workflow-typed-title');title.append(glyph(window.workflowNodeIcons.name(entry.type)),node('span',entry.title,'workflow-node-title-text'));return title}
 function readCardTheme(){
  const style=getComputedStyle(page),value=name=>style.getPropertyValue('--workflow-node-'+name).trim()
  return{width:parseFloat(value('width')),height:parseFloat(value('height')),radius:parseFloat(value('radius')),background:value('background'),border:value('border'),selected:value('selected'),text:value('text'),muted:value('muted'),hover:value('hover'),hoverBorder:style.getPropertyValue('--hover-border').trim(),font:style.fontFamily,canvas:style.getPropertyValue('--bg').trim()}
 }
const fittedNodeText=new Map()
function fitNodeText(ctx,text,width){
 const value=String(text||''),key=ctx.font+'\u0000'+width+'\u0000'+value
 if(fittedNodeText.has(key))return fittedNodeText.get(key)
 let result=value
 if(ctx.measureText(value).width>width){
  let low=0,high=value.length
  while(low<high){
   const middle=Math.ceil((low+high)/2)
   if(ctx.measureText(value.slice(0,middle)+'…').width<=width)low=middle
   else high=middle-1
  }
  result=value.slice(0,low)+'…'
 }
 if(fittedNodeText.size>=512)fittedNodeText.clear()
 fittedNodeText.set(key,result)
 return result
}
// 按宽度折行，超过行数上限时末行省略，保证卡片内文字不溢出。
function interactionName(config){return config&&{handle:'办理',review:'审阅',approve:'审批'}[config.type]||''}
// 右下角缩放握柄之外，卡片正文永远给出可读的一句话，避免出现空白卡片。
const NODE_SUMMARY={start:'流程入口，从这里发起',end:'流程出口，产出交付物',output:'流程出口，产出交付物',human:'人工办理节点',evaluate:'AI 评估并给出结论',ai:'AI 处理节点',agent:'Agent 处理节点',tool:'调用工具',template:'文本整理',rest:'调用 REST 接口'}
function nodeSummary(n){
 const props=n.properties||{},body=String(props.text||props.description||'').replace(/\s+/g,' ').trim()
 if(body)return body
 const type=String(n.type||'').split('/').pop()
 if(type==='condition')return'按顺序命中一条，否则走默认分支'
 if(type==='merge')return'汇合当前选中的一条分支'
 if(type==='human'){const step=interactionName(props.interaction);return step?'人工'+step:'人工办理节点'}
 if(type==='rest'&&props.rest&&props.rest.url)return String(props.rest.method||'GET')+' '+props.rest.url
 return NODE_SUMMARY[type]||''
}
function drawNodeCard(n,ctx,size,selected,hovered){
 const theme=cardTheme,top=-LiteGraph.NODE_TITLE_HEIGHT,height=size[1]-top,width=size[0]
 selected=selected||marqueeHasNode(n)
 ctx.save();ctx.shadowColor='transparent';ctx.globalAlpha=1
 ctx.beginPath();ctx.roundRect(.5,top+.5,width-1,height-1,[theme.radius]);ctx.fillStyle=hovered&&!selected?theme.hover:theme.background;ctx.fill();ctx.strokeStyle=selected?theme.selected:hovered?theme.hoverBorder:theme.border;ctx.lineWidth=selected?2:1;ctx.stroke()
 ctx.beginPath();ctx.roundRect(0,top+15,3,height-30,[0,2,2,0]);ctx.fillStyle=theme.muted;ctx.fill()
 ctx.beginPath();ctx.rect(12,top+8,width-24,height-16);ctx.clip();ctx.textAlign='left'
 // 名称在上：标题独占首行，字号与字重都高于正文。
 ctx.font='650 14px '+theme.font;ctx.fillStyle=theme.text;ctx.strokeStyle=theme.text;window.workflowNodeIcons.draw(ctx,n.type,18,top+14,17);window.workflowEditorSurface.text(ctx,n,'title',fitNodeText(ctx,n.title,width-60),42,top+29)
 ctx.beginPath();ctx.moveTo(16,top+40);ctx.lineTo(width-16,top+40);ctx.globalAlpha=.55;ctx.strokeStyle=theme.border;ctx.lineWidth=1;ctx.stroke();ctx.globalAlpha=1
 // 文字在下：贴在卡片底部一行，按卡片宽度省略。没填说明就用类型兜底文案，卡片不留空。
 if(n.type==='workflow/condition'){ctx.font='11px '+theme.font;ctx.fillStyle=theme.text;for(const [index,port]of(n.outputs||[]).entries())window.workflowEditorSurface.text(ctx,n,'route'+index,fitNodeText(ctx,port.name,width-44),18,28+index*24)}
 const body=nodeSummary(n)
 if(body){ctx.font='11px '+theme.font;ctx.fillStyle=theme.muted;window.workflowEditorSurface.text(ctx,n,'body',fitNodeText(ctx,body,width-36),18,size[1]-9)}
 ctx.restore()
 // Draw outside the text clip so the edge grip stays visible in resize mode.
 if(selected||canvasMode==='resize'){ctx.save();ctx.strokeStyle=selected?theme.selected:theme.muted;ctx.lineWidth=1;for(const offset of [7,12]){ctx.beginPath();ctx.moveTo(width-offset,size[1]-5);ctx.lineTo(width-5,size[1]-offset);ctx.stroke()}ctx.restore()}
}
 function applyNodeTheme(n){
  if(!n)return
  n.color=cardTheme.border;n.bgcolor=cardTheme.background;n.boxcolor=cardTheme.muted
 }
 function syncCanvasTheme(){
  if(typeof LiteGraph==='undefined')return
  cardTheme=readCardTheme()
  LiteGraph.NODE_DEFAULT_COLOR=cardTheme.border
  LiteGraph.NODE_DEFAULT_BGCOLOR=cardTheme.background
  LiteGraph.NODE_DEFAULT_BOXCOLOR=cardTheme.muted
  LiteGraph.NODE_TEXT_COLOR=cardTheme.muted
  LiteGraph.NODE_TITLE_COLOR=cardTheme.text
  LiteGraph.WIDGET_TEXT_COLOR=cardTheme.text
  if(canvas){
   canvas.clear_background_color=cardTheme.canvas
   canvas.default_link_color=cardTheme.muted
   canvas.connections_width=1.5;canvas.render_connections_border=false;canvas.render_connections_shadows=false
   canvas.inner_text_font='11px '+cardTheme.font
   canvas.default_connection_color_byType.text=cardTheme.selected
   canvas.default_connection_color_byTypeOff.text=cardTheme.muted
  }
  if(graph&&Array.isArray(graph._nodes)){
   for(const n of graph._nodes)applyNodeTheme(n)
   graph.setDirtyCanvas(true,true)
  }
 }
 async function confirmLeaveEditor(){
  if(mode!=='editor'||!dirty)return true
  return Boolean(await window.appDialogs.confirm('当前流程有未保存的修改，确定放弃修改吗？'))
 }
 function hide(){executionMapCleanup();detailSignature='';closeArtifact();if(artifactDownload)artifactDownload.abort();
  finishSplit(true);finishCardResize(true);closeCanvasMenu(false)
  dirty=false
  page.classList.add('hidden')
  $('app').classList.remove('workflows-open')
  $('openWorkflows').removeAttribute('aria-current')
  if(canvas)canvas.stopRendering()
 }
 function open(){
  if(window.knowledgeUI)window.knowledgeUI.hide()
  $('capabilityCenter').classList.add('hidden')
  $('contentFrame').classList.add('hidden')
  $('app').classList.remove('capabilities-open')
  $('openCustomize').removeAttribute('aria-current')
  $('app').classList.add('workflows-open')
  $('openWorkflows').setAttribute('aria-current','page')
  page.classList.remove('hidden')
  notice('')
  if(canvas&&mode==='editor'){syncCanvasTheme();canvas.startRendering();requestAnimationFrame(resize)}
  refresh()
 }
 async function refresh(){
  if(disposed)return
  if(page.classList.contains('hidden')){if(window.workflowChat)await window.workflowChat.syncRuns().catch(error=>notice(error.message));return}
  if(refreshing){refreshAgain=true;return}
  refreshing=true
  try{
   const next=await api('list')
   data={...next,workflows:next.workflows||[],runs:next.runs||[],nodes:(next.nodes&&next.nodes.length)?next.nodes:FALLBACK_NODES.slice()}
   if(window.workflowChat)await window.workflowChat.reconcileRuns(data.runs)
   $('workflowCount').textContent=String(data.workflows.length)
   const waitingRuns=new Set(data.runs.filter(run=>run.status==='waiting').map(run=>run.id));for(const key of taskForms.keys())if(!waitingRuns.has(key.split(':')[0]))taskForms.delete(key)
   if(mode==='flows')renderFlows()
   if(mode==='runs')renderRuns()
   if(mode==='detail')await renderDetail()
  }catch(e){notice(e.message)}
  finally{
   refreshing=false
   if(refreshAgain){refreshAgain=false;refresh()}
  }
 }
 function view(next){
  clearPortHints(true)
  executionMapCleanup()
  finishSplit(true);finishCardResize(true);closeCanvasMenu(false)
  mode=next
  stopAll.classList.toggle('hidden',next!=='runs')
  $('workflowRunFilters').classList.toggle('hidden',next!=='runs')
  page.classList.remove('workflow-detail-ready');page.setAttribute('aria-labelledby','workflowHeading');mainToolbar.insertBefore(controls.close,createEntry.host)
  if(next==='detail'){detailSignature='';$('workflowRunDetail').textContent=''}
  page.classList.toggle('workflow-detail-mode',next==='detail')
  page.classList.toggle('workflow-editor-mode',next==='editor')
  
  $('workflowMainToolbar').classList.toggle('hidden',next==='editor'||next==='detail')
  createEntry.host.classList.toggle('hidden',next!=='flows')
   if(next!=='flows')closeCreateMenu(false)
  if(next==='editor')$('workflowEditorActions').append(controls.back,controls.save)
  else{$('workflowMainToolbar').prepend(controls.back);$('workflowMainToolbar').append(controls.save)}
  $('workflowCards').classList.toggle('hidden',next!=='flows')
  $('workflowInstances').classList.toggle('hidden',next!=='runs')
  $('workflowRunDetail').classList.toggle('hidden',next!=='detail')
  $('workflowEditor').classList.toggle('hidden',next!=='editor')
  $('workflowSearch').classList.toggle('hidden',next!=='runs'&&next!=='flows')
  $('workflowSearch').placeholder=next==='runs'?'搜索实例名称、编号、步骤或状态':'搜索流程名称'
  $('workflowAllRuns').classList.toggle('hidden',next==='editor'||next==='detail'||(next==='runs'&&!filter))
  $('workflowAllRuns').textContent=next==='runs'&&filter?'全部实例':'执行实例'
  controls.save.classList.toggle('hidden',next!=='editor')
  controls.back.classList.toggle('hidden',next==='flows')
  const filteredFlow=filter&&data.workflows.find(w=>w.id===filter)
  $('workflowHeading').textContent=next==='editor'?'编辑流程':next==='runs'?(filteredFlow?'执行实例 · '+filteredFlow.name:'执行实例'):next==='detail'?'实例详情':'工作流'
  if(canvas){if(next==='editor')canvas.startRendering();else canvas.stopRendering()}
 }
 function formatShortTime(ts){
  if(!Number.isFinite(ts))return ''
  const d=new Date(ts),pad=n=>String(n).padStart(2,'0')
  return pad(d.getMonth()+1)+'-'+pad(d.getDate())+' '+pad(d.getHours())+':'+pad(d.getMinutes())
 }
 // 列表按“要不要人管”排序：待人工处理 → 运行中 → 有执行记录（近的在前）→ 从未运行。
 function flowCardEntries(query){
  return data.workflows.filter(f=>f.name.toLowerCase().includes(query)).map(flow=>{
   const instances=data.runs.filter(r=>r.workflowId===flow.id),latest=instances[0]||null
   const waiting=instances.filter(r=>r.status==='waiting').length
   const rank=waiting?0:latest&&['running','queued'].includes(latest.status)?1:latest?2:3
   return {flow,instances,latest,waiting,rank,at:latest&&latest.createdAt||0}
  }).sort((a,b)=>a.rank-b.rank||b.at-a.at||a.flow.name.localeCompare(b.flow.name,'zh'))
 }
 function renderFlows(force){
  const list=$('workflowCards')
  const query=$('workflowSearch').value.trim().toLowerCase()
  /* 2026-11-04 用户反馈「鼠标悬停在删除按钮上一直闪烁」：refresh 每 1.5s 跑一次，
     原来无条件重建整列卡片 → 新 DOM 没有 :hover，删除按钮的 opacity 掉回 0，
     鼠标不动也一秒闪一次。只有数据真的变了才重绘（force 用于宽度/视图切换）。 */
  const key=query+'\u0000'+data.workflows.map(f=>[f.id,f.name,f.revision].join(':')).join(',')
   +'\u0000'+data.runs.map(r=>[r.id,r.workflowId,r.status,r.completed,r.stepCount,r.currentStep||''].join(':')).join(',')
  if(!force&&key===flowsRenderKey&&list.children.length)return
  flowsRenderKey=key
  list.textContent=''
  for(const {flow,instances,latest,waiting} of flowCardEntries(query)){
   const active=instances.some(run=>['pending','queued','running','waiting','paused'].includes(run.status))
   const card=node('article',undefined,'workflow-card')
   const head=node('div',undefined,'workflow-card-head')
   const title=node('strong',undefined,'workflow-typed-title');title.title=flow.name;title.append(node('span',flow.name,'workflow-node-title-text'))
   head.append(title,node('span','v'+flow.revision,'workflow-version-pill'))
   card.append(head)
   const actions=node('div',undefined,'workflow-card-actions');actions.setAttribute('role','group');actions.setAttribute('aria-label','流程操作')
   const action=(key,icon,title,fn)=>{const control=button('',fn,title);control.className='workflow-icon-action';control.dataset.workflowAction=key;control.append(glyph(icon));return control}
   const runButton=button('',async()=>{notice('');const run=await startRun(flow);if(!run)return;filter=flow.id;activeRun=run.id;runSelection='';pinnedSelection=false;detailSignature='';view('detail');await refresh()},'执行 '+flow.name)
   runButton.className='workflow-run-action';runButton.dataset.workflowAction='run';runButton.append(glyph('play'),node('span','执行'))
   const instanceButton=action('instances','wf-steps',active?'查看实例（有流程正在执行）':'查看执行实例',()=>{notice('');filter=flow.id;$('workflowSearch').value='';view('runs');renderRuns()})
   instanceButton.className='workflow-instance-action'+(active?' is-active':'')
   instanceButton.append(node('span','实例'))
   actions.append(
    runButton,
    instanceButton,
    action('edit','edit','编辑流程',()=>{notice('');edit(flow)}),
    action('history','wf-steps','版本历史与回滚',async()=>{
      try {
        const result=await window.dsh.workflowRequest('history',{id:flow.id})
        const revisions=result.revisions||[]
        if(!revisions.length)return notice('没有可回滚的历史版本')
        await window.appDialogs.alert('流程“'+flow.name+'”的版本：\n'+revisions.map(item=>'v'+item.revision+(item.current?'（当前）':'')).join('\n'))
        if(!revisions.some(item=>!item.current))return
        const value=await window.appDialogs.prompt('输入要回滚的版本号；回滚会生成一个新版本，旧版本保留',String(revisions.find(item=>!item.current).revision))
        if(value===null)return
        const revision=Number(value)
        if(!Number.isInteger(revision)||!revisions.some(item=>!item.current&&item.revision===revision))return window.appDialogs.alert('请输入列出的非当前版本号')
        if(!await window.appDialogs.confirm('回滚到 v'+revision+'？将生成新版本，当前版本仍保留在历史中。'))return
        await window.dsh.workflowRequest('rollback',{id:flow.id,revision})
        notice('已生成回滚版本')
        await refresh()
      } catch(error) { await window.appDialogs.alert(error.message) }
    }),
    action('delete','trash','删除流程',async()=>{if(await window.appDialogs.confirm('删除流程“'+flow.name+'”？已产生的执行记录仍保留。')){const removed=await window.dsh.taskRequest('removeWorkflow',{id:flow.id});if(removed.syncError)notice('流程已删除，但定时任务未清理：'+removed.syncError);if(filter===flow.id)filter='';await refresh()}})
   )
   card.append(actions);list.append(card)
  }
  if(!list.children.length)list.append(node('p',query?'没有匹配的流程':'还没有流程，点击右上角“＋ 新建流程”开始。','muted'))
 }
 function renderRuns(force){
  stopAll.disabled=stoppingAll||!data.runs.some(run=>(!filter||run.workflowId===filter)&&stoppable(run))
  const list=$('workflowInstances'),categories=new Map(),category=$('workflowRunCategory'),status=$('workflowRunStatus').value
  for(const run of data.runs){const group=categories.get(run.workflowId)||{name:(data.workflows.find(w=>w.id===run.workflowId)||run).name,runs:[]};group.runs.push(run);categories.set(run.workflowId,group)}
  const options=JSON.stringify([...categories].map(([id,group])=>[id,group.name,group.runs.length]))
  if(category.dataset.options!==options){category.textContent='';category.append(new Option('全部流程 · '+data.runs.length,''));for(const [id,group] of categories)category.append(new Option(group.name+' · '+group.runs.length,id));category.dataset.options=options}
  category.value=filter
  const query=$('workflowSearch').value.trim().toLowerCase()
  /* 同上：实例列表同样按签名重绘，避免每 1.5s 重建行、打断 hover 与按钮状态 */
  const runKey=filter+'\u0000'+status+'\u0000'+query+'\u0000'+data.runs.map(r=>[r.id,r.status,r.completed,r.stepCount,r.currentStep||'',r.artifactCount||0,r.deliveryCount||0].join(':')).join(',')
  if(!force&&runKey===runsRenderKey&&list.children.length)return
  runsRenderKey=runKey
  let shown=0,groups=0
  list.textContent=''
  for(const [id,group] of categories){
   if(filter&&id!==filter)continue
   const runs=group.runs.filter(r=>(!status||(status==='active'?stoppable(r):r.status===status))&&[r.id,r.name,labels[r.status],r.status==='succeeded'?'已完成':'',r.currentStep,new Date(r.createdAt).toLocaleString()].join(' ').toLowerCase().includes(query))
   if(!runs.length)continue
   groups++;shown+=runs.length
   const section=node('section',undefined,'workflow-run-group'),heading=node('div',undefined,'workflow-run-group-heading'),title=node('h2',group.name),grid=node('div',undefined,'workflow-run-grid')
   section.dataset.workflowId=id
   section.dataset.tone=String(Array.from(id).reduce((sum,ch)=>sum+ch.charCodeAt(0),0)%4)
   title.id='workflowRunGroup'+groups;section.setAttribute('aria-labelledby',title.id)
   heading.append(title,node('span',runs.length+' 个实例 · '+runs.filter(stoppable).length+' 个未结束','muted'));section.append(heading,grid)
   for(const run of runs){
    const row=node('article',undefined,'workflow-run-row'),info=node('div',undefined,'workflow-run-info'),head=node('div',undefined,'workflow-run-card-heading'),state=node('span',run.status==='succeeded'?'已完成':labels[run.status]||run.status,'workflow-run-status'),progress=node('progress')
    row.dataset.runId=run.id;row.dataset.status=run.status
    head.append(node('strong',formatShortTime(run.createdAt)),state)
    progress.max=Math.max(1,run.stepCount);progress.value=run.completed;progress.setAttribute('aria-label','已完成 '+run.completed+'/'+run.stepCount+' 步')
    const current=node('p',run.currentStep?'当前：'+run.currentStep:run.status==='succeeded'?'全部步骤已完成':'暂无当前步骤','workflow-run-current');current.title=current.textContent
    const code=node('small',run.id,'muted');code.title='实例编号：'+run.id
    info.append(head,current,progress,node('small',run.completed+'/'+run.stepCount+' 步 · '+new Date(run.createdAt).toLocaleString(),'muted'),code)
    const actions=node('div',undefined,'workflow-run-actions');if(run.artifactCount||run.deliveryCount)actions.append(button('产物 '+run.artifactCount+(run.deliveryCount?'/'+run.deliveryCount:''),async()=>{notice('');activeRun=run.id;runSelection='';pinnedSelection=false;detailSignature='';view('detail');await renderDetail();const section=$('workflowArtifacts');if(section){section.scrollIntoView({block:'nearest'});section.focus()}}));else info.append(node('small','尚未生成产物','muted'))
    row.append(info,actions);actions.append(button('查看步骤',async()=>{notice('');activeRun=run.id;runSelection='';pinnedSelection=false;detailSignature='';view('detail');await renderDetail()}))
    if(stoppable(run)){
     const stop=button('停止',async()=>{await stopListRun(run);await refresh();(stopAll.disabled?controls.back:stopAll).focus()},'停止实例：'+run.name)
     stop.dataset.workflowAction='stop';stop.disabled=stoppingAll||stoppingRuns.has(run.id);actions.prepend(stop)
    }
    grid.append(row)
   }
   list.append(section)
  }
  $('workflowRunSummary').textContent=groups+' 类流程 · '+shown+' / '+data.runs.length+' 个实例'
  if(!shown)list.append(node('p','暂无匹配的执行实例，可清除筛选查看全部。','muted'))
 }
 function renderArtifacts(result,host){
  const artifacts=(result.deliverables||result.artifacts||[]).filter(item=>item.status!=='skipped'),section=node('section',undefined,'workflow-artifacts'+(!artifacts.length?' is-empty':''));section.id='workflowArtifacts';section.tabIndex=-1;section.setAttribute('aria-label','工作流产物')
  const head=node('div',undefined,'workflow-section-heading');head.append(node('h3','工作流产物'),node('span',String(artifacts.length),'workflow-section-count'));section.append(head)
  if(!artifacts.length){const empty=node('div',undefined,'workflow-artifacts-empty'),copy=node('div');copy.append(node('strong','产物将在这里交付'),node('p',['failed','cancelled','interrupted'].includes(result.status)?'此次执行未完成，可展开节点记录查看中间结果。':'完成流程后，可在这里查看和下载报告、模型或场景文件。'));empty.append(glyph('file'),copy);section.append(empty)}
  if(artifacts.some(item=>!item.status||item.status==='delivered')&&result.status!=='succeeded')section.append(node('p','流程尚未完成，以下为已生成的部分产物。','muted'))
  for(const item of artifacts){
   const row=node('article',undefined,'workflow-artifact-item'),entry=result.workflow.nodes.find(n=>n.id===item.nodeId),info=node('div',undefined,'workflow-artifact-info'),actions=node('div',undefined,'workflow-artifact-actions')
   const title=node('strong',item.name);title.title=item.name;info.append(title,node('small',(item.status==='draft'?(item.size===0?'空白草稿 · ':'草稿 · '):item.status==='planned'?'待生成 · ':'已交付 · ')+(item.format||'文件').toUpperCase()+(item.size!==undefined?' · '+formatBytes(item.size):'')+' · '+(entry?entry.title:item.nodeId),'muted'))
   const preview=button(item.status==='draft'?'查看草稿':'查看',()=>openArtifact(result,item),'查看 '+item.name),download=button('',()=>downloadArtifact(result,item),'下载 '+item.name);if(item.status==='planned'){preview.disabled=true;download.disabled=true;preview.title='文件尚未生成，完成相应节点后可查看';download.title=preview.title}download.append(glyph('download'));download.className='workflow-icon-action';actions.append(preview,download);row.append(glyph('file','workflow-file-glyph'),info,actions);section.append(row)
  }
  host.append(section)
 }
 let artifactDialog=null,artifactDownload=null
 function closeArtifact(){if(artifactDialog)artifactDialog.close()}
 async function downloadArtifact(result,item,signal){
  if(artifactDownload)throw Error('已有产物正在下载，请稍候');const controller=new AbortController(),cancel=()=>controller.abort();artifactDownload=controller;if(signal){signal.addEventListener('abort',cancel,{once:true});if(signal.aborted)cancel()}
  try{return await readArtifactDownload(result,item,controller.signal)}finally{if(signal)signal.removeEventListener('abort',cancel);if(artifactDownload===controller)artifactDownload=null}
 }
 async function readArtifactDownload(result,item,signal){
  const chunks=[];let offset=0,total
  do{if(signal&&signal.aborted)return;const part=await api('artifact',{id:result.id,artifactId:item.id,offset});if(signal&&signal.aborted)return;if(total!==undefined&&part.size!==total||part.offset!==offset||part.next<offset||part.next===offset&&offset<part.size)throw Error('产物读取不完整');total=part.size;offset=part.next;chunks.push(Uint8Array.from(atob(part.bytes),c=>c.charCodeAt(0)))}while(offset<total)
  const url=URL.createObjectURL(new Blob(chunks)),link=node('a');link.href=url;link.download=item.name;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000)
 }
 async function openArtifact(result,item){
  closeArtifact();const prior=document.activeElement,dialog=node('dialog',undefined,'workflow-artifact-dialog'),header=node('header'),title=node('h2',item.name),body=node('div',undefined,'panel-preview'),controller=new AbortController();let url=''
  artifactDialog=dialog;title.id='workflowArtifactTitle';dialog.setAttribute('aria-labelledby',title.id)
  header.append(title,button('下载',()=>downloadArtifact(result,item,controller.signal)),button('关闭',()=>dialog.close()));dialog.append(header,body);document.body.append(dialog)
  dialog.addEventListener('close',()=>{controller.abort();if(url)URL.revokeObjectURL(url);dialog.remove();if(artifactDialog===dialog)artifactDialog=null;if(prior&&prior.isConnected)prior.focus()},{once:true});dialog.showModal();body.textContent='正在读取产物…'
  try{const value=await api('artifact',{id:result.id,artifactId:item.id,preview:true});if(controller.signal.aborted)return;const ext=item.name.split('.').pop().toLowerCase();let text=value.text||''
   if(value.bytes){const bytes=Uint8Array.from(atob(value.bytes),c=>c.charCodeAt(0));if(['text','markdown'].includes(value.kind))text=window.filePanel.decodeBytes(bytes).text;else url=URL.createObjectURL(new Blob([bytes],{type:value.mime}))}
   body.textContent='';if(value.status==='draft')body.append(node('p','这是执行开始时创建的草稿，尚未形成正式结果。结束节点完成后会发布最终文件。','workflow-draft-note'));window.filePreview.render(body,{...value,text,url,name:item.name,ext,kind:value.kind==='text'&&!['txt','log','csv'].includes(ext)?'code':value.kind});if(value.notice)body.append(node('p',value.notice,'muted'))
  }catch(e){if(!controller.signal.aborted)body.textContent=e.message}
 }
 function executionState(step){return step&&step.status==='succeeded'?'done':step&&['running','waiting'].includes(step.status)?'active':step&&['failed','interrupted','cancelled'].includes(step.status)?'error':'pending'}
 function executionLabel(step){return step&&step.status==='waiting'?(step.waitKind==='external'?'执行中 · 等待外部任务':'执行中 · 待人工处理'):step&&step.status==='succeeded'?'已结束':step&&['interrupted','cancelled'].includes(step.status)?labels[step.status]:step&&step.status==='skipped'?'未选择 · 已跳过':step&&step.status==='pending'?'待执行':labels[step&&step.status]||'待执行'}
 // Execution cards are DOM elements, so they need their own viewport rather
 // than the editor's LiteGraph wheel handler. Keep only the current run's view.
 function attachExecutionViewport(scroll,stage,width,height,result,positions,nodeWidth){
  executionMapCleanup()
  const fresh=!executionViewport||executionViewport.id!==result.id
  if(fresh)executionViewport={id:result.id,scale:1,x:0,y:0,selection:'',initialized:false}
  const view=executionViewport,extent=node('div',undefined,'workflow-map-extent')
  extent.append(stage);scroll.append(extent);scroll.tabIndex=0;scroll.setAttribute('aria-label','执行流程图，滚轮缩放，拖动空白平移')
  let stopped=false,drag=null,padX=0,padY=0,frame=null
  const remember=()=>{if(!stopped&&padX&&padY){view.x=(scroll.scrollLeft-padX)/view.scale;view.y=(scroll.scrollTop-padY)/view.scale}}
  const layout=()=>{
   if(stopped||!scroll.isConnected||!scroll.clientWidth||!scroll.clientHeight)return
   padX=scroll.clientWidth;padY=scroll.clientHeight
   extent.style.width=(width*view.scale+2*padX)+'px';extent.style.height=(height*view.scale+2*padY)+'px'
   stage.style.left=padX+'px';stage.style.top=padY+'px';stage.style.transform='scale('+view.scale+')'
   scroll.scrollLeft=padX+view.x*view.scale;scroll.scrollTop=padY+view.y*view.scale
   scroll.setAttribute('aria-label','执行流程图，缩放 '+Math.round(view.scale*100)+'%，滚轮缩放，拖动空白平移')
  }
  const zoom=(scale,x,y)=>{remember();const previous=view.scale;view.scale=Math.max(.1,Math.min(3,scale));view.x+=x/previous-x/view.scale;view.y+=y/previous-y/view.scale;layout()}
  const wheel=event=>{event.preventDefault();event.stopPropagation();if(drag||!event.deltaY)return;const rect=scroll.getBoundingClientRect();zoom(view.scale*(event.deltaY<0?1.1:1/1.1),event.clientX-rect.left,event.clientY-rect.top)}
  const down=event=>{if(event.button!==0||event.target.closest('.workflow-map-node'))return;remember();drag={id:event.pointerId,x:event.clientX,y:event.clientY,left:scroll.scrollLeft,top:scroll.scrollTop};scroll.setPointerCapture(event.pointerId);scroll.classList.add('is-panning');scroll.focus();event.preventDefault()}
  const move=event=>{if(!drag||event.pointerId!==drag.id)return;scroll.scrollLeft=drag.left-(event.clientX-drag.x);scroll.scrollTop=drag.top-(event.clientY-drag.y);remember()}
  const up=()=>{if(drag&&scroll.hasPointerCapture(drag.id))scroll.releasePointerCapture(drag.id);drag=null;scroll.classList.remove('is-panning')}
  const key=event=>{if(event.target!==scroll)return;if(['+','=','-','0'].includes(event.key)){event.preventDefault();zoom(event.key==='0'?1:view.scale*(event.key==='-'?1/1.1:1.1),scroll.clientWidth/2,scroll.clientHeight/2)}}
  const initial=()=>{if(stopped||!scroll.isConnected||!scroll.clientWidth||!scroll.clientHeight)return;const selected=positions.get(runSelection);if(!view.initialized){view.x=(width-scroll.clientWidth)/2;view.initialized=true}if(pinnedSelection&&selected&&view.selection!==runSelection){view.x=selected.x+nodeWidth/2-scroll.clientWidth/(2*view.scale);view.y=Math.max(0,selected.y-scroll.clientHeight/(3*view.scale))}view.selection=runSelection;layout()}
  scroll.addEventListener('wheel',wheel,{passive:false});scroll.addEventListener('scroll',remember);scroll.addEventListener('pointerdown',down);scroll.addEventListener('pointermove',move);scroll.addEventListener('pointerup',up);scroll.addEventListener('pointercancel',up);scroll.addEventListener('lostpointercapture',up);scroll.addEventListener('keydown',key);window.addEventListener('blur',up)
  const observer=new ResizeObserver(()=>layout());observer.observe(scroll)
  frame=requestAnimationFrame(initial)
  executionMapCleanup=()=>{if(stopped)return;remember();stopped=true;cancelAnimationFrame(frame);observer.disconnect();up();window.removeEventListener('blur',up);for(const [name,handler]of [['wheel',wheel],['scroll',remember],['pointerdown',down],['pointermove',move],['pointerup',up],['pointercancel',up],['lostpointercapture',up],['keydown',key]])scroll.removeEventListener(name,handler);executionMapCleanup=()=>{}}
 }
 function drawExecution(result,host){
  executionMapCleanup()
  const layout=node('div',undefined,'workflow-execution-layout'),left=node('section',undefined,'workflow-execution-map'),right=node('section',undefined,'workflow-workbench')
  left.setAttribute('aria-label','执行流程图');right.setAttribute('aria-label','节点执行工作台')
  const mapHeader=node('div',undefined,'workflow-map-header')
  const mapTitle=node('div',undefined,'workflow-map-title')
  mapTitle.append(node('strong','执行路径'),node('span','共 '+result.workflow.nodes.length+' 个节点 · '+result.steps.filter(step=>step.status==='succeeded').length+' 个已完成','muted'))
  const legend=node('div',undefined,'workflow-state-legend')
  for(const [state,label] of [['done','已结束'],['active','执行中'],['pending','待执行'],['error','失败']])legend.append(node('span',label,'workflow-state-'+state))
  const toggle=button(mapCollapsed?'展开执行路径':'收起执行路径',()=>{mapCollapsed=!mapCollapsed;detailSignature='';renderDetail()},mapCollapsed?'展开执行路径':'收起执行路径')
  toggle.className='workflow-map-toggle';toggle.setAttribute('aria-expanded',String(!mapCollapsed))
  const mapSide=node('div',undefined,'workflow-map-side');mapSide.append(legend,toggle)
  if(mapCollapsed)left.classList.add('is-collapsed')
  mapHeader.append(mapTitle,mapSide)
  left.append(mapHeader)
  const scroll=node('div',undefined,'workflow-map-scroll'),stage=node('div',undefined,'workflow-map-stage'),positions=new Map(),depth=new Map()
  for(const id of result.plan){const upstream=result.workflow.edges.filter(e=>e.to===id).map(e=>depth.get(e.from)||0);depth.set(id,upstream.length?Math.max(...upstream)+1:0)}
  // Include unconnected nodes as pending; the actual dependency edges remain visible.
  for(const entry of result.workflow.nodes)if(!depth.has(entry.id))depth.set(entry.id,Math.max(0,...depth.values())+1)
  const ranks=new Map();for(const entry of result.workflow.nodes){const rank=depth.get(entry.id);if(!ranks.has(rank))ranks.set(rank,[]);ranks.get(rank).push(entry)}
  const {width:NODE_W,height:NODE_H}=readCardTheme(),GAP_X=24,GAP_Y=NODE_H+52
  const columns=Math.max(1,...[...ranks.values()].map(items=>items.length)),width=Math.max(360,columns*(NODE_W+GAP_X)+48),height=(Math.max(...depth.values())+1)*GAP_Y+48
  stage.style.width=width+'px';stage.style.height=height+'px'
  for(const [rank,entries] of ranks)entries.forEach((entry,index)=>positions.set(entry.id,{x:(width-entries.length*(NODE_W+GAP_X)+GAP_X)/2+index*(NODE_W+GAP_X),y:rank*GAP_Y+24}))
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('width',width);svg.setAttribute('height',height);svg.setAttribute('aria-hidden','true')
  const executionRectangles=[...positions].map(([id,p])=>({id,left:p.x,top:p.y,right:p.x+NODE_W,bottom:p.y+NODE_H})),executionEdges=[]
  result.workflow.edges.forEach((edge,id)=>{const from=positions.get(edge.from),to=positions.get(edge.to);if(from&&to)executionEdges.push({id,start:[from.x+NODE_W/2,from.y+NODE_H],end:[to.x+NODE_W/2,to.y],source:edge.from,target:edge.to,startDirection:'down',endDirection:'up'})})
  const executionRoutes=window.workflowLinkRouting.create(executionRectangles).routeAll(executionEdges)
  const defs=document.createElementNS(svg.namespaceURI,'defs');svg.append(defs)
  for(const edge of executionEdges){const points=executionRoutes.get(edge.id);if(!points)continue;const path=document.createElementNS(svg.namespaceURI,'path');path.setAttribute('d',window.workflowLinkRouting.svgPath(window.workflowLinkRouting.commands(points,executionRectangles)));const gradient=document.createElementNS(svg.namespaceURI,'linearGradient'),gradientId='workflow-route-'+edge.id;gradient.id=gradientId;gradient.setAttribute('gradientUnits','userSpaceOnUse');for(const [key,value]of Object.entries({x1:points[0][0],y1:points[0][1],x2:points[points.length-1][0],y2:points[points.length-1][1]}))gradient.setAttribute(key,value);for(const [offset,color]of [['0%',window.workflowLinkRouting.PORT_COLORS.output],['22%',window.workflowLinkRouting.PORT_COLORS.output],['78%',window.workflowLinkRouting.PORT_COLORS.input],['100%',window.workflowLinkRouting.PORT_COLORS.input]]){const stop=document.createElementNS(svg.namespaceURI,'stop');stop.setAttribute('offset',offset);stop.setAttribute('stop-color',color);gradient.append(stop)}defs.append(gradient);path.style.stroke='url(#'+gradientId+')';const original=result.workflow.edges[edge.id],source=result.steps.find(s=>s.id===original.from),target=result.steps.find(s=>s.id===original.to),unused=source&&source.route&&source.route.outputSlot!==(original.outputSlot||0)||source&&source.status==='skipped'||target&&target.status==='skipped';if(unused){path.style.opacity='.25';path.setAttribute('stroke-dasharray','4 5')}else if(source&&source.route){path.style.strokeDasharray='none'}svg.append(path)}
  const returnEdges=window.workflowLinkRouting.rejectionEdges(result.workflow).map((edge,index)=>{const from=positions.get(edge.from),to=positions.get(edge.to);return{id:'return:'+index,source:edge.from,target:edge.to,start:[from.x,from.y+NODE_H*.35],end:[to.x,to.y+NODE_H*.7],startDirection:'left',endDirection:'left',label:edge.label}}),returnRoutes=window.workflowLinkRouting.create(executionRectangles).routeAll(returnEdges)
  const svgLabel=(points,text)=>{if(!text)return;const p=window.workflowLinkRouting.pointAt(points,.5),label=document.createElementNS(svg.namespaceURI,'text');label.setAttribute('x',p[0]);label.setAttribute('y',p[1]-7);label.setAttribute('text-anchor','middle');label.style.fill='var(--text)';label.style.fontSize='11px';label.style.paintOrder='stroke';label.style.stroke='var(--panel)';label.style.strokeWidth='4px';label.textContent=text;svg.append(label)}
  const svgDirection=points=>{const end=points[points.length-1],before=points[points.length-2];if(!before)return;const arrow=document.createElementNS(svg.namespaceURI,'path'),angle=Math.atan2(end[1]-before[1],end[0]-before[0])*180/Math.PI;arrow.setAttribute('d','M 0 0 L -8 -4 L -8 4 Z');arrow.setAttribute('transform','translate('+end.join(' ')+') rotate('+angle+')');arrow.style.fill=window.workflowLinkRouting.PORT_COLORS.input;arrow.style.stroke='none';svg.append(arrow)}
  for(const edge of returnEdges){const points=returnRoutes.get(edge.id);if(!points)continue;const path=document.createElementNS(svg.namespaceURI,'path');path.setAttribute('d',window.workflowLinkRouting.svgPath(window.workflowLinkRouting.commands(points,executionRectangles)));path.dataset.rejectionFrom=edge.source;path.dataset.rejectionTo=edge.target;const gradient=document.createElementNS(svg.namespaceURI,'linearGradient'),id='workflow-return-gradient-'+edge.id;gradient.id=id;gradient.setAttribute('gradientUnits','userSpaceOnUse');for(const [key,value]of Object.entries({x1:edge.start[0],y1:edge.start[1],x2:edge.end[0],y2:edge.end[1]}))gradient.setAttribute(key,value);for(const [offset,color]of [['0%',window.workflowLinkRouting.PORT_COLORS.output],['100%',window.workflowLinkRouting.PORT_COLORS.input]]){const stop=document.createElementNS(svg.namespaceURI,'stop');stop.setAttribute('offset',offset);stop.setAttribute('stop-color',color);gradient.append(stop)}defs.append(gradient);path.style.stroke='url(#'+id+')';path.setAttribute('stroke-dasharray','6 4');const title=document.createElementNS(svg.namespaceURI,'title');title.textContent=edge.label;path.append(title);svg.append(path);svgDirection(points);svgLabel(points,edge.label)}
  for(const edge of executionEdges){const original=result.workflow.edges[edge.id],source=result.workflow.nodes.find(n=>n.id===original.from),points=executionRoutes.get(edge.id);if(points)svgDirection(points);if(points&&source&&source.type==='condition'){const config=source.branch,route=[...config.cases,config.default][original.outputSlot||0];svgLabel(points,route&&route.name)}}
  stage.append(svg)
  for(const entry of result.workflow.nodes){const step=result.steps.find(s=>s.id===entry.id),pos=positions.get(entry.id),state=executionState(step),isWaiting=step&&step.status==='waiting';const card=button('',()=>{runSelection=entry.id;pinnedSelection=true;detailSignature='';renderDetail()},entry.title+' · '+executionLabel(step));card.className='workflow-map-node workflow-state-'+state+(isWaiting?' is-waiting':'')+(runSelection===entry.id?' selected':'');card.setAttribute('aria-pressed',String(runSelection===entry.id));card.style.left=pos.x+'px';card.style.top=pos.y+'px';card.style.width=NODE_W+'px';card.style.height=NODE_H+'px';card.append(node('span',result.plan.includes(entry.id)?String(result.plan.indexOf(entry.id)+1).padStart(2,'0'):'—','workflow-map-index'),nodeTitle(entry),node('span',executionLabel(step),'workflow-map-state'),node('small',(step&&step.route?'已选：'+step.route.name:((data.nodes.find(n=>n.type===entry.type)||{}).name||entry.type))+(interactionName(entry.interaction)?' · '+interactionName(entry.interaction):''),'workflow-map-type'));stage.append(card)}
  left.append(scroll);layout.append(left,right);host.append(layout)
  attachExecutionViewport(scroll,stage,width,height,result,positions,NODE_W)
  const entry=result.workflow.nodes.find(n=>n.id===runSelection),step=result.steps.find(s=>s.id===runSelection)
  if(!entry){right.append(node('p','选择左侧节点查看执行过程。'));return}
  const propertyHeader=node('header',undefined,'workflow-property-header'),context=node('div',undefined,'workflow-workbench-context'),propertyTitle=node('div',undefined,'workflow-node-title'),index=result.plan.indexOf(entry.id)
  context.append(node('span','节点工作台'),node('span',(index<0?'未纳入执行路径':'步骤 '+String(index+1).padStart(2,'0')+' / '+result.plan.length)+(interactionName(entry.interaction)?' · 人工'+interactionName(entry.interaction):'')));propertyTitle.append(node('h2',entry.title),node('span',executionLabel(step),'workflow-status-pill workflow-status-'+executionState(step)));propertyHeader.append(context,propertyTitle);right.append(propertyHeader)
  const workbenchBody=node('div',undefined,'workflow-workbench-body');right.append(workbenchBody)

  const history=node('details',undefined,'workflow-node-evidence');history.append(node('summary','节点输入与执行记录'));const propertyContent=node('div');history.append(propertyContent)
  if(entry.type==='tool'&&entry.tool){
   const toolName=entry.tool.name
   history.open=true
   propertyContent.append(node('p',(toolName.startsWith('mcp__')?'MCP 工具：':'固定工具：')+toolName))
  }
  if(entry.description)propertyContent.append(node('p',entry.description))
  if(step&&step.attempt)propertyContent.append(node('p','第 '+step.attempt+' 次尝试'+(entry.type==='agent'&&step.agentSessionId?' · Agent '+step.agentSessionId:''),'muted'))
  if(step&&step.partial)propertyContent.append(node('pre',step.partial))
  if(step&&step.data!==undefined){const details=node('details');details.append(node('summary','结构化结果'),node('pre',JSON.stringify(step.data,null,2)));propertyContent.append(details)}
  if(step&&['failed','interrupted','paused','waiting'].includes(result.status)&&!['pending','skipped'].includes(step.status))propertyContent.append(button('从此步骤重试',async()=>{if(!await window.appDialogs.confirm('从“'+entry.title+'”重新执行？此步及下游的当前结果将失效，历史尝试保留。若涉及工具或外部接口，请先核查中间结果及外部操作是否已完成。'))return;await api('retry',{id:result.id,nodeId:entry.id,confirmExternal:true});pinnedSelection=false;detailSignature='';await refresh()}))
  if(step&&step.input)propertyContent.append(node('pre',step.input));if(step&&step.output)propertyContent.append(node('pre',step.output));if(step&&step.error)propertyContent.append(node('p',step.error,'workflow-error'));for(const file of step&&step.files||[])propertyContent.append(node('p','附件：'+file.name));
  if(step&&step.timeline&&step.timeline.length){
   const records=node('details'),list=node('ul')
   const hasToolActivity=step.timeline.some(fact=>fact.tool)
   if(entry.type==='tool'||hasToolActivity){records.open=true;history.open=true}
   records.append(node('summary','执行记录'))
   for(const fact of step.timeline){
    const row=node('li',new Date(fact.at).toLocaleTimeString()+' · '+fact.message)
    if(fact.output)row.append(node('pre',fact.output))
    list.append(row)
   }
   records.append(list);propertyContent.append(records)
  }
  const task=node('section',undefined,'workflow-current-task'),external=result.steps.find(s=>s.status==='waiting'&&s.waitKind==='external'),waiting=result.steps.find(s=>s.status==='waiting'&&s.waitKind!=='external'),waitingEntry=waiting&&result.workflow.nodes.find(n=>n.id===waiting.id)
  const taskHead=node('div',undefined,'workflow-task-heading'),taskTitle=node('div');taskTitle.append(node('h3',waiting?(waiting.id===runSelection?'当前待办':'当前待办 · '+waiting.title):'当前待办'))
  taskHead.append(taskTitle);task.append(taskHead)

  for(const key of taskForms.keys())if(key.startsWith(result.id+':')&&(!waiting||key!==result.id+':'+waiting.taskId))taskForms.delete(key)
  if(waiting){
   const analyze=button('在会话中处理',()=>window.workflowChat.openRun(result));analyze.prepend(glyph('customize'));analyze.className='workflow-analyze-action';taskHead.append(analyze)
   if(waiting.id!==runSelection){const locate=button('',()=>{runSelection=waiting.id;pinnedSelection=false;detailSignature='';renderDetail()},'定位当前待办节点：'+waiting.title);locate.className='workflow-locate-action';locate.append(glyph('wf-fit'));taskTitle.classList.add('workflow-current-task-title');taskTitle.append(locate)}
   const taskActions=renderHumanForm(result,waitingEntry,waiting,task);if(taskActions)right.append(taskActions)
  }else task.append(node('p',external?'正在查询已有外部任务：'+external.title+'，无需人工操作。':result.status==='running'?'系统正在自动处理，无需人工操作。':result.status==='pending'?'等待执行。':'此实例当前没有待办。','muted'))
  if(step&&step.output)propertyContent.append(button('复制结果',()=>copyText(step.output)))
  workbenchBody.append(task,history);renderArtifacts(result,workbenchBody)
 }
 function filePayload(file){return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve({name:file.name,data:String(reader.result).split(',')[1]||''});reader.onerror=()=>reject(Error('文件读取失败：'+file.name));reader.readAsDataURL(file)})}
function buildHumanTask(options){
 const {entry,interaction,modes,schema,view,step,flowView,formId}=options
 const terminate=interaction&&interaction.rejectAction==='terminate'
 const form=node('form'),inputLabel=node('label',undefined,'workflow-upload-field'),uploadHeading=node('span','附件'+(modes.includes('upload')?'（必填）':'（可选）'),'workflow-field-label'),zone=node('span',undefined,'workflow-upload-zone'),zoneText=node('span',undefined,'workflow-upload-copy'),files=node('input')
 form.id=formId
 files.type='file';files.multiple=true;files.required=modes.includes('upload')&&!((step&&step.returnFiles)||[]).length;files.setAttribute('aria-label','添加附件')
 const hint=node('span','最多 3 个文件，合计 512 KB','workflow-upload-hint');hint.id=formId+'UploadHint'
 zoneText.append(node('strong','点击选择或拖入文件'),hint);zone.append(glyph('upload'),zoneText,files);inputLabel.append(uploadHeading,zone)
 const selectedList=node('ul',undefined,'workflow-selected-files');selectedList.setAttribute('aria-label','已选附件');selectedList.setAttribute('aria-live','polite')
 const label=node('label',undefined,'workflow-conclusion-field'),conclusion=node('textarea');label.append(node('span',modes.includes('approval')?'审批意见（必填）':'处理结论（必填）','workflow-field-label'));conclusion.rows=4;conclusion.maxLength=16000;conclusion.required=true;conclusion.placeholder=modes.includes('approval')?'说明审批意见、判断依据或需要修改的内容…':'填写你的判断、结论或需要补充的说明…';label.append(conclusion)
 const error=node('p',undefined,'workflow-error');error.id=formId+'Error';error.setAttribute('role','alert');conclusion.setAttribute('aria-describedby',error.id);files.setAttribute('aria-describedby',hint.id+' '+error.id)
 function setFiles(list){
  if(list.length>3||list.reduce((sum,file)=>sum+file.size,0)>512*1024){error.textContent='最多 3 个附件，合计不能超过 512KB。';files.setAttribute('aria-invalid','true');return false}
  const transfer=new DataTransfer();for(const file of list)transfer.items.add(file);files.files=transfer.files;error.textContent='';files.removeAttribute('aria-invalid');renderSelected();return true
 }
 function renderSelected(){selectedList.textContent='';for(const [index,file]of Array.from(files.files||[]).entries()){const row=node('li'),name=node('span',file.name),size=node('small',formatBytes(file.size),'muted'),remove=button('',()=>setFiles(Array.from(files.files).filter((_,i)=>i!==index)),'移除附件 '+file.name);remove.append(glyph('close'));name.title=file.name;row.append(glyph('file'),name,size,remove);selectedList.append(row)}}
 files.addEventListener('change',()=>{const list=Array.from(files.files||[]);if(!setFiles(list)){files.value='';renderSelected()}})
 zone.addEventListener('dragover',event=>{event.preventDefault();event.stopPropagation();zone.classList.add('is-dragging')})
 zone.addEventListener('dragleave',event=>{if(!zone.contains(event.relatedTarget))zone.classList.remove('is-dragging')})
 zone.addEventListener('drop',event=>{event.preventDefault();event.stopPropagation();zone.classList.remove('is-dragging');setFiles(Array.from(files.files||[]).concat(Array.from(event.dataTransfer&&event.dataTransfer.files||[])))})
 const decision=node('fieldset',undefined,'workflow-decision'),legend=node('legend','审批结论');decision.append(legend)
 let reviewReject=false
 const choice=()=>{if(interaction&&interaction.type==='review'&&reviewReject)return 'reject';const picked=decision.querySelector('input[name=workflowDecision]:checked');return picked?picked.value:''}
 let reason=null,reasonLabel=null
 if(modes.includes('approval'))for(const [value,title] of [['approve',interaction?'通过并继续':'通过'],['reject',interaction?terminate?'驳回并终止':'驳回并退回修改':'不通过']]){const row=node('label',undefined,'workflow-radio'),radio=node('input');radio.type='radio';radio.name='workflowDecision';radio.value=value;radio.required=true;if(interaction&&value==='approve')radio.checked=true;row.append(radio,document.createTextNode(title));if(value==='reject'&&interaction&&flowView&&!flowView.canReject){radio.disabled=true;row.title='没有可退回的上游人工办理环节';row.classList.add('is-disabled')}decision.append(row)}
 if(interaction&&['approve','review'].includes(interaction.type)){
  reasonLabel=node('label',undefined,'workflow-conclusion-field');reasonLabel.append(node('span','驳回原因（必填）','workflow-field-label'))
  reason=node('textarea');reason.rows=4;reason.maxLength=16000;reason.placeholder=terminate?'说明终止原因…':'说明需要修改的内容与依据，退回后由上游办理环节重新提交…'
  reasonLabel.append(reason);reasonLabel.hidden=true;decision.append(reasonLabel)
  const target=flowView&&flowView.returnTargetTitle
  decision.append(node('p',terminate?'驳回后终止本实例，后续步骤不再执行。':target?'驳回后退回「'+target+'」修改；原有处理记录与已交付的产物版本都会保留。':'没有可退回的上游人工办理环节，此节点只能通过。','muted'))
 }
 if(interaction&&interaction.type==='review'){legend.textContent='退回修改';decision.hidden=true}
 const reviewed=node('input');reviewed.type='checkbox';reviewed.required=modes.includes('read')&&!interaction
 const attachmentBlock=node('div',undefined,'workflow-processing-block');attachmentBlock.append(inputLabel,selectedList)
 const reused=new Set(((step&&step.returnFiles)||[]).map(f=>f.ref))
 if(reused.size){const previous=node('div',undefined,'workflow-reused-files');previous.append(node('p','上轮附件已保留，可继续使用或移除后重新上传。','muted'));for(const file of step.returnFiles){const row=node('label',undefined,'workflow-radio'),check=node('input');check.type='checkbox';check.checked=true;check.addEventListener('change',()=>{if(check.checked)reused.add(file.ref);else reused.delete(file.ref);files.required=modes.includes('upload')&&!reused.size});row.append(check,document.createTextNode(file.name+' · '+formatBytes(file.size)));previous.append(row)}attachmentBlock.prepend(previous)}
 let readValues=null
 for(const block of view.blocks){
  if(block.type==='instructions'&&(block.text||(step&&step.waitReason)||entry.text)){const requirements=node('details',undefined,'workflow-task-requirements workflow-processing-block');requirements.open=true;requirements.append(node('summary',block.title||'处理要求'),node('p',block.text||(step&&step.waitReason)||entry.text||'请查看本步骤资料后继续。'));form.append(requirements)}
  if(block.type==='reference'){const reference=node('section',undefined,'workflow-processing-block workflow-processing-reference');reference.append(node('h4',block.title||'参考资料'),node('pre',String(block.source==='partial'?(step&&step.partialData!==undefined?JSON.stringify(step.partialData,null,2):step&&step.partial)||'暂无中间结果':(step&&step.inputData!==undefined?JSON.stringify(step.inputData,null,2):step&&step.input)||'暂无上游输入')));form.append(reference)}
  if(block.type==='form'&&schema)readValues=window.workflowForms.render(form,schema,step?(step.partialData||step.inputData):undefined,block.title)
  if(block.type==='attachments'){uploadHeading.textContent=(block.title||'附件')+(modes.includes('upload')?'（必填）':'（可选）');form.append(attachmentBlock)}
  if(block.type==='conclusion'){conclusion.required=block.required!==false;label.firstChild.textContent=(block.title||(modes.includes('approval')?'审批意见':'处理结论'))+(conclusion.required?'（必填）':'（可选）');form.append(label)}
 }
 if(modes.includes('approval')||interaction&&interaction.type==='review'&&flowView&&flowView.canReject)form.append(decision)
 if(modes.includes('read')&&!interaction){const readLabel=node('label',undefined,'workflow-radio workflow-review-confirm');readLabel.append(reviewed,document.createTextNode('我已审阅资料和相关节点的执行记录'));form.append(readLabel)}
 const actions=node('div',undefined,'workflow-task-actions'),submitTitle=interaction?(interaction.type==='approve'?'通过并继续':interaction.type==='review'?'已审阅，继续':'完成并继续'):(step&&step.waitKind==='agent'?'补充并重新执行 Agent':view.blocks.some(b=>['form','attachments','conclusion'].includes(b.type))?'提交并继续':'确认并继续'),submit=node('button',submitTitle);submit.type='submit';submit.setAttribute('form',form.id);submit.append(glyph('chevron-right'));actions.append(node('span',interaction&&interaction.type==='approve'?terminate?'通过后继续，驳回后终止':'通过后进入下一步，驳回则退回修改':'确认后进入下一步','muted'),submit)
 const fieldsBeforeDecision=Array.from(form.querySelectorAll('input,textarea,select')).filter(field=>!decision.contains(field)),initialDisabled=new Map(fieldsBeforeDecision.map(field=>[field,field.disabled]))
 const sync=()=>{const rejected=choice()==='reject';if(interaction&&interaction.type==='review')decision.hidden=!rejected;if(reasonLabel)reasonLabel.hidden=!rejected;if(reason)reason.required=rejected;for(const field of fieldsBeforeDecision)field.disabled=rejected||initialDisabled.get(field);submit.textContent=rejected?terminate?'驳回并终止':'驳回并退回':submitTitle;submit.append(glyph('chevron-right'))}
 if(interaction&&modes.includes('approval'))for(const radio of decision.querySelectorAll('input[name=workflowDecision]'))radio.addEventListener('change',sync)
 if(interaction&&interaction.type==='review'&&flowView&&flowView.canReject){const reject=button('驳回',()=>{reviewReject=!reviewReject;reject.textContent=reviewReject?'取消驳回':'驳回';sync();if(reviewReject)reason.focus()});reject.className='workflow-review-reject';actions.insertBefore(reject,submit)}
 form.append(error)
 return {form,error,files,label,conclusion,reason,decision,choice,reviewed,reused,submit,submitTitle,sync,actions,readValues:()=>readValues}
}
function humanTaskView(entry,step,result){
 const interaction=entry&&entry.type==='human'&&entry.interaction&&(!step||(step.waitKind!=='agent'&&step.waitKind!=='evaluation'))?entry.interaction:null
 const flowView=interaction&&result?result.interactionViews&&result.interactionViews[step.id]:null
 const modes=interaction?[interaction.type==='approve'?'approval':interaction.type==='review'?'read':'review',...(humanModes(entry).includes('upload')?['upload']:[])]:(step&&step.waitKind==='agent')?['review']:(step&&step.waitKind==='evaluation')?['review','approval','read']:humanModes(entry||{})
 const schema=step&&step.waitKind==='agent'?null:step&&step.waitKind==='evaluation'?entry.outputSchema:entry.inputSchema
 const view=result&&result.processingViews&&result.processingViews[step.id]||entry.processing||{version:1,blocks:[{type:'instructions'},...(schema?[{type:'form'}]:[]),{type:'attachments'},{type:'conclusion',required:true}]}
 return {interaction,flowView,modes,schema,view}
}
function renderHumanForm(result,entry,step,task,options={}){
 const key=result.id+':'+step.taskId
 const {interaction,flowView,modes,schema,view}=humanTaskView(entry,step,result)
 if(options.cache!==false&&taskForms.has(key)){const cached=taskForms.get(key);task.append(cached.content);return cached.actions}
 const content=node('div'),cached={content,actions:null};task.append(content);task=content;if(options.cache!==false)taskForms.set(key,cached)
 content.className='workflow-human-content'
 const built=buildHumanTask({entry,interaction,modes,schema,view,step,flowView,formId:(options.formPrefix||'workflowTaskForm-')+result.id+'-'+step.taskId})
 const {form,error,files,label,conclusion,reason,choice,reviewed,reused,submit,sync}=built
 cached.actions=built.actions
 form.addEventListener('keydown',event=>{if(event.key==='Enter'&&(event.isComposing||event.keyCode===229))event.preventDefault()})
 form.addEventListener('submit',async event=>{
  event.preventDefault();if(submit.disabled)return;error.textContent='';submit.disabled=true;submit.textContent='正在提交…';form.setAttribute('aria-busy','true')
  try{const selected=Array.from(files.files||[]);if(selected.length>3||selected.reduce((sum,file)=>sum+file.size,0)>512*1024)throw Error('最多3个附件，总大小不能超过512KB');files.removeAttribute('aria-invalid')
   const approvable=modes.includes('approval'),rejected=!!interaction&&choice()==='reject'||approvable&&choice()==='reject'
   if(approvable&&!choice())throw Error(interaction?'请选择通过或驳回':'请选择通过或不通过')
   if(rejected&&reason&&!reason.value.trim())throw Error('请填写驳回原因（最多16000字）')
   const payload=rejected&&interaction?[]:await Promise.all(selected.map(filePayload)),values=built.readValues()
   await api('submit',{id:result.id,nodeId:step.id,taskId:step.taskId,conclusion:rejected&&reason?reason.value:label.isConnected?conclusion.value:'',values:rejected&&interaction?undefined:values?values():undefined,reuseFiles:rejected&&interaction?[]:Array.from(reused),reviewed:reviewed.checked||!!(interaction&&interaction.type==='review'),decision:approvable||rejected?choice():'confirm',files:payload})
   // 退回信息由实例头部的退回横幅承载，页面顶部不再重复提示。
   pinnedSelection=false;detailSignature='';notice('')
   if(options.onSubmitted)await options.onSubmitted()
   else await refresh()
  }catch(e){error.textContent=e.message}finally{submit.disabled=false;sync();form.removeAttribute('aria-busy')}
 })
 task.append(form);return built.actions
}

 async function renderDetail(){
  const id=activeRun;if(!id)return
  const result=await api('detail',{id});if(mode!=='detail'||id!==activeRun)return
  const signature=JSON.stringify(result);if(signature===detailSignature)return;detailSignature=signature;runDetail=result
  if(!pinnedSelection||!result.workflow.nodes.some(n=>n.id===runSelection)){
   const lastToolStep=result.steps.slice().reverse().find(s=>s.timeline&&s.timeline.some(fact=>fact.tool))
   runSelection=(result.steps.find(s=>['running','waiting','failed'].includes(s.status))||result.steps.find(s=>s.status==='pending')||lastToolStep||result.steps[0]||{}).id
  }
  const host=$('workflowRunDetail');executionMapCleanup();host.textContent=''
  const runState=result.status==='succeeded'?'done':result.status==='failed'?'error':['running','waiting','paused'].includes(result.status)?'active':'pending'
  const head=node('header',undefined,'workflow-detail-heading')
  const titleWrap=node('div',undefined,'workflow-detail-title')
  const titleRow=node('div',undefined,'workflow-detail-title-row')
  const heading=node('h1',result.name);heading.id='workflowDetailHeading';heading.title=result.name;titleRow.append(heading,node('span',labels[result.status]||result.status,'workflow-status-pill workflow-status-'+runState))
  const meta=node('p','实例 #'+String(result.id).slice(0,8)+' · 版本 v'+result.revision+' · '+result.workflow.nodes.length+' 个节点','workflow-detail-meta');meta.title='实例 '+result.id;titleWrap.append(titleRow,meta)
  const actions=node('div',undefined,'workflow-detail-actions');actions.setAttribute('role','group');actions.setAttribute('aria-label','实例操作')
  if(['pending','running','waiting','paused'].includes(result.status))actions.append(button('停止执行',async()=>{await api('stop',{id});detailSignature='';await refresh()}))
  else if(data.workflows.some(w=>w.id===result.workflowId))actions.append(button('再次执行',async()=>{const next=await startRun(data.workflows.find(w=>w.id===result.workflowId));if(!next)return;activeRun=next.id;runSelection='';pinnedSelection=false;detailSignature='';await refresh()}))
  if(result.status==='running')actions.append(button(result.pauseRequested?'等待当前步骤结束后暂停':'暂停',async()=>{await api('pause',{id});detailSignature='';await refresh()}))
  if(result.status==='paused')actions.append(button(result.externalConfirm&&result.externalConfirm.length?'已核查，继续执行':'继续执行',async()=>{
   let confirmExternal=false
   if(result.externalConfirm&&result.externalConfirm.length){
    const key=result.replayGuard?result.replayGuard.nodeId:result.plan.find(id=>result.externalConfirm.includes(id)),entry=result.steps.find(s=>s.id===key),names=entry?entry.title:key
    if(!await window.appDialogs.confirm('重新执行会再次调用外部接口或工具：'+names+'。\n\n请先确认上一次调用与中间结果，确实需要重放时再继续。'))return
    confirmExternal=true
   }
   await api('resume',{id,confirmExternal});detailSignature='';await refresh()}))
  actions.append(controls.close);head.append(controls.back,titleWrap,actions)
  host.append(head);page.classList.add('workflow-detail-ready');page.setAttribute('aria-labelledby',heading.id)
  if(result.returnedFrom){
   const returned=node('div',undefined,'workflow-return-banner')
   const copy=node('div');copy.append(node('strong','「'+result.returnedFrom.title+'」驳回，退回「'+result.returnedFrom.targetTitle+'」修改'),node('p',result.returnedFrom.reason,'muted'))
   returned.append(glyph('wf-marquee'),copy);host.append(returned)
  }
  if(result.externalConfirm&&result.externalConfirm.length)host.append(node('p','退回后需要重新执行外部操作：'+result.externalConfirm.map(key=>{const entry=result.steps.find(s=>s.id===key);return entry?entry.title:key}).join('、')+'。核查上一次调用与中间结果后点“已核查，继续执行”。','workflow-checkpoint-note'))
  if(result.error)host.append(node('p',result.error,'workflow-error'))
  drawExecution(result,host)
 }
 function renderExecutionSummary(n){
  const host=$('workflowExecutionSummary'),preview=$('workflowExecutionMiniPreview'),supported=!!n&&!['start','end','input','output','condition','merge'].includes(n.type.split('/')[1])
  host.classList.toggle('hidden',!supported);$('workflowExecutionDesign').disabled=!supported;preview.textContent=''
  if(!supported)return
  const props=n.properties,human=n.type==='workflow/human',schema=props.inputSchema,blocks=(props.processing&&props.processing.blocks)||[],names=[]
  if(schema)names.push('表单 '+Object.keys(schema.properties||{}).length+' 项')
  if(blocks.some(b=>b.type==='attachments')||humanModes(props).includes('upload'))names.push('文件上传')
  if(blocks.some(b=>b.type==='conclusion'))names.push(blocks.find(b=>b.type==='conclusion').title||'备注')
  if(human)names.push(interactionName(props.interaction)||'保留原有处理方式')
  $('workflowExecutionSummaryText').textContent=human?(names.join(' · ')||'备注 · 审阅批复'):'自动执行 · 可用 AI 设计执行要求与数据规范'
  if(human){const entry={...props,id:props.workflowId,type:'human',title:n.title},interaction=props.interaction||{version:1,type:interactionPreset(props)},modes=humanModes(props),view=props.processing||{version:1,blocks:[{type:'instructions'},...(schema?[{type:'form'}]:[]),...(modes.includes('upload')?[{type:'attachments'}]:[]),{type:'conclusion',title:'备注',required:!props.interaction}]},target=detectRejectTarget(editorDefinition(),props.workflowId).detected,built=buildHumanTask({entry,interaction,modes,schema,view,step:null,flowView:{canReject:!!target,returnTargetTitle:target&&target.title},formId:'workflowPropertyPreview'});const content=node('section',undefined,'workflow-current-task');content.append(built.form);preview.append(content,built.actions);preview.onsubmit=event=>event.preventDefault()}
 }
 $('workflowExecutionDesign').addEventListener('click',async()=>{
  const target=selectedNode;if(!target)return
  if(!window.workflowExecutionDesigner){notice('执行设计面板尚未加载');return}
  const definition=editorDefinition(),entry=definition.nodes.find(n=>n.id===target.properties.workflowId)
  try{await window.workflowExecutionDesigner.open({node:entry,workflow:definition,onApply:async design=>{
   if(!graph||!graph._nodes.includes(target))throw Error('当前节点已变更，请重新打开执行设计')
   const props=target.properties;props.text=design.instruction||''
   for(const key of ['interaction','inputSchema','outputSchema','processing','bindings']){if(design[key]===undefined||design[key]===null)delete props[key];else props[key]=JSON.parse(JSON.stringify(design[key]))}
   if(design.runPermission!==undefined&&['workflow/agent','workflow/tool'].includes(target.type)){const key=target.type==='workflow/tool'?'tool':'agent';props[key]={...props[key],permission:design.runPermission}}
   if(target.type==='workflow/human'&&props.interaction){props.humanKind=props.interaction.type==='approve'?'approval':props.interaction.type==='review'?'read':'review';props.humanModes=[props.humanKind,...((props.processing&&props.processing.blocks||[]).some(b=>b.type==='attachments'&&b.required)?['upload']:[])]}
   if(props.schemaErrors)for(const key of ['inputSchema','outputSchema','bindings'])delete props.schemaErrors[key]
   dirty=true;parameter(target);graph.setDirtyCanvas(true,true);notice('执行设计已应用到当前草稿，请保存流程。')
  }})}catch(error){notice(error.message)}
 })
 $('workflowSimulate').addEventListener('click',()=>{if(window.workflowSimulation)window.workflowSimulation.open({workflow:editorDefinition()}).catch(error=>notice(error.message));else notice('自测面板尚未加载')})
 // 已取消「高级设置」折叠：步骤说明／结构化参数／端口，以及交互类型与补充内容，全部收进「节点执行设计 → 节点配置」。
 function adaptivePorts(n){
  const rect=node=>({left:node.pos[0],top:node.pos[1]-LiteGraph.NODE_TITLE_HEIGHT,right:node.pos[0]+node.size[0],bottom:node.pos[1]+node.size[1]}),ports=[]
  for(const input of [true,false])for(const [index,port]of(n[input?'inputs':'outputs']||[]).entries()){
   if(!portVisible(n,input,index)||port._workflowTemporary)continue
   const ids=input?[port.link]:port.links||[],peers=ids.map(id=>graph&&graph.links[id]).filter(Boolean).map(link=>graph.getNodeById(input?link.origin_id:link.target_id)).filter(Boolean).map(rect)
   ports.push({key:(input?'i':'o')+index,input,peers})
  }
  const layout=window.workflowLinkRouting.portLayout(rect(n),ports),dirs={left:LiteGraph.LEFT,right:LiteGraph.RIGHT,up:LiteGraph.UP,down:LiteGraph.DOWN}
  for(const input of [true,false])for(const [index,port]of(n[input?'inputs':'outputs']||[]).entries()){const placed=layout.get((input?'i':'o')+index);if(placed)port.dir=dirs[placed.direction];port.color_on=port.color_off=window.workflowLinkRouting.PORT_COLORS[input?'input':'output']}
  return layout
 }
 function pathArrow(ctx,points,color){if(points.length<2)return;const end=points[points.length-1],before=points[points.length-2],angle=Math.atan2(end[1]-before[1],end[0]-before[0]);ctx.save();ctx.translate(end[0],end[1]);ctx.rotate(angle);ctx.fillStyle=color;ctx.beginPath();ctx.moveTo(0,0);ctx.lineTo(-8,-4);ctx.lineTo(-8,4);ctx.closePath();ctx.fill();ctx.restore()}
 function pathBadge(ctx,points,text){if(!text||!points.length)return;const p=window.workflowLinkRouting.pointAt(points,.5);ctx.save();ctx.font='11px '+cardTheme.font;const width=ctx.measureText(text).width+12;ctx.fillStyle=cardTheme.background;ctx.fillRect(p[0]-width/2,p[1]-10,width,18);ctx.fillStyle=cardTheme.text;ctx.textAlign='center';ctx.fillText(text,p[0],p[1]+3);ctx.restore()}
 function register(){
  if(typeof LiteGraph==='undefined')return
  cardTheme=readCardTheme()
  LiteGraph.registered_node_types={}
  const defs=(data.nodes&&data.nodes.length)?data.nodes:FALLBACK_NODES
  for(const def of defs){
   function N(){
    this.addProperty('text','')
    if(def.type==='condition')this.properties.branch={version:1,cases:[{id:'case_1',name:'条件成立',field:'value',operator:'eq',value:true}],default:{id:'otherwise',name:'其他情况'}}
    if(!['input','start'].includes(def.type))this.addInput('输入1','text')
    if(!['output','end'].includes(def.type))this.addOutput('文本','text')
    if(def.type==='condition'){this.outputs=[];for(const entry of [...this.properties.branch.cases,this.properties.branch.default])this.addOutput(entry.name,'text')}
    this.size=this.computeSize();this.resizable=false
    applyNodeTheme(this)
   }
   N.title=def.name
   N.collapsable=false
   N.prototype.computeSize=function(out){const size=out||[0,0],custom=this.properties&&this.properties.cardSize;size[0]=custom?custom[0]:cardTheme.width;size[1]=Math.max(custom?custom[1]:cardTheme.height-LiteGraph.NODE_TITLE_HEIGHT,Math.max(connectedPorts(this,true),connectedPorts(this,false))*LiteGraph.NODE_SLOT_HEIGHT+22,this.type==='workflow/condition'?(this.outputs||[]).length*24+40:0);return size}
   N.prototype.getConnectionPos=function(input,index,out){out=out||new Float32Array(2);const list=this[input?'inputs':'outputs']||[],port=list[index];if(!port||!portVisible(this,input,index)){out[0]=out[1]=-1e6;return out}const placed=adaptivePorts(this).get((input?'i':'o')+index);if(placed){out[0]=placed.point[0];out[1]=placed.point[1]}else{port.dir=input?LiteGraph.LEFT:LiteGraph.RIGHT;out[0]=this.pos[0]+(input?10:this.size[0]-9);out[1]=this.pos[1]+(port.pos?port.pos[1]:14)}return out}

   // LiteGraph's generic type fallback checks `links` even for inputs (`link`).
   // Our card-body drops must select a genuinely free slot, never replace input 0.
   N.prototype.connectByType=function(slot,target,type){const index=(target.inputs||[]).findIndex(p=>!portConnected(p,true)&&LiteGraph.isValidConnection(type,p.type));return index<0?null:this.connect(slot,target,index)}
   N.prototype.connectByTypeOutput=function(slot,source,type){const index=(source.outputs||[]).findIndex(p=>!portConnected(p,false)&&LiteGraph.isValidConnection(p.type,type));return index<0?null:source.connect(index,this,slot)}
   // 驳回线与连接线共用 LiteGraph 的端口拖拽；区别只在于落下时给连线标注线型。
   N.prototype.onConnectionsChange=function(kind,slot,connected,link){
    dirty=true;queuePortSync(this)
    if(connected&&link&&!restoringFlow&&canvasMode==='reject')link.properties={...(link.properties||{}),kind:'reject'}
    refreshLinkPanel()
   }
   LiteGraph.registerNodeType('workflow/'+def.type,N)
   LiteGraph.registered_node_types['workflow/'+def.type].title=def.name
  }
 }
 function ancestorsOf(target){
 const found=new Set(),queue=[target]
 while(queue.length){
  const current=queue.shift()
  for(const input of current.inputs||[]){
   const link=input.link===null||input.link===undefined?null:graph.links[input.link]
   const from=link?graph.getNodeById(link.origin_id):null
   if(from&&from!==target&&!found.has(from)){found.add(from);queue.push(from)}
  }
 }
 return [...found]
}
function upstreamHumans(workflow,nodeId){
  const nodes=new Map(((workflow&&workflow.nodes)||[]).map(entry=>[entry.id,entry])),incoming=new Map()
  for(const edge of (workflow&&workflow.edges)||[]){if(!incoming.has(edge.to))incoming.set(edge.to,[]);incoming.get(edge.to).push(edge.from)}
  const seen=new Set([nodeId]),queue=[[nodeId,0]],found=[]
  while(queue.length){const [id,distance]=queue.shift();for(const from of incoming.get(id)||[]){if(seen.has(from))continue;seen.add(from);const entry=nodes.get(from);if(!entry)continue;if(entry.type==='human')found.push({id:entry.id,title:entry.title||'人工节点',distance:distance+1});queue.push([from,distance+1])}}
  return found.sort((a,b)=>a.distance-b.distance)
}
// 驳回退回目标按连线识别：默认取最近的上游人工节点，也可在设计里显式指定。
function detectRejectTarget(workflow,nodeId){const candidates=upstreamHumans(workflow,nodeId),edge=window.workflowLinkRouting.rejectionEdges(workflow).find(e=>e.from===nodeId);return {candidates,detected:edge?candidates.find(n=>n.id===edge.to)||null:null}}
function nextNodeId(type){
  const prefix=String(type||'node').replace(/[^a-zA-Z0-9_-]/g,'_')
  const used=new Set((graph&&Array.isArray(graph._nodes)?graph._nodes:[]).map(n=>(n.properties&&n.properties.workflowId)||('node_'+n.id)))
  let index=1
  while(used.has(prefix+'_'+index))index++
  return prefix+'_'+index
 }
 function renderBranchOptions(n){
  let host=$('workflowBranchOptions');if(!host){host=node('section');host.id='workflowBranchOptions';$('workflowRestOptions').after(host)}host.textContent='';host.hidden=!n||!['workflow/condition','workflow/merge'].includes(n.type);if(host.hidden)return
  if(n.type==='workflow/merge'){host.append(node('p','排他汇合：等待分支选路完成，只接收其中一条有效路径。请将各分支连接到不同输入端口；不用于并行会签。','muted'));return}
  const props=n.properties,config=props.branch,upstream=ancestorsOf(n);props.bindings=props.bindings||{}
  host.append(node('h3','条件分支'),node('p','从上往下匹配，首条成立即选中；否则走默认分支。字段缺失或类型不符会停止，不会自动猜测。','muted'))
  function changed(){dirty=true;props.schemaErrors=props.schemaErrors||{};if(host.querySelector('[aria-invalid="true"]'))props.schemaErrors.branch=true;else delete props.schemaErrors.branch;for(const [index,entry]of [...config.cases,config.default].entries())if(n.outputs[index])n.outputs[index].name=entry.name;n.size=n.computeSize();graph.setDirtyCanvas(true,true)}
  function rebuild(){for(let index=(n.outputs||[]).length-1;index>=0;index--)n.removeOutput(index);for(const entry of [...config.cases,config.default])n.addOutput(entry.name,'text');changed();renderBranchOptions(n);const focus=host.querySelector('input');if(focus)focus.focus();notice('分支数量已改变，请重新连接各分支出口。')}
  function field(parent,title,control){const label=node('label',title);label.append(control);parent.append(label);return control}
  for(const [index,rule]of config.cases.entries()){
   const box=node('fieldset');box.append(node('legend','分支 '+(index+1)));host.append(box)
   const name=field(box,'分支名称',node('input'));name.maxLength=40;name.value=rule.name;name.oninput=()=>{rule.name=name.value;changed()}
   const source=field(box,'取值节点',node('select')),empty=node('option','请选择上游节点');empty.value='';source.append(empty);for(const item of upstream){const option=node('option',item.title);option.value=item.properties.workflowId;source.append(option)}source.value=(props.bindings[rule.field]||{}).nodeId||''
   const path=field(box,'结果字段（如 amount）',node('input'));path.value=(props.bindings[rule.field]||{}).path||'';path.placeholder='amount'
   const binding=()=>{if(source.value)props.bindings[rule.field]={nodeId:source.value,path:path.value.trim()};else delete props.bindings[rule.field];changed()};source.onchange=binding;path.oninput=binding
   const op=field(box,'比较方式',node('select'));for(const [value,title]of [['eq','等于'],['ne','不等于'],['gt','大于'],['gte','大于等于'],['lt','小于'],['lte','小于等于'],['in','属于集合'],['not_in','不属于集合'],['contains','包含'],['empty','为空'],['not_empty','不为空']]){const option=node('option',title);option.value=value;op.append(option)}op.value=rule.operator
   const kind=field(box,'比较值类型',node('select'));for(const [value,title]of [['string','文本'],['number','数字'],['boolean','布尔'],['json','集合 / null']]){const option=node('option',title);option.value=value;kind.append(option)}kind.value=Array.isArray(rule.value)||rule.value===null?'json':typeof rule.value
   const value=field(box,'比较值',node('input'));value.value=typeof rule.value==='string'?rule.value:JSON.stringify(rule.value)
   const error=node('p','比较值格式无效，请按所选类型填写。','workflow-error');error.id='workflowBranchError_'+index;error.hidden=true;error.setAttribute('role','status');box.append(error);value.setAttribute('aria-describedby',error.id)
   const update=()=>{rule.operator=op.value;const unary=['empty','not_empty'].includes(op.value);value.disabled=kind.disabled=unary;try{if(unary)delete rule.value;else if(kind.value==='string')rule.value=value.value;else if(kind.value==='number'){if(!value.value.trim()||!Number.isFinite(Number(value.value)))throw Error();rule.value=Number(value.value)}else{rule.value=JSON.parse(value.value);if(kind.value==='boolean'&&typeof rule.value!=='boolean')throw Error()}value.removeAttribute('aria-invalid');error.hidden=true;changed()}catch(_){value.setAttribute('aria-invalid','true');error.hidden=false;props.schemaErrors=props.schemaErrors||{};props.schemaErrors.branch=true;dirty=true}};op.onchange=update;kind.onchange=update;value.oninput=update;value.disabled=kind.disabled=['empty','not_empty'].includes(op.value)
   if(config.cases.length>1){const remove=node('button','删除此分支');remove.type='button';remove.onclick=()=>{config.cases.splice(index,1);if(!config.cases.some(item=>item.field===rule.field))delete props.bindings[rule.field];rebuild()};box.append(remove)}
  }
  const fallback=field(host,'默认分支名称',node('input'));fallback.maxLength=40;fallback.value=config.default.name;fallback.oninput=()=>{config.default.name=fallback.value;changed()}
  if(config.cases.length<8){const add=node('button','＋ 添加条件');add.type='button';add.onclick=()=>{let index=1;while(config.cases.some(item=>item.id==='case_'+index))index++;config.cases.push({id:'case_'+index,name:'条件 '+index,field:'value_'+index,operator:'eq',value:true});rebuild()};host.append(add)}
 }
 function renderNodeContract(n){
  const parent=$('workflowNodeTextField').parentElement
  let host=$('workflowNodeContract')
  if(!host){host=node('section',undefined,'workflow-node-contract');host.id='workflowNodeContract';parent.prepend(host)}
  host.replaceChildren()
  host.hidden=!n
  if(!n)return
  const props=n.properties,type=n.type.split('/')[1]
  const types={start:'流程入口',end:'交付产物',human:'人工办理',ai:'AI 处理',evaluate:'AI 评估',agent:'Agent 自主执行',tool:'固定工具调用',rest:'HTTP 请求',condition:'条件分支',merge:'分支汇合'}
  host.append(node('h3',types[type]||type))
  const rows=node('dl')
  const add=(label,value)=>{if(value)rows.append(node('dt',label),node('dd',value))}
  const fields=schema=>Object.keys(schema?.properties||{}).map(key=>key+((schema.required||[]).includes(key)?'（必填）':'')).join('、')
  add('节点目标',props.description||props.text||nodeSummary(n))
  add('输入',fields(props.inputSchema)||Object.entries(props.bindings||{}).map(([key,value])=>key+' ← '+value.nodeId+(value.path?'.'+value.path:'')).join('、')||(n.inputs||[]).map(port=>port.name).join('、'))
  add('输出',fields(props.outputSchema)||(n.outputs||[]).map(port=>port.name).join('、'))
  if(type==='human'){
   const options=processingForEditor(props)
   const labels={instructions:'处理说明',reference:'上游资料',form:'填写表单',attachments:'上传附件',conclusion:'填写结论'}
   add('办理内容',options.blocks.map(block=>block.title||labels[block.type]).filter(Boolean).join('、'))
   if(props.interaction?.returnTo){
    const target=graph?._nodes.find(item=>item.properties.workflowId===props.interaction.returnTo)
    add('驳回去向',target?.title||(props.interaction.returnTo==='previous-human'?'上一人工节点':props.interaction.returnTo))
   }
  }
  if(type==='agent'||type==='tool'){
   const config=type==='agent'?props.agent:props.tool
   const tools=type==='agent'?config?.tools||[]:[config?.name].filter(Boolean)
   const catalog=new Map((data.capabilities?.tools||[]).map(tool=>[tool.name,tool]))
   add('权限',({readonly:'只读',workspace:'工作区修改',full:'完全访问'})[config?.permission]||'未配置')
   add('工具',tools.length?tools.map(name=>{
    if(!catalog.has(name))return name+' · 当前会话不可用'
    return name+(config.permission==='readonly'&&catalog.get(name).permission!=='read'?' · 权限不匹配':'')
   }).join('\n'):type==='tool'?'未配置工具':'无工具，按节点指令处理')
   if(type==='tool'&&config?.arguments)add('调用参数',JSON.stringify(config.arguments,null,2))
  }
  if(['rest','rest_wait'].includes(type)&&props.rest)add('HTTP 接口',(props.rest.method||'GET')+' '+(props.rest.connectorId?props.rest.connectorId+' '+props.rest.path:props.rest.url||''))
  if(props.skills?.length){
   const skills=new Map((data.capabilities?.skills||[]).map(skill=>[skill.id,skill.name]))
   add('技能',props.skills.map(id=>skills.get(id)||id+' · 当前未启用').join('、'))
  }
  if(props.deliverable)add('交付产物',[props.deliverable.name,props.deliverable.format].filter(Boolean).join(' · '))
  host.append(rows)
 }
 function parameter(n){
  selectedNode=n
  clearLinkSelection()
  const panel=page.querySelector('.workflow-parameters');if(panel){panel.classList.toggle('is-empty',!n);panel.classList.toggle('is-flow',!n)}$('workflowFlowProperties').hidden=!!n
  const human=!!n&&n.type==='workflow/human'
  $('workflowNodeTitle').value=n?n.title:''
  $('workflowNodeText').value=n?(n.properties.text||(human?n.properties.description:'')||''):''
  $('workflowNodeTextField').hidden=!!n&&['workflow/condition','workflow/merge'].includes(n.type)
  $('workflowNodeText').rows=human?4:12
  $('workflowNodeTextField').classList.toggle('is-human',human)
  $('workflowNodeTextLabel').textContent=human?'处理描述':'执行指令'
  $('workflowNodeTitle').disabled=!n
  $('workflowNodeText').disabled=!n
  renderNodeContract(n)
  $('workflowRemoveNode').disabled=!n
  renderExecutionSummary(n)
  renderBranchOptions(n)
  $('workflowNodeDescription').value=n?(n.properties.description||''):''
  $('workflowNodeDescription').disabled=!n
  // 人工操作通过设计会话配置，不再生成不可见的手工配置表单。
  $('workflowHumanExtras').classList.add('hidden')
  // 交互类型只在「节点执行设计」里改；这里仅按已有处理方式给出一句状态描述。
  const preset=n?interactionPreset(n.properties):'handle'
  $('workflowNodeAdvanced').hidden=true
  $('workflowNodeDescriptionField').classList.toggle('hidden',human&&(!n.properties.description||n.properties.description===n.properties.text))
  $('workflowNodeDescriptionLabel').textContent='步骤说明'
  $('workflowRestOptions').classList.toggle('hidden',!n||n.type!=='workflow/rest'||!!n.properties.rest?.connectorId)
  $('workflowRestUrl').value=n&&n.properties.rest?n.properties.rest.url:''
  for(const radio of document.querySelectorAll('[name=workflowRestMethod]'))radio.checked=!!n&&radio.value===(n.properties.rest&&n.properties.rest.method||'GET')
  // 属性面板不直接露出补充内容，但要把内容渲染好，「节点执行设计 → 更多设置」会把它搬过去。
  if(human){$('workflowStructuredOptions').textContent='';renderHumanExtras(n)}else renderStructured(n)
  $('workflowNodeMode').textContent=n?(human?{handle:'人工办理 · 完成后继续',review:'人工审阅 · 已阅后继续',approve:'人工审批 · 通过或驳回'}[preset]:n.type==='workflow/start'?'提供流程初始输入':n.type==='workflow/end'?'汇总并交付结果':'自动执行 · 完成后继续'):'选择节点查看配置'
  const hint=$('workflowParamHint')
  if(hint){
   const type=n&&typeof n.type==='string'?n.type.split('/')[1]:''
   hint.textContent=PARAM_HINTS[type]||'文本整理或 AI 节点可用 {{input}}、{{input1}}、{{input2}} 引用上游内容。拖动端口连线，选中节点后修改参数。'
  }
 }
 function processingForEditor(props){return props.processing||{version:1,blocks:[{type:'instructions'},...(props.inputSchema?[{type:'form'}]:[]),...(props.interaction?[]:[{type:'attachments'},{type:'conclusion',required:true}])]}}
 function renderHumanExtras(n){
  const host=$('workflowSimpleExtras');host.textContent='';if(!n||n.type!=='workflow/human'||!n.properties.interaction)return
  const props=n.properties,config=processingForEditor(props),has=type=>config.blocks.some(b=>b.type===type)
  const change=fn=>{if(!props.processing)props.processing=JSON.parse(JSON.stringify(config));fn(props.processing);dirty=true}
  const rerender=()=>{renderHumanExtras(n);renderStructured(n);$('workflowHumanExtras').open=true}
  const optional=(title,checked,fn)=>{const label=node('label',undefined,'workflow-radio'),input=node('input');input.type='checkbox';input.checked=checked;input.addEventListener('change',()=>fn(input.checked));label.append(input,document.createTextNode(title));host.append(label);return input}
  optional('允许添加附件',has('attachments'),checked=>{change(c=>{c.blocks=c.blocks.filter(b=>b.type!=='attachments');if(checked)c.blocks.push({type:'attachments',title:'附件'})});if(!checked)props.humanModes=humanModes(props).filter(m=>m!=='upload');rerender()})
  if(has('attachments'))optional('必须上传附件',humanModes(props).includes('upload'),checked=>{props.humanModes=humanModes(props).filter(m=>m!=='upload');if(checked)props.humanModes.push('upload');dirty=true})
  optional('填写补充意见（可选）',has('conclusion'),checked=>{change(c=>{c.blocks=c.blocks.filter(b=>b.type!=='conclusion');if(checked)c.blocks.push({type:'conclusion',title:'补充意见',required:false})});rerender()})
  const group=node('fieldset',undefined,'workflow-simple-fields');group.append(node('legend','填写项'))
  for(const [key,field]of Object.entries(props.inputSchema&&props.inputSchema.properties||{})){
   const row=node('div',undefined,'workflow-simple-field'),label=node('label','名称'),title=node('input');title.value=field.title||key;title.maxLength=120;title.addEventListener('input',()=>{field.title=title.value;dirty=true});label.append(title);row.append(label)
   const requiredLabel=node('label',undefined,'workflow-radio'),required=node('input');required.type='checkbox';required.checked=(props.inputSchema.required||[]).includes(key);required.addEventListener('change',()=>{props.inputSchema.required=(props.inputSchema.required||[]).filter(v=>v!==key);if(required.checked)props.inputSchema.required.push(key);dirty=true});requiredLabel.append(required,document.createTextNode('必填'));row.append(requiredLabel)
   row.append(button('移除',()=>{delete props.inputSchema.properties[key];props.inputSchema.required=(props.inputSchema.required||[]).filter(v=>v!==key);if(props.bindings)delete props.bindings[key];if(!Object.keys(props.inputSchema.properties).length){props.inputSchema=null;change(c=>{c.blocks=c.blocks.filter(b=>b.type!=='form')})}dirty=true;rerender()},'移除填写项 '+(field.title||key)));group.append(row)
  }
  const add=button('添加填写项',()=>{props.inputSchema=props.inputSchema||{type:'object',properties:{},required:[],additionalProperties:false};props.inputSchema.properties=props.inputSchema.properties||{};let index=1;while(props.inputSchema.properties['field_'+index])index++;props.inputSchema.properties['field_'+index]={type:'string',title:'填写项 '+index,maxLength:16000};change(c=>{if(!c.blocks.some(b=>b.type==='form'))c.blocks.push({type:'form',title:'处理表单'})});rerender()});add.disabled=Object.keys(props.inputSchema&&props.inputSchema.properties||{}).length>=24;group.append(add,node('p','新增项默认为文本；复杂字段可在「节点执行设计」中调整。','muted'));host.append(group)
 }
 async function startRun(flow,options={}){
  if(!flow)return null
  const latest=(await api('list')).workflows.find(item=>item.id===flow.id)
  if(!latest)throw Error('流程不存在')
  flow=latest
  const schema=flow.nodes.find(n=>n.type==='start')?.inputSchema
  let inputs=options.inputs
  if(inputs===undefined&&schema){inputs=await window.workflowForms.request(schema,{},'启动 '+flow.name);if(inputs===null)return null}
  const agents=flow.nodes.filter(n=>['agent','tool'].includes(n.type))
  if(agents.length&&!await window.appDialogs.confirm('确认执行“'+flow.name+'”？\n\n'+agents.map(n=>n.title+'：'+(n.type==='tool'?n.tool.name:((n.agent&&n.agent.tools)||[]).join('、')||'无工具')+(n.type==='tool'?'；固定调用一次':'；最多'+(n.agent&&n.agent.maxSteps||6)+'轮、'+(n.agent&&n.agent.maxRequests||6)+'次模型请求、'+(n.agent&&n.agent.maxToolCalls||8)+'次工具调用')+'；超时'+Math.round((n.agent&&n.agent.timeoutMs||120000)/1000)+'秒；'+((n.type==='tool'?n.tool.permission:n.agent&&n.agent.permission)==='workspace'?'允许工作目录内修改':'只读')).join('\n')+'\n\n人工步骤会等待确认，Agent 内部不会请求人工授权。'))return null
  return api('run',{id:flow.id,revision:flow.revision,confirmed:true,...(inputs===undefined?{}:{inputs})})
 }
 // 布局只重写坐标：分层排序、重心法降交叉交给纯函数模块，这里负责映射回 node.pos。
 // 环形依赖不再拒绝布局，改为把环上的节点接在最后一层之后。
 let layoutMode='fit'
 // 同一端口多路出线之间的错开距离（像素）。
 const FANOUT_LANE=12
// 驳回线用琥珀色虚线，与实线普通流转线区分；该色在深浅主题下都可读。
const REJECT_COLOR='#d97706'
 // 自适应排列的缩放下限：再小卡片文字就不可读，此时宁可让流程略溢出、由用户拖动查看。
 const READABLE_MIN_SCALE=.5
 function arrangeGraph(mode,silent){
  if(!graph||!graph._nodes.length||!window.workflowAutoLayout)return
  const chosen=window.workflowAutoLayout.DIRECTIONS.includes(mode)?mode:layoutMode
  const viewport={width:canvas?canvas.canvas.width:0,height:canvas?canvas.canvas.height:0}
  const nodes=graph._nodes.map(n=>({id:n.id,width:n.size[0],height:n.size[1]+LiteGraph.NODE_TITLE_HEIGHT}))
  const edges=Object.values(graph.links).filter(Boolean).map(link=>({from:link.origin_id,to:link.target_id}))
  const result=window.workflowAutoLayout.plan({nodes,edges,direction:chosen,viewport})
  if(!result.positions.size)return
  layoutMode=result.direction
  const PAD=56,offsetY=PAD+LiteGraph.NODE_TITLE_HEIGHT
  for(const n of graph._nodes){const point=result.positions.get(n.id);if(point)n.pos=[point[0]+PAD,point[1]+offsetY]}
  dirty=true;graph.setDirtyCanvas(true,true)
  if(chosen==='fit')fitGraph(READABLE_MIN_SCALE);else readableGraph()
  if(!silent)notice('')
 }
 function renderStructured(n){
  const host=$('workflowStructuredOptions');host.textContent='';if(!n)return
  const props=n.properties,type=n.type.split('/')[1]
  const jsonConfig=(key,title)=>{const details=node('details'),label=node('label',title),text=node('textarea'),error=node('p',undefined,'workflow-error');details.append(node('summary',title));text.rows=5;text.maxLength=32000;text.value=props[key]===undefined?'':JSON.stringify(props[key],null,2);text.setAttribute('aria-label',title);error.setAttribute('role','alert');text.addEventListener('input',()=>{try{const value=text.value.trim()?JSON.parse(text.value):undefined;if(value===undefined)delete props[key];else props[key]=value;props.schemaErrors=props.schemaErrors||{};delete props.schemaErrors[key];error.textContent='';text.removeAttribute('aria-invalid');dirty=true}catch(_){props.schemaErrors=props.schemaErrors||{};props.schemaErrors[key]=true;text.setAttribute('aria-invalid','true');error.textContent='JSON 格式无效'}});label.append(text);details.append(label,error);host.append(details)}
  if(type==='start'){const label=node('label',undefined,'workflow-radio'),check=node('input');check.type='checkbox';check.checked=!!props.startContext;check.addEventListener('change',()=>{props.startContext=check.checked;dirty=true});label.append(check,document.createTextNode('输出实例标识与启动参数'));host.append(label)}
  if(type==='python')jsonConfig('python','离线脚本配置')
  if(['ai','evaluate'].includes(type))jsonConfig('ai','模型输出与调用限额')
  if(type==='rest_wait'||type==='rest'&&props.rest?.connectorId)jsonConfig('rest','受控 REST 连接器配置')
  if(type==='rest_wait')jsonConfig('wait','外部任务查询策略')
  if(['end','output'].includes(type)){const label=node('label','业务结果'),select=node('select');for(const [value,title]of [['','按执行结果'],['succeeded','成功'],['partial','部分完成'],['uncertain','结果待核对'],['failed','失败']]){const option=node('option',title);option.value=value;select.append(option)}select.value=props.outcome||'';select.setAttribute('aria-label','业务结果');select.addEventListener('change',()=>{if(select.value)props.outcome=select.value;else delete props.outcome;dirty=true});label.append(select);host.append(label)}
  if(['end','output'].includes(type)){
   const group=node('fieldset');group.append(node('legend','最终交付产物'))
   const spec=props.deliverable||(props.deliverable={format:'text',name:'',files:[]}),label=node('label','交付格式'),select=node('select');select.setAttribute('aria-label','交付格式')
   for(const [value,title]of [['text','文本报告（TXT）'],['markdown','Markdown 报告'],['json','结构化结果（JSON）'],['files','实际文件（PPT、模型、场景等）']]){const option=node('option',title);option.value=value;option.selected=spec.format===value;select.append(option)}
   select.addEventListener('change',()=>{spec.format=select.value;dirty=true;renderStructured(n)});label.append(select);group.append(label)
   if(spec.format!=='files'){const nameLabel=node('label','产物名称'),input=node('input');input.value=spec.name;input.maxLength=120;input.placeholder='默认使用节点标题';input.addEventListener('input',()=>{spec.name=input.value;dirty=true});nameLabel.append(input);group.append(nameLabel);const fieldLabel=node('label','提取结构化结果字段（可选）'),field=node('input');field.value=spec.field||'';field.placeholder='例如 report，留空交付全部结果';field.addEventListener('input',()=>{spec.field=field.value;dirty=true});fieldLabel.append(field);group.append(fieldLabel)}
   else{
    group.append(node('p','文件由 Agent、工具或扩展节点实际生成，也可使用人工节点上传的附件名称，结束时归档。所有配置文件均为必需交付，缺失时不会标记成功。每文件最多64MB，单实例总计256MB。','muted'))
    for(const [index,file]of spec.files.entries()){
     const row=node('div',undefined,'workflow-delivery-file'),source=node('select');source.setAttribute('aria-label','产物 '+(index+1)+' 来源节点')
     const empty=node('option','选择来源节点');empty.value='';source.append(empty)
     for(const other of graph._nodes.filter(item=>item!==n&&(['workflow/agent','workflow/tool','workflow/human'].includes(item.type)||!(data.nodes||[]).some(t=>t.type===item.type.split('/')[1]&&['start','end','input','output','ai','evaluate','rest','template'].includes(t.type))))){const option=node('option',other.title+' · '+other.properties.workflowId);option.value=other.properties.workflowId;source.append(option)}source.value=file.nodeId;source.addEventListener('change',()=>{file.nodeId=source.value;dirty=true})
     const input=node('input');input.setAttribute('aria-label','产物 '+(index+1)+' 相对文件路径');input.placeholder='例如 output/report.pptx';input.value=file.path;input.maxLength=240;input.addEventListener('input',()=>{file.path=input.value;dirty=true})
     row.append(source,input,button('移除',()=>{spec.files.splice(index,1);dirty=true;renderStructured(n)},'移除产物 '+(index+1)));group.append(row)
    }
    const add=button('添加交付文件',()=>{spec.files.push({nodeId:'',path:''});dirty=true;renderStructured(n)});add.disabled=spec.files.length>=20;group.append(add)
   }
   host.append(group)
  }
  if(type==='human'&&!props.interaction){
   const details=node('details',undefined,'workflow-processing-editor');details.append(node('summary','节点处理内容（可组合）'))
   const defaults={version:1,blocks:[{type:'instructions'},...(props.inputSchema?[{type:'form'}]:[]),{type:'attachments'},{type:'conclusion',required:true}]},config=props.processing||defaults,names={instructions:'文字说明',reference:'上游 / 中间资料',form:'处理表单',attachments:'文件上传',conclusion:'文字结论'}
   const change=fn=>{if(!props.processing)props.processing=JSON.parse(JSON.stringify(config));fn(props.processing);dirty=true}
   const redraw=index=>{renderStructured(n);const section=host.querySelector('.workflow-processing-editor');if(!section)return;for(let parent=section;parent&&parent!==document.body;parent=parent.parentElement)if(parent.tagName==='DETAILS'&&!parent.open)parent.open=true;section.open=true;const rows=section.querySelectorAll(':scope > fieldset'),row=rows[Math.min(index,rows.length-1)];if(row)row.querySelector('input').focus();else{const select=section.querySelector('select');if(window.agentSelect)window.agentSelect.enhance(select);(section.querySelector('.select-trigger')||select).focus()}}
   details.append(node('p','按顺序组合本步骤需要展示的内容；表单字段由下方输入 Schema 定义。','muted'))
   config.blocks.forEach((block,index)=>{const row=node('fieldset');row.append(node('legend',names[block.type]||block.type));const title=node('label','标题'),input=node('input');input.value=block.title||'';input.maxLength=80;input.placeholder=names[block.type];input.addEventListener('input',()=>change(c=>c.blocks[index].title=input.value));title.append(input);row.append(title)
    if(block.type==='instructions'){const textLabel=node('label','说明文字（留空使用节点处理要求）'),text=node('textarea');text.value=block.text||'';text.maxLength=16000;text.rows=3;text.addEventListener('input',()=>change(c=>c.blocks[index].text=text.value));textLabel.append(text);row.append(textLabel)}
    if(block.type==='reference'){const sourceLabel=node('label','引用内容'),source=node('select');for(const [v,t]of [['input','上游输入'],['partial','中间结果']]){const option=node('option',t);option.value=v;source.append(option)}source.value=block.source||'input';source.addEventListener('change',()=>change(c=>c.blocks[index].source=source.value));sourceLabel.append(source);row.append(sourceLabel)}
    if(block.type==='conclusion'){const label=node('label',undefined,'workflow-radio'),required=node('input');required.type='checkbox';required.checked=block.required!==false;required.addEventListener('change',()=>change(c=>c.blocks[index].required=required.checked));label.append(required,document.createTextNode('必须填写结论'));row.append(label)}
    const actions=node('div',undefined,'workflow-processing-editor-actions');for(const [offset,name]of [[-1,'上移'],[1,'下移']]){const move=button(name,()=>{change(c=>{[c.blocks[index],c.blocks[index+offset]]=[c.blocks[index+offset],c.blocks[index]]});redraw(index+offset)},name+'内容块 '+(index+1));move.disabled=index+offset<0||index+offset>=config.blocks.length;actions.append(move)}actions.append(button('移除',()=>{change(c=>c.blocks.splice(index,1));redraw(index)},'移除内容块 '+(index+1)));row.append(actions);details.append(row)
   })
   const select=node('select');select.setAttribute('aria-label','新增处理内容类型');for(const [value,title]of Object.entries(names)){const option=node('option',title);option.value=value;option.disabled=!['instructions','reference'].includes(value)&&config.blocks.some(b=>b.type===value)||value==='form'&&!props.inputSchema;select.append(option)}const add=button('添加内容',()=>{if(config.blocks.length>=12)return;change(c=>c.blocks.push({type:select.value,...(select.value==='conclusion'?{required:true}:{})}));redraw(props.processing.blocks.length-1)});add.disabled=config.blocks.length>=12;details.append(select,add);host.append(details)
  }
  for(const [key,title]of [['inputSchema',type==='human'?'人工表单 Schema':'结构化输入 Schema'],['outputSchema','结构化输出 Schema'],['bindings','输入字段映射']]){
   const details=node('details');details.append(node('summary',title));const label=node('label',key==='bindings'?'示例：{"字段":{"nodeId":"上游ID","path":"report"}}':'支持 object、string、number、boolean、integer、array；字段使用英文标识'),text=node('textarea'),error=node('p',undefined,'workflow-error');text.rows=5;text.maxLength=16000;text.value=props[key]?JSON.stringify(props[key],null,2):'';text.setAttribute('aria-label',title);error.setAttribute('role','alert');text.addEventListener('input',()=>{try{props[key]=text.value.trim()?JSON.parse(text.value):key==='bindings'?{}:null;props.schemaErrors=props.schemaErrors||{};delete props.schemaErrors[key];error.textContent='';text.removeAttribute('aria-invalid');dirty=true}catch(e){props.schemaErrors=props.schemaErrors||{};props.schemaErrors[key]=true;error.textContent='JSON 格式无效';text.setAttribute('aria-invalid','true')}});label.append(text);details.append(label,error);if(key==='inputSchema'&&type==='human'&&props[key]){const preview=node('div',undefined,'workflow-form-preview');preview.append(node('p','运行时表单预览（填写内容不会提交）','muted'));try{window.workflowForms.render(preview,props[key],{})}catch(_){preview.append(node('p','Schema 无效，请修正后重新选择节点。','workflow-error'))}details.append(preview)}host.append(details)
  }
  if(['ai','agent','evaluate'].includes(type)){
   const group=node('fieldset');group.append(node('legend','绑定技能（最多4项）'));for(const skill of (data.capabilities&&data.capabilities.skills||[])){const label=node('label',undefined,'workflow-radio'),check=node('input');check.type='checkbox';check.checked=(props.skills||[]).includes(skill.id);check.addEventListener('change',()=>{const set=new Set(props.skills||[]);if(check.checked&&set.size>=4){check.checked=false;notice('每个节点最多绑定4个技能');return}check.checked?set.add(skill.id):set.delete(skill.id);props.skills=[...set];dirty=true});label.append(check,document.createTextNode(skill.name));group.append(label)}group.classList.add('workflow-capability-options');host.append(group)
  }
  if(type==='tool'){const details=node('fieldset');details.append(node('legend','固定工具调用'));props.tool=props.tool||{name:'',arguments:{},permission:'readonly'};const label=node('label','工具'),select=node('select');const empty=node('option','请选择工具');empty.value='';select.append(empty);for(const item of(data.capabilities&&data.capabilities.tools||[])){const option=node('option',item.name+' · '+item.permission);option.value=item.name;select.append(option)}select.value=props.tool.name;select.addEventListener('change',()=>{props.tool.name=select.value;dirty=true});label.append(select);details.append(label);const argsLabel=node('label','参数 JSON（文本可引用 {{input}}）'),args=node('textarea');args.rows=4;args.value=JSON.stringify(props.tool.arguments||{},null,2);args.addEventListener('input',()=>{try{props.tool.arguments=JSON.parse(args.value);props.schemaErrors=props.schemaErrors||{};delete props.schemaErrors.tool;dirty=true}catch(_){props.schemaErrors=props.schemaErrors||{};props.schemaErrors.tool=true}});argsLabel.append(args);details.append(argsLabel);const pLabel=node('label','权限'),permission=node('select');for(const [v,t]of [['readonly','只读'],['workspace','工作区修改'],['full','完全访问']]){const option=node('option',t);option.value=v;permission.append(option)}permission.value=props.tool.permission;permission.addEventListener('change',()=>{props.tool.permission=permission.value;dirty=true});pLabel.append(permission);details.append(pLabel);host.append(details)}
  if(type!=='agent')return
  props.agent=props.agent||{tools:[],permission:'readonly',maxSteps:6,maxRequests:6,maxToolCalls:8,timeoutMs:120000,tokenBudget:150000,outputBytes:131072}
  const config=props.agent,limits=node('fieldset');limits.append(node('legend','Headless Agent 执行限制'))
  const permission=node('label','权限'),select=node('select');for(const [value,title]of [['readonly','只读'],['workspace','工作区修改'],['full','完全访问']]){const option=node('option',title);option.value=value;select.append(option)}select.value=config.permission||'readonly';select.addEventListener('change',()=>{config.permission=select.value;dirty=true;renderStructured(n)});permission.append(select);limits.append(permission)
  for(const [key,title,min,max,fallback]of [['maxSteps','最大轮数',1,20,6],['maxRequests','最大模型请求数',1,20,6],['maxToolCalls','最大工具调用数',1,32,8],['timeoutMs','超时（毫秒）',1000,600000,120000],['tokenBudget','上下文与输出保守预算',4096,500000,150000],['outputBytes','最大输出字节数',4096,262144,131072]]){const label=node('label',title),input=node('input');input.type='number';input.min=min;input.max=max;input.value=config[key]||fallback;input.addEventListener('input',()=>{config[key]=Number(input.value);dirty=true});label.append(input);limits.append(label)}host.append(limits)
  const tools=node('fieldset');tools.className='workflow-capability-options';tools.append(node('legend','固定工具白名单（不支持命令和浏览器）'))
  for(const tool of(data.capabilities&&data.capabilities.tools||[])){const label=node('label',undefined,'workflow-radio'),check=node('input');check.type='checkbox';check.checked=(config.tools||[]).includes(tool.name);check.disabled=(config.permission||'readonly')==='readonly'&&tool.permission!=='read'&&!check.checked;check.addEventListener('change',()=>{const set=new Set(config.tools||[]);check.checked?set.add(tool.name):set.delete(tool.name);config.tools=[...set];dirty=true});label.title=tool.description;label.append(check,document.createTextNode(tool.name+' · '+tool.permission));tools.append(label)}host.append(tools)
 }
 // Logical slot indexes remain stable for {{inputN}}. Only linked ports and the
 // current gesture's temporary ports are visible/hittable; trailing blanks are removed.
function portConnected(port,input){return input?port.link!==null&&port.link!==undefined:!!(port.links&&port.links.length)}
function connectedPorts(n,input){return(n[input?'inputs':'outputs']||[]).filter(port=>portConnected(port,input)).length}
function activePort(n,input,index){return!!canvas&&canvas.connecting_node===n&&canvas.connecting_slot===index&&!!(input?canvas.connecting_input:canvas.connecting_output)}
function portVisible(n,input,index){const port=(n[input?'inputs':'outputs']||[])[index];return!!port&&((!input&&n.type==='workflow/condition')||portConnected(port,input)||port._workflowTemporary||activePort(n,input,index))}
let portSyncPending=false
function queuePortSync(){if(portSyncPending||!graph)return;portSyncPending=true;requestAnimationFrame(()=>{portSyncPending=false;if(!graph)return;for(const item of graph._nodes){for(const input of [true,false])for(const port of item[input?'inputs':'outputs']||[])if(port._workflowTemporary&&portConnected(port,input)){delete port._workflowTemporary;delete port.pos}syncNodePorts(item)}graph.setDirtyCanvas(true,true)})}
function syncNodePorts(n){
 if(!n||!graph||graph._nodes.indexOf(n)<0)return
 const last=input=>{const list=n[input?'inputs':'outputs']||[];let count=0;for(let i=0;i<list.length;i++)if(portVisible(n,input,i))count=i+1;return count},wantIn=last(true),wantOut=last(false)
 let changed=false
 while((n.inputs||[]).length>wantIn&&(n.inputs[n.inputs.length-1].link===null||n.inputs[n.inputs.length-1].link===undefined)){n.removeInput(n.inputs.length-1);changed=true}
 while((n.outputs||[]).length>wantOut&&!((n.outputs[n.outputs.length-1].links||[]).length)){n.removeOutput(n.outputs.length-1);changed=true}
 if(n.size){const size=n.computeSize();if(size[0]!==n.size[0]||size[1]!==n.size[1]){n.size=size;changed=true}}
}
function syncAllPorts(){if(!graph)return;for(const item of graph._nodes)syncNodePorts(item)}
function clearPortHints(cancel=false){
 if(!graph)return
 if(cancel&&canvas){canvas.connecting_node=null;canvas.connecting_input=null;canvas.connecting_output=null;canvas.connecting_pos=null;canvas.connecting_slot=-1}
 let changed=false
 for(const n of graph._nodes)for(const input of [true,false])for(const [index,port]of(n[input?'inputs':'outputs']||[]).entries())if(port._workflowTemporary&&!activePort(n,input,index)){delete port._workflowTemporary;delete port.pos;changed=true}
 if(changed){syncAllPorts();if(canvas)canvas.setDirty(true,true)}
}
function freePort(n,input){
 const list=n[input?'inputs':'outputs']||(n[input?'inputs':'outputs']=[]),index=list.findIndex((port,i)=>!portConnected(port,input)&&!activePort(n,input,i));if(index>=0)return index;if(!input&&n.type==='workflow/condition'||list.length>=8)return-1
 const name=input?'输入'+(list.length+1):list.length?'输出'+(list.length+1):'文本';if(input)n.addInput(name,'text');else n.addOutput(name,'text');return list.length-1
}
function updatePortHints(event){
 if(!canvas||!graph||mode!=='editor'||!['select','connect','reject'].includes(canvasMode)||canvas.node_dragged||canvas.dragging_canvas||cardResizeGesture||splitGesture){clearPortHints();return}
 const point=splitPoint(event),n=event.target===canvas.canvas?graph.getNodeOnPos(point[0],point[1],canvas.visible_nodes):null,connecting=canvas.connecting_node
 if(!n||n===connecting){clearPortHints();return}
 if(!connecting&&n.is_selected&&point[1]>n.pos[1]+n.size[1]-12/canvas.ds.scale&&Math.min(Math.abs(point[0]-n.pos[0]),Math.abs(point[0]-n.pos[0]-n.size[0]))<12/canvas.ds.scale){clearPortHints();return}
 const input=connecting?!!canvas.connecting_output:point[0]<n.pos[0]+n.size[0]/2,type=n.type.split('/')[1],edge=input?n.pos[0]+10:n.pos[0]+n.size[0]-9
 if(input&&['start','input'].includes(type)||!input&&['end','output'].includes(type)||!connecting&&(Math.abs(point[0]-edge)>20/canvas.ds.scale||point[1]<n.pos[1]+6)){clearPortHints();return}
 const list=n[input?'inputs':'outputs']||[]
 if(!input&&type==='condition'){clearPortHints();return}
 if(list.some((port,index)=>portConnected(port,input)&&Math.hypot(...Array.from(n.getConnectionPos(input,index)).map((v,i)=>v-point[i]))<12/canvas.ds.scale)){clearPortHints();return}
 // Reuse the same hint while moving along an edge, without adding/removing slots per pixel.
 for(const other of graph._nodes)for(const side of [true,false])for(const [index,port]of(other[side?'inputs':'outputs']||[]).entries())if(port._workflowTemporary&&!activePort(other,side,index)&&(other!==n||side!==input)){delete port._workflowTemporary;delete port.pos}
 syncAllPorts();const index=freePort(n,input);if(index<0)return
 const port=n[input?'inputs':'outputs'][index];port._workflowTemporary=true;port.pos=[input?10:n.size[0]-9,Math.max(14,Math.min(n.size[1]-8,point[1]-n.pos[1]))];canvas.setDirty(true,true)
}
function edit(flow){
  register()
  clearLinkSelection(false)
  editing=JSON.parse(JSON.stringify(flow))
  dirty=false
  $('workflowName').value=flow.name;loadFlowProperties(flow)
  view('editor')
  finishCardResize(true)
  if(canvas)canvas.dispose()
  graph=new LGraph()
  graph.onNodeRemoved=()=>{dirty=true;parameter(null)}
  canvas=window.workflowCanvasLifecycle.create($('workflowCanvas'),graph)
  window.workflowEditorSurface.attach(canvas)
  canvas.background_image=null
  canvas.render_canvas_border=false
  canvas.show_info=false
  const drawNode=canvas.drawNode
  canvas.render_shadows=false
  canvas.connections_width=1.5;canvas.render_connections_border=false;canvas.render_connections_shadows=false
  const renderLink=canvas.renderLink,directions={[LiteGraph.RIGHT]:'right',[LiteGraph.LEFT]:'left',[LiteGraph.UP]:'up',[LiteGraph.DOWN]:'down'}
  let geometry='',router=null,routingSignature='';const routes=new Map()
  // While geometry is changing, keep endpoints attached without rebuilding
  // the obstacle grid or searching every route on each pointer move.
  function drawMovingConnections(ctx,returnEdges){
   const colors=window.workflowLinkRouting.PORT_COLORS
   ctx.save()
   ctx.lineWidth=1.6
   ctx.lineJoin='round'
   for(const link of Object.values(graph.links)){
    if(!link)continue
    const from=graph.getNodeById(link.origin_id),to=graph.getNodeById(link.target_id)
    if(!from?.outputs?.[link.origin_slot]||!to?.inputs?.[link.target_slot])continue
    const a=from.getConnectionPos(false,link.origin_slot),b=to.getConnectionPos(true,link.target_slot)
    const reject=link.properties?.kind==='reject',cached=routes.get(link.id)
    if(cached?.points&&!from.is_selected&&!to.is_selected&&!splitGesture&&from!==cardResizeGesture?.node&&to!==cardResizeGesture?.node){
     ctx.strokeStyle=reject?REJECT_COLOR:colors.input
     ctx.setLineDash(reject?[6,4]:[])
     ctx.beginPath()
     window.workflowLinkRouting.trace(ctx,cached.commands)
     ctx.stroke()
    }else{
     drawMovingLink(ctx,a,b,reject,colors.input)
    }
   }
   for(const edge of returnEdges||[]){
    const from=graph.getNodeById(edge.source),to=graph.getNodeById(edge.target)
    if(!from||!to)continue
    const title=LiteGraph.NODE_TITLE_HEIGHT
    drawMovingLink(ctx,[from.pos[0],from.pos[1]-title+(from.size[1]+title)*.35],[to.pos[0],to.pos[1]-title+(to.size[1]+title)*.7],true,colors.input)
   }
   ctx.restore()
  }
  function drawMovingLink(ctx,a,b,reject,color){
   const center=(a[0]+b[0])/2
   ctx.strokeStyle=reject?REJECT_COLOR:color
   ctx.setLineDash(reject?[6,4]:[])
   ctx.beginPath()
   ctx.moveTo(a[0],a[1])
   ctx.lineTo(center,a[1])
   ctx.lineTo(center,b[1])
   ctx.lineTo(b[0],b[1])
   ctx.stroke()
  }
  canvas.drawConnections=function(ctx){
   if(this.node_dragged||splitGesture||cardResizeGesture){
    drawMovingConnections(ctx,this._workflowReturnEdges)
    return
   }
   const rectangles=graph._nodes.map(n=>({id:n.id,left:n.pos[0],top:n.pos[1]-LiteGraph.NODE_TITLE_HEIGHT,right:n.pos[0]+n.size[0],bottom:n.pos[1]+n.size[1]})).sort((a,b)=>a.id-b.id),signature=rectangles.map(r=>[r.id,r.left,r.top,r.right,r.bottom].join(',')).join(';')
   if(!router||signature!==geometry){geometry=signature;router=window.workflowLinkRouting.create(rectangles)}
   const edges=[],fanout=new Map()
   for(const link of Object.values(graph.links).filter(Boolean)){
    const from=graph.getNodeById(link.origin_id),to=graph.getNodeById(link.target_id);if(!from||!to||!from.outputs[link.origin_slot]||!to.inputs[link.target_slot])continue
    const a=from.getConnectionPos(false,link.origin_slot),b=to.getConnectionPos(true,link.target_slot),startDir=from.outputs[link.origin_slot].dir||LiteGraph.RIGHT,endDir=to.inputs[link.target_slot].dir||LiteGraph.LEFT
    const edge={id:link.id,link,start:Array.from(a),end:Array.from(b),source:from.id,target:to.id,startDir,endDir,startDirection:directions[startDir],endDirection:directions[endDir]}
    edges.push(edge)
    const key=from.id+':'+link.origin_slot,group=fanout.get(key)
    if(group)group.push(edge);else fanout.set(key,[edge])
   }
   // 同一输出端口的多条出线必须在端口外错开，否则会重叠成一条线再分叉。
   for(const group of fanout.values())if(group.length>1)group.forEach((edge,index)=>{edge.startLane=(index-(group.length-1)/2)*FANOUT_LANE})
   const nextSignature=geometry+'|'+edges.map(e=>[e.id,e.source,e.target,...e.start,...e.end,e.startDir,e.endDir,e.startLane||0].join(',')).join(';')
   if(nextSignature!==routingSignature){routingSignature=nextSignature;routes.clear();const planned=router.routeAll(edges);for(const edge of edges){const points=planned.get(edge.id);routes.set(edge.id,{points,commands:window.workflowLinkRouting.commands(points,rectangles)})}}
   let blocked=0
   for(const edge of edges){
    const {link,start:a,end:b,startDir,endDir}=edge,cached=routes.get(edge.id)
    link._workflowRoute=cached.points||[];link._workflowRouteBlocked=!cached.points
    link._workflowRouteCommands=cached.commands
    if(!cached.points){blocked++;if(link._pos){link._pos[0]=-1e9;link._pos[1]=-1e9}continue}
    this.renderLink(ctx,a,b,link,false,0,null,startDir,endDir)
   }
   // 驳回线本身已作为虚线连接画出来，派生层只负责旧版 rejectTo 与节点级退回目标。
   const nodeIds=new Map(graph._nodes.map(n=>[n.id,n.properties.workflowId||String(n.id)])),definition={nodes:graph._nodes.map(n=>({id:nodeIds.get(n.id),type:n.type.split('/')[1],title:n.title,interaction:n.properties.interaction,humanModes:n.properties.humanModes,humanKind:n.properties.humanKind})),edges:Object.values(graph.links).filter(Boolean).filter(l=>!(l.properties&&l.properties.kind==='reject')).map(l=>({from:nodeIds.get(l.origin_id),to:nodeIds.get(l.target_id),...(l.properties&&l.properties.rejectTo?{rejectTo:l.properties.rejectTo}:{})}))},returns=window.workflowLinkRouting.rejectionEdges(definition),returnEdges=[]
   for(const [index,edge]of returns.entries()){const from=graph._nodes.find(n=>n.properties.workflowId===edge.from),to=graph._nodes.find(n=>n.properties.workflowId===edge.to);if(!from||!to)continue;const source=rectangles.find(r=>r.id===from.id),target=rectangles.find(r=>r.id===to.id);returnEdges.push({id:'return:'+edge.from,source:from.id,target:to.id,start:[source.left,source.top+(source.bottom-source.top)*.35],end:[target.left,target.top+(target.bottom-target.top)*.7],startDirection:'left',endDirection:'left',label:edge.label})}
   const returnSignature=geometry+'|'+JSON.stringify(returnEdges)
   if(this._workflowReturnSignature!==returnSignature){this._workflowReturnSignature=returnSignature;this._workflowReturnRoutes=router.routeAll(returnEdges)}
   this._workflowReturnEdges=returnEdges
   for(const edge of returnEdges){const points=this._workflowReturnRoutes.get(edge.id);if(!points)continue;ctx.save();const gradient=ctx.createLinearGradient(...edge.start,...edge.end);gradient.addColorStop(0,window.workflowLinkRouting.PORT_COLORS.output);gradient.addColorStop(1,window.workflowLinkRouting.PORT_COLORS.input);ctx.strokeStyle=gradient;ctx.lineWidth=1.6;ctx.setLineDash([6,4]);ctx.beginPath();window.workflowLinkRouting.trace(ctx,window.workflowLinkRouting.commands(points,rectangles));ctx.stroke();ctx.setLineDash([]);pathArrow(ctx,points,window.workflowLinkRouting.PORT_COLORS.input);pathBadge(ctx,points,edge.label);for(const [p,color]of [[edge.start,window.workflowLinkRouting.PORT_COLORS.output],[edge.end,window.workflowLinkRouting.PORT_COLORS.input]]){ctx.fillStyle=color;ctx.beginPath();ctx.arc(...p,3.5,0,Math.PI*2);ctx.fill()}ctx.restore()}
   const host=$('workflowCanvasHost');if(host.dataset.blockedLinks!==String(blocked))host.dataset.blockedLinks=String(blocked)
   const warning=$('workflowRoutingWarning');if(warning){warning.hidden=!blocked;const text=blocked?'有 '+blocked+' 条连线的端口被卡片挡住，请移开重叠卡片。':'';if(warning.textContent!==text)warning.textContent=text}
  }
  canvas.renderLink=function(ctx,a,b,link,skip,flow,color,startDir,endDir,count){
   if(!link)return renderLink.call(this,ctx,a,b,link,true,flow,window.workflowLinkRouting.PORT_COLORS.output,startDir,endDir,count)
   const points=link._workflowRoute;if(!points||!points.length)return
   this.visible_links.push(link);const middle=window.workflowLinkRouting.pointAt(points,.5);if(link._pos){link._pos[0]=middle[0];link._pos[1]=middle[1]}
   ctx.save();ctx.lineWidth=1.5;ctx.lineJoin='round';ctx.lineCap='round';ctx.globalAlpha=this.editor_alpha;const selected=this.highlighted_links[link.id]||marqueeHasLink(a,b,startDir,endDir,points),reject=link.properties&&link.properties.kind==='reject',gradient=ctx.createLinearGradient(a[0],a[1],b[0],b[1]);gradient.addColorStop(0,window.workflowLinkRouting.PORT_COLORS.output);gradient.addColorStop(.22,window.workflowLinkRouting.PORT_COLORS.output);gradient.addColorStop(.78,window.workflowLinkRouting.PORT_COLORS.input);gradient.addColorStop(1,window.workflowLinkRouting.PORT_COLORS.input);ctx.strokeStyle=reject?REJECT_COLOR:gradient;ctx.lineWidth=selected?2.5:1.6;if(reject)ctx.setLineDash([6,4]);ctx.beginPath();window.workflowLinkRouting.trace(ctx,link._workflowRouteCommands);ctx.stroke();ctx.setLineDash([]);pathArrow(ctx,points,reject?REJECT_COLOR:window.workflowLinkRouting.PORT_COLORS.input);const source=graph.getNodeById(link.origin_id);if(reject)pathBadge(ctx,points,'驳回');else if(source&&source.type==='workflow/condition'){const route=source.outputs[link.origin_slot];pathBadge(ctx,points,route&&route.name)}ctx.restore()
  }
  canvas.drawNodeShape=function(n,ctx,size,color,background,selected,hovered){drawNodeCard(n,ctx,size,selected,hovered)}
  canvas.drawNode=function(n,ctx){adaptivePorts(n);ctx.save();ctx.beginPath();ctx.rect(-8,-LiteGraph.NODE_TITLE_HEIGHT-8,n.size[0]+16,n.size[1]+LiteGraph.NODE_TITLE_HEIGHT+16);ctx.clip();ctx.font=this.inner_text_font;const names=[];for(const ports of [n.inputs||[],n.outputs||[]])for(const port of ports){if(port._workflowTemporary){names.push([port,port.name]);port.name=''}port.label=''}try{const result=drawNode.call(this,n,ctx);for(const input of [true,false])for(const [index,port]of(n[input?'inputs':'outputs']||[]).entries())if(port._workflowTemporary){const p=n.getConnectionPos(input,index),x=p[0]-n.pos[0],y=p[1]-n.pos[1];ctx.fillStyle=window.workflowLinkRouting.PORT_COLORS[input?'input':'output'];ctx.beginPath();ctx.arc(x,y,6,0,Math.PI*2);ctx.fill();ctx.strokeStyle=cardTheme.background;ctx.lineWidth=1.5;ctx.beginPath();ctx.moveTo(x-3,y);ctx.lineTo(x+3,y);ctx.moveTo(x,y-3);ctx.lineTo(x,y+3);ctx.stroke()}return result}finally{for(const[port,name]of names)port.name=name;ctx.restore()}}
  canvas.allow_searchbox=false
  canvas.processContextMenu=(n,e)=>{if(e&&typeof e.preventDefault==='function')e.preventDefault();if(!e)return false;if(n){canvas.selectNode(n);parameter(n);showNodeMenu(n,e.clientX,e.clientY);return false}const link=canvasLinkAt(e);if(link){showLinkMenu(link,e.clientX,e.clientY);return false}showCanvasMenu(e.clientX,e.clientY);return false}
  canvas.onShowNodePanel=n=>{if(n.is_selected&&Object.keys(canvas.selected_nodes).length>1)return false;canvas.selectNode(n);parameter(n);if(!$('workflowNodeText').disabled)$('workflowNodeText').focus();return false}
  canvas.prompt=()=>false
  canvas.onNodeMoved=()=>{dirty=true;canvas.setDirty(true,true)}
  const selectionChanged=()=>{const nodes=Object.values(canvas.selected_nodes);parameter(nodes.length===1?nodes[0]:null);if(nodes.length>1)$('workflowNodeMode').textContent='已选择 '+nodes.length+' 个节点 · 拖动可整体移动，点击空白取消选择'}
  canvas.onNodeSelected=selectionChanged
  canvas.onNodeDeselected=()=>parameter(null)
  canvas.onSelectionChange=selectionChanged
  canvas.onDrawForeground=drawEditorGuides
  canvas.onMouse=function(event){if(canvasMode==='select'&&event.which===1&&event.shiftKey){const hit=graph.getNodeOnPos(event.canvasX,event.canvasY,canvas.visible_nodes);if(hit){this.selectNode(hit,true);this.node_dragged=null;this.setDirty(true,true);event.preventDefault();event.stopPropagation();return true}}if(canvasMode!=='box'||event.which!==1)return false;if(!event.shiftKey)this.deselectAllNodes();this.dragging_rectangle=new Float32Array([event.canvasX,event.canvasY,1,1]);this.dragging_canvas=false;this.last_mouse[0]=event.clientX;this.last_mouse[1]=event.clientY;event.preventDefault();event.stopPropagation();this.setDirty(true,true);return true}
  // 点击连线即选中它，右侧面板据此切换线型。拖拽端口时 LiteGraph 自己接管。
  const canvasMouse=canvas.onMouse
  canvas.onMouse=function(event){
   if(mode==='editor'&&event.which===1){
    const hit=canvasLinkAt(event)
    if(hit&&!canvasPointerOnNode(event)&&!canvasPointerOnPort(event)){this.deselectAllNodes();parameter(null);linkParameter(hit);event.preventDefault();event.stopPropagation();return true}
   }
   return canvasMouse.call(this,event)
  }
  syncCanvasTheme()
  const map=new Map()
  for(const entry of flow.nodes){
   const n=LiteGraph.createNode('workflow/'+entry.type)
   if(!n)throw Error('无法加载节点类型：'+entry.type)
   n.title=entry.title
   n.properties.text=entry.text||''
   n.properties.description=entry.description||''
   n.properties.humanKind=entry.humanKind||'review'
   n.properties.humanModes=humanModes(entry).slice()
   n.properties.rest=entry.rest||{url:'',method:'GET'}
   for(const key of NODE_CONFIG_FIELDS)if(entry[key]!==undefined)n.properties[key]=JSON.parse(JSON.stringify(entry[key]))
   if(Array.isArray(entry.inputs)){n.inputs=[];for(const port of entry.inputs)n.addInput(port.name,'text')}
   if(Array.isArray(entry.outputs)){n.outputs=[];for(const port of entry.outputs)n.addOutput(port.name,'text')}
   if(Array.isArray(entry.size))n.properties.cardSize=entry.size.slice(0,2).map(v=>Number(v)||0).map((v,i)=>Math.max(i?LiteGraph.NODE_TITLE_HEIGHT+36:200,Math.min(i?360:520,v||(i?66:280))))
   n.size=n.computeSize()
   n.properties.workflowId=entry.id
   n.pos=Array.isArray(entry.pos)?entry.pos.slice(0,2):[40,100]
   applyNodeTheme(n)
   graph.add(n)
   map.set(entry.id,n)
  }
  restoringFlow=true
  for(const edge of flow.edges){
   const fromNode=map.get(edge.from),toNode=map.get(edge.to)
   if(fromNode&&toNode){const link=fromNode.connect(edge.outputSlot||0,toNode,edge.slot||0);if(link&&edge.rejectTo)link.properties={...(link.properties||{}),rejectTo:edge.rejectTo}}
  }
  // 驳回线也是真实连线，用空闲端口还原；端口只是编辑期交互，不承载数据流转。
  for(const pair of flow.rejections||[]){
   const fromNode=map.get(pair.from),toNode=map.get(pair.to)
   if(!fromNode||!toNode)continue
   let out=(fromNode.outputs||[]).findIndex(p=>!portConnected(p,false)),inp=(toNode.inputs||[]).findIndex(p=>!portConnected(p,true))
   if(out<0)out=freePort(fromNode,false);if(inp<0)inp=freePort(toNode,true)
   if(out<0||inp<0)continue
   const link=fromNode.connect(out,toNode,inp);if(link)link.properties={...(link.properties||{}),kind:'reject'}
  }
  restoringFlow=false
  syncAllPorts()
  // 新图（所有节点坐标相同）等画布尺寸确定后再排布，否则窗口自适应的判断会失真。
  const needsLayout=flow.nodes.length>1&&new Set(flow.nodes.map(n=>JSON.stringify(n.pos||[0,0]))).size===1
  dirty=false
  const toolbar=$('workflowNodeTypes');toolbar.textContent=''
  const defs=(data.nodes&&data.nodes.length)?data.nodes:FALLBACK_NODES
  const iconNames={start:'wf-start',human:'wf-human',ai:'model',agent:'workflow',tool:'plugin',rest:'wf-rest',evaluate:'wf-evaluate',condition:'wf-condition',merge:'wf-merge',end:'stop'}
  const groups=[['边界节点',defs.filter(d=>!d.legacy&&d.type==='start')],['处理节点',defs.filter(d=>!d.legacy&&!['start','end'].includes(d.type))],['结束节点',defs.filter(d=>!d.legacy&&d.type==='end')]]
  for(const [title,items] of groups){
   if(!items.length)continue
   if(toolbar.children.length){const separator=node('span','｜','workflow-toolbar-divider');separator.setAttribute('aria-hidden','true');toolbar.append(separator)}
   const group=node('div',undefined,'workflow-node-group');group.dataset.ribbonGroup=title;group.setAttribute('role','group');group.setAttribute('aria-label',title)
   for(const type of items){
    const add=button('',()=>addEditorNode(type),'添加'+type.name)
    add.className='workflow-ribbon-button';add.draggable=true;add.dataset.nodeType=type.type;add.append(glyph(iconNames[type.type]||'workflow'),node('span',type.name,'workflow-ribbon-label'))
    add.addEventListener('dragstart',event=>{event.dataTransfer.setData('application/x-workflow-node',type.type);event.dataTransfer.setData('text/plain',type.type);event.dataTransfer.effectAllowed='copy';add.classList.add('is-dragging')})
    add.addEventListener('dragend',()=>add.classList.remove('is-dragging'));group.append(add)
   }
   toolbar.append(group)
  }
  if(window.applyIcons)window.applyIcons(toolbar)
  setupCanvasTools();setupRibbonActions()
  // Legacy editor:'steps' definitions use the same canvas without rewriting edges.
  parameter(null)
  canvas.startRendering()
  resize()
  const openedCanvas=canvas
  requestAnimationFrame(()=>{if(canvas!==openedCanvas||mode!=='editor')return;resize();if(needsLayout)arrangeGraph('fit',true);else readableGraph()})
 }
 function addEditorNode(type,position){
  const n=LiteGraph.createNode('workflow/'+type.type);n.title=type.name;n.properties.workflowId=nextNodeId(type.type)
  if(type.type==='human'){n.properties.interaction={version:1,type:'review',returnTo:'previous-human'};n.properties.processing={version:1,blocks:[{type:'instructions',title:'处理描述'},{type:'conclusion',title:'备注',required:false}]}}
  n.pos=position?[position[0]-n.size[0]/2,position[1]-(n.size[1]-LiteGraph.NODE_TITLE_HEIGHT)/2]:[canvas.canvas.width/(2*canvas.ds.scale)-canvas.ds.offset[0]-n.size[0]/2+(graph._nodes.length%3)*24,canvas.canvas.height/(2*canvas.ds.scale)-canvas.ds.offset[1]-n.size[1]/2+(graph._nodes.length%3)*24]
  applyNodeTheme(n);graph.add(n)
  canvas.selectNode(n);parameter(n);dirty=true;queuePortSync();graph.setDirtyCanvas(true,true);return n
 }
 function ribbonButton(control,iconName,text){if(!control)return;control.classList.add('workflow-ribbon-button');control.textContent='';control.append(glyph(iconName),node('span',text,'workflow-ribbon-label'));control.setAttribute('aria-label',text)}
 // 排列方式是一个下拉：主按钮只负责展开，避免"点了就变、只能重来"。
 function layoutMenu(){
  if(!window.workflowAutoLayout)return
  if(canvasMenu&&canvasMenu.id==='workflowLayoutMenu'){closeCanvasMenu(true);return}
  closeCanvasMenu(false)
  const control=$('workflowArrange')
  if(!control)return
  const bounds=control.getBoundingClientRect(),menu=node('div',undefined,'workflow-canvas-menu workflow-layout-menu')
  menu.id='workflowLayoutMenu';menu.setAttribute('role','menu');menu.setAttribute('aria-label','节点排列方式')
  for(const key of window.workflowAutoLayout.DIRECTIONS){
   const item=button('',()=>{closeCanvasMenu(true);arrangeGraph(key)},window.workflowAutoLayout.NOTES[key])
   item.className='workflow-layout-item';item.dataset.layout=key
   item.setAttribute('role','menuitemradio');item.setAttribute('aria-checked',String(layoutMode===key))
   if(layoutMode===key)item.classList.add('is-active')
   item.append(node('span',window.workflowAutoLayout.LABELS[key],'workflow-layout-name'),node('span',window.workflowAutoLayout.NOTES[key],'workflow-layout-desc'))
   menu.append(item)
  }
  const fit=button('',()=>{closeCanvasMenu(true);fitGraph()},'不改排布，只缩放到能看全整张图')
  fit.className='workflow-layout-item';fit.dataset.layout='contain';fit.setAttribute('role','menuitem')
  fit.append(node('span','缩放看全','workflow-layout-name'),node('span','不改排布，只把整张图缩进窗口','workflow-layout-desc'))
  menu.append(node('div',undefined,'workflow-layout-divider'),fit)
  menu.style.left=Math.max(8,Math.min(bounds.left,innerWidth-268))+'px'
  menu.style.top=Math.max(8,Math.min(bounds.bottom+6,innerHeight-280))+'px'
  canvasMenu=menu;canvasMenuReturn=control;control.setAttribute('aria-expanded','true');document.body.append(menu)
  const first=menu.querySelector('.workflow-layout-item')
  if(first)first.focus()
  menu.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();closeCanvasMenu(true)}else if(event.key==='Tab')closeCanvasMenu(true)})
 }
 function setupRibbonActions(){
  let arrange=$('workflowArrange');if(!arrange){arrange=button('',layoutMenu,'选择节点排列方式');arrange.id='workflowArrange';arrange.setAttribute('aria-haspopup','menu');arrange.setAttribute('aria-controls','workflowLayoutMenu');arrange.setAttribute('aria-expanded','false');$('workflowSimulate').before(arrange)}
  for(const [id,title,items]of [['workflowRibbonViews','视图',[arrange]],['workflowRibbonValidation','验证',[$('workflowSimulate')]]]){let group=$(id);const controls=items.filter(Boolean);if(!group&&controls.length){group=node('div',undefined,'workflow-ribbon-action-group');group.id=id;group.dataset.ribbonGroup=title;group.setAttribute('role','group');group.setAttribute('aria-label',title);controls[0].before(group);group.append(...controls)}}
  $('workflowEditorActions').dataset.ribbonGroup='流程'
  for(const [id,iconName,text]of [['workflowArrange','wf-layout','整理布局'],['workflowSimulate','wf-test','自测验证'],['workflowBack','wf-back','返回'],['workflowSave','wf-save','保存流程']])ribbonButton($(id),iconName,text)
 }
 const canvasHost=$('workflowCanvasHost')
 canvasHost.addEventListener('dragover',event=>{if(mode!=='editor'||!event.dataTransfer||!Array.from(event.dataTransfer.types).includes('application/x-workflow-node'))return;event.preventDefault();event.stopPropagation();event.dataTransfer.dropEffect='copy';canvasHost.classList.add('is-node-drop-target')},true)
 canvasHost.addEventListener('dragleave',event=>{if(!canvasHost.contains(event.relatedTarget))canvasHost.classList.remove('is-node-drop-target')})
 canvasHost.addEventListener('drop',event=>{canvasHost.classList.remove('is-node-drop-target');if(mode!=='editor'||!canvas||!event.dataTransfer)return;const kind=event.dataTransfer.getData('application/x-workflow-node'),type=(data.nodes||FALLBACK_NODES).find(item=>item.type===kind&&!item.legacy);if(!type)return;event.preventDefault();event.stopImmediatePropagation();const rect=canvas.canvas.getBoundingClientRect();addEditorNode(type,[(event.clientX-rect.left)/canvas.ds.scale-canvas.ds.offset[0],(event.clientY-rect.top)/canvas.ds.scale-canvas.ds.offset[1]]);canvas.canvas.focus()},true)
 function updateZoom(){if(canvas&&$('workflowZoom'))$('workflowZoom').textContent=Math.round(canvas.ds.scale*100)+'%'}
 let splitGesture=null,splitGuide=null
 function canvasModeSet(mode){
  clearPortHints(true)
  finishSplit(true);finishCardResize(true);canvasMode=mode;splitGuide=null
  if(canvas){canvas.allow_dragnodes=mode==='select';canvas.allow_interaction=!['box','split','resize'].includes(mode);canvas.dragging_canvas=false;canvas.connecting_node=null;canvas.setDirty(true,true)}
  $('workflowCanvas').style.cursor=['split','box','connect','reject'].includes(mode)?'crosshair':'default'
  for(const b of document.querySelectorAll('[data-canvas-mode]'))b.setAttribute('aria-pressed',String(b.dataset.canvasMode===mode))
  const hint=$('workflowCanvasHint')
  hint.textContent=mode==='reject'?'驳回线：从任意节点的输出圆点拖到目标节点的输入圆点 · Esc 返回选择':mode==='resize'?'拖动卡片边缘或边角调整大小 · 选中后方向键微调，Shift 加速 · Esc 返回选择':mode==='split'?'十字分割：拖动时按主方向自动判断左右或上下，另一条线随即消失 · Esc 取消本次移动':mode==='box'?'拖动框选多个节点 · 松开后拖动任一卡片整体移动':mode==='connect'?'连接线：从输出圆点拖到输入圆点 · Esc 返回选择':'拖动节点移动 · 拖动空白平移 · 滚轮缩放 · Shift 点选多个'
 }
 function splitPoint(event){const rect=$('workflowCanvas').getBoundingClientRect();return[(event.clientX-rect.left)/canvas.ds.scale-canvas.ds.offset[0],(event.clientY-rect.top)/canvas.ds.scale-canvas.ds.offset[1]]}
 function marqueeBounds(){const rect=canvas&&canvas.dragging_rectangle;if(!rect)return null;return[Math.min(rect[0],rect[0]+rect[2]),Math.min(rect[1],rect[1]+rect[3]),Math.abs(rect[2]),Math.abs(rect[3])]}
 function marqueeHasNode(n){const rect=marqueeBounds();if(!rect)return false;const bound=n.getBounding();return rect[0]<=bound[0]+bound[2]&&rect[0]+rect[2]>=bound[0]&&rect[1]<=bound[1]+bound[3]&&rect[1]+rect[3]>=bound[1]}
 function marqueeHasLink(a,b,startDir,endDir,points){
  const rect=marqueeBounds();if(!rect)return false
  if(points)return points.slice(1).some((p,i)=>window.workflowLinkRouting.hits(points[i],p,{left:rect[0],top:rect[1],right:rect[0]+rect[2],bottom:rect[1]+rect[3]}))
  const inside=p=>p[0]>=rect[0]&&p[0]<=rect[0]+rect[2]&&p[1]>=rect[1]&&p[1]<=rect[1]+rect[3]
  for(let i=0;i<=24;i++)if(inside(canvas.computeConnectionPoint(a,b,i/24,startDir,endDir)))return true
  return false
 }
 function drawEditorGuides(ctx){
  if(!canvas)return
  refreshLinkPanel()
  const scale=canvas.ds.scale,rect=marqueeBounds()
  if(rect){ctx.save();ctx.fillStyle=cardTheme.selected;ctx.globalAlpha=.1;ctx.fillRect(...rect);ctx.globalAlpha=1;ctx.strokeStyle=cardTheme.selected;ctx.lineWidth=2/scale;ctx.setLineDash([]);ctx.strokeRect(...rect);ctx.restore()}
  if(canvasMode!=='split'||!splitGuide)return
  // 两条分割线同时存在；一旦开始拖动并判断出主方向，只保留正在用的那一条。
  const left=-canvas.ds.offset[0],top=-canvas.ds.offset[1],width=canvas.canvas.width/scale,height=canvas.canvas.height/scale,x=splitGuide[0],y=splitGuide[1],axis=splitGesture&&splitGesture.axis
  ctx.save();ctx.strokeStyle=cardTheme.selected;ctx.lineWidth=1.5/scale;ctx.setLineDash([6/scale,5/scale])
  if(!axis||axis==='x'){ctx.beginPath();ctx.moveTo(x,top);ctx.lineTo(x,top+height);ctx.stroke()}
  if(!axis||axis==='y'){ctx.beginPath();ctx.moveTo(left,y);ctx.lineTo(left+width,y);ctx.stroke()}
  ctx.restore()
 }
 function finishSplit(cancel){
  if(!splitGesture)return
  const gesture=splitGesture;splitGesture=null
  if(cancel){for(const item of gesture.nodes){item.node.pos[0]=item.pos[0];item.node.pos[1]=item.pos[1]}}
  else if(gesture.moved){dirty=true;if(graph)graph.change()}
  splitGuide=null;if(canvas)canvas.setDirty(true,true)
 }
 function moveSplit(event){
  if(!canvas)return
  splitGuide=splitPoint(event)
  const gesture=splitGesture
  if(gesture){
   // 先看主方向：横向位移大走左右，纵向位移大走上下，未超过阈值前两条线都留着。
   if(!gesture.axis){const dx=splitGuide[0]-gesture.start[0],dy=splitGuide[1]-gesture.start[1],threshold=4/canvas.ds.scale;if(Math.abs(dx)>=threshold||Math.abs(dy)>=threshold)gesture.axis=Math.abs(dx)>=Math.abs(dy)?'x':'y'}
   if(gesture.axis){const index=gesture.axis==='x'?0:1,delta=splitGuide[index]-gesture.start[index];for(const item of gesture.nodes)item.node.pos[index]=item.pos[index]+(index===0?item.sideX:item.sideY)*delta/2;gesture.moved=Math.abs(delta)>.01}
  }
  canvas.setDirty(true,true)
 }
 let canvasMenu=null,canvasMenuReturn=null
 function closeCanvasMenu(restore){if(!canvasMenu)return;const focus=canvasMenuReturn||$('workflowCanvas');canvasMenu.remove();canvasMenu=null;canvasMenuReturn=null;for(const id of ['workflowCanvasZoomButton','workflowArrange']){const control=$(id);if(control)control.setAttribute('aria-expanded','false')}if(restore&&focus.isConnected)focus.focus()}
 // 菜单统一挂到 body：`.workflow-page > *` 的 width:100% 会把 fixed 菜单撑成整屏宽。
 function openCanvasMenu(x,y,label,entries){
  closeCanvasMenu(false)
  const menu=node('div',undefined,'workflow-canvas-menu')
  canvasMenu=menu;menu.setAttribute('role','menu');menu.setAttribute('aria-label',label)
  menu.style.left=Math.max(8,Math.min(x,innerWidth-180))+'px'
  menu.style.top=Math.max(8,Math.min(y,innerHeight-40-entries.length*34))+'px'
  for(const entry of entries){
   const item=button(entry.label,()=>{closeCanvasMenu(true);entry.run()},entry.title||entry.label)
   item.setAttribute('role','menuitem');if(entry.danger)item.classList.add('is-danger');menu.append(item)
  }
  document.body.append(menu)
  menu.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();closeCanvasMenu(true)}else if(event.key==='Tab')closeCanvasMenu(true)})
  const first=menu.querySelector('button');if(first)first.focus()
 }
 function showCanvasMenu(x,y){
  openCanvasMenu(x,y,'画布视图',[
   {label:'恢复100%',title:'把画布缩放恢复为 100%',run:()=>{canvas.ds.changeScale(1);canvas.setDirty(true,true);updateZoom()}},
   {label:'适应全部',title:'缩放到能看全整张图',run:()=>{fitGraph();canvas.setDirty(true,true);updateZoom()}}
  ])
 }
 function showNodeMenu(target,x,y){openCanvasMenu(x,y,'节点操作',[{label:'删除节点',danger:true,title:'删除该节点及其全部连线',run:()=>removeNode(target)}])}
 function showLinkMenu(link,x,y){
  linkParameter(link)
  const reject=link&&link.properties&&link.properties.kind==='reject'
  openCanvasMenu(x,y,'连线操作',[{label:reject?'设为连接线':'设为驳回线',title:'切换这条连线的线型',run:()=>setLinkKind(link,reject?null:'reject')},{label:'删除连线',danger:true,title:'断开这两张卡片之间的连接',run:()=>removeLink(link)}])
 }
 function setLinkKind(link,kind){
  if(!link)return
  const next={...(link.properties||{})}
  if(kind)next.kind=kind;else delete next.kind
  link.properties=next
  dirty=true;linkParameter(link)
  if(canvas)canvas.setDirty(true,true)
 }
 function removeNode(target){
  if(!target||!graph)return
  const removed=workflowNodeId(target)
  graph.remove(target)
  // 删掉人工环节后，旧版连线上的驳回目标也要一起清掉。
  if(removed)for(const link of Object.values(graph.links||{}))if(link&&link.properties&&link.properties.rejectTo===removed)delete link.properties.rejectTo
  if(selectedNode===target)parameter(null)
  dirty=true;graph.setDirtyCanvas(true,true)
  }
 let selectedLink=null
 // 画布内部 id 会随重开变化，持久化一律用流程节点 id。
 function workflowNodeId(item){return item?(item.properties.workflowId||String(item.id)):''}
 function clearLinkSelection(redraw){
  if(selectedLink&&canvas&&canvas.highlighted_links)delete canvas.highlighted_links[selectedLink.id]
  selectedLink=null
  const panel=$('workflowLinkPanel');if(panel)panel.hidden=true
  const params=page.querySelector('.workflow-parameters');if(params)params.classList.remove('is-link')
  if(redraw!==false&&canvas)canvas.setDirty(true,true)
 }
 // 面板只读当前 graph 上的这条 link：节点改名、移动、线型切换后都立即跟着变。
 function linkSnapshot(link){
  if(!link||!graph||graph.links[link.id]!==link)return null
  const from=graph.getNodeById(link.origin_id),to=graph.getNodeById(link.target_id)
  const name=n=>n?(n.title||String(n.type||'').split('/').pop()||'节点'):'未连接'
  const reject=!!(link.properties&&link.properties.kind==='reject'),legacy=link.properties&&link.properties.rejectTo
  return{
   path:(reject?'驳回线：':'连接线：')+name(from)+' → '+name(to),
   value:reject?'reject':'',
   hint:reject?'这条线是驳回线：起点节点被驳回时退回终点节点。链路是否合理请用「自测验证」检查。':legacy?'此连线带有旧版驳回目标（'+legacy+'），执行时仍会生效；也可切换为驳回线。':'切换为驳回线后，起点节点被驳回时会退回终点节点；链路合理性由「自测验证」判断。'
  }
 }
 function refreshLinkPanel(){
  const panel=$('workflowLinkPanel');if(!panel||panel.hidden)return
  const snap=linkSnapshot(selectedLink)
  if(!snap){clearLinkSelection(false);return}
  const path=$('workflowLinkPath'),hint=$('workflowLinkHint'),select=$('workflowLinkReject')
  if(path&&path.textContent!==snap.path)path.textContent=snap.path
  if(hint&&hint.textContent!==snap.hint)hint.textContent=snap.hint
  if(select){
   let changed=false
   if(select.options.length!==2){select.textContent='';for(const [value,label]of [['','连接线'],['reject','驳回线']]){const option=node('option',label);option.value=value;select.append(option)}changed=true}
   if(select.value!==snap.value){select.value=snap.value;changed=true}
   if(select.disabled)select.disabled=false
   // 原生 select 被统一换成自定义触发器后 label 不会自动跟随 value，需要显式刷新。
   if(changed&&window.agentSelect&&typeof window.agentSelect.refresh==='function')window.agentSelect.refresh(select)
  }
 }
 // 点击哪条线就以哪条线为唯一数据源；重复点同一条线不重建控件，也不打断焦点。
 function linkParameter(link){
  if(!link||!graph||graph.links[link.id]!==link)return
  if(selectedLink!==link){
   clearLinkSelection(false)
   selectedLink=link
   const params=page.querySelector('.workflow-parameters');if(params)params.classList.add('is-link')
   const panel=$('workflowLinkPanel');if(panel)panel.hidden=false
   if(canvas&&canvas.highlighted_links)canvas.highlighted_links[link.id]=1
  }
  refreshLinkPanel()
  if(canvas)canvas.setDirty(true,true)
 }
 function removeLink(target){
  if(!target||!graph)return
  graph.removeLink(target.id)
  dirty=true;graph.setDirtyCanvas(true,true)
 }
 function segmentDistance(points,x,y){
  let best=Infinity
  for(let i=1;i<points.length;i++){
   const a=points[i-1],b=points[i],dx=b[0]-a[0],dy=b[1]-a[1],length=dx*dx+dy*dy
   const t=length?Math.max(0,Math.min(1,((x-a[0])*dx+(y-a[1])*dy)/length)):0
   const distance=Math.hypot(a[0]+dx*t-x,a[1]+dy*t-y)
   if(distance<best)best=distance
  }
  return best
 }
 // 只命中画出来的那条线：几何取 link._workflowRoute，与渲染同源。
 function canvasLinkAt(event){
  if(!graph||typeof canvas.convertEventToCanvasOffset!=='function')return null
  const point=canvas.convertEventToCanvasOffset(event)
  let limit=Math.max(6,8/canvas.ds.scale),best=null
  for(const key of Object.keys(graph.links||{})){
   const link=graph.links[key],points=link&&link._workflowRoute
   if(!points||points.length<2)continue
   const distance=segmentDistance(points,point[0],point[1])
   if(distance<limit){limit=distance;best=link}
  }
  return best
 }
 function canvasPointerPoint(event){
  return canvas&&graph&&typeof canvas.convertEventToCanvasOffset==='function'?canvas.convertEventToCanvasOffset(event):null
 }
 function canvasPointerOnNode(event){
  const point=canvasPointerPoint(event);if(!point)return false
  return !!graph.getNodeOnPos(point[0],point[1],canvas.visible_nodes)
 }
 function canvasPointerOnPort(event){
  const point=canvasPointerPoint(event);if(!point)return false
  const tolerance=10/canvas.ds.scale
  for(const n of graph._nodes)for(const input of [true,false]){
   const list=n[input?'inputs':'outputs']||[]
   for(let i=0;i<list.length;i++){
    if(!portVisible(n,input,i))continue
    const p=n.getConnectionPos(input,i)
    if(p[0]>-1e5&&Math.hypot(p[0]-point[0],p[1]-point[1])<tolerance)return true
   }
  }
  return false
 }
 function fitGraph(minScale){
  if(!canvas)return
  if(!graph._nodes.length){canvas.ds.scale=1;canvas.ds.offset[0]=0;canvas.ds.offset[1]=0}
  else{const bounds=graph._nodes.map(n=>n.getBounding()),x=Math.min(...bounds.map(b=>b[0])),y=Math.min(...bounds.map(b=>b[1])),right=Math.max(...bounds.map(b=>b[0]+b[2])),bottom=Math.max(...bounds.map(b=>b[1]+b[3]));canvas.ds.scale=Math.max(minScale||.1,Math.min(1.5,(canvas.canvas.width-140)/Math.max(1,right-x),(canvas.canvas.height-100)/Math.max(1,bottom-y)));canvas.ds.offset[0]=canvas.canvas.width/(2*canvas.ds.scale)-(x+right)/2;canvas.ds.offset[1]=canvas.canvas.height/(2*canvas.ds.scale)-(y+bottom)/2}
  canvas.setDirty(true,true);updateZoom()
 }
 // Reading and editing start at actual size. A long graph may extend outside
 // the viewport; only the explicit "适应全部" action trades readability for overview.
 function readableGraph(){
  if(!canvas)return
  canvas.ds.scale=1
  const nodes=graph._nodes,width=canvas.canvas.width,height=canvas.canvas.height,left=84,top=64
  if(!nodes.length){canvas.ds.offset[0]=0;canvas.ds.offset[1]=0}
  else{
   const bounds=nodes.map(n=>n.getBounding()),x=Math.min(...bounds.map(b=>b[0])),y=Math.min(...bounds.map(b=>b[1])),right=Math.max(...bounds.map(b=>b[0]+b[2])),bottom=Math.max(...bounds.map(b=>b[1]+b[3]))
   if(right-x<=width-left-24&&bottom-y<=height-top-40){canvas.ds.offset[0]=left+(width-left-24-(right-x))/2-x;canvas.ds.offset[1]=(height-(bottom-y))/2-y}
   else{
    const focus=selectedNode&&nodes.includes(selectedNode)?selectedNode:nodes.find(n=>n.type==='workflow/start'||n.type==='workflow/input')||nodes[0],bounds=focus.getBounding()
    canvas.ds.offset[0]=left-bounds[0];canvas.ds.offset[1]=top-bounds[1]
   }
  }
  canvas.setDirty(true,true);updateZoom()
 }
 function setupCanvasTools(){
  const host=$('workflowCanvasTools');host.textContent=''
  const entries=[['select','wf-select','选择与移动节点',()=>canvasModeSet('select')],['connect','wf-link','连接线：从输出圆点拖到输入圆点',()=>canvasModeSet('connect')],['reject','wf-reject','驳回线：与连接线一样从输出圆点拖到输入圆点，任意节点可连',()=>canvasModeSet('reject')],['box','wf-marquee','框选多个节点',()=>canvasModeSet('box')],['split','wf-split','分割移动两侧所有节点',()=>canvasModeSet('split')],['resize','wf-card-resize','卡片缩放',()=>{canvasModeSet('resize');canvas.canvas.focus({preventScroll:true})}]]
  for(const [key,iconName,title,action] of entries){const b=button('',action,title),icon=node('span',undefined,'icon');icon.setAttribute('data-icon',iconName);icon.setAttribute('aria-hidden','true');b.append(icon);b.dataset.canvasAction=key;b.dataset.canvasMode=key;b.setAttribute('aria-pressed','false');host.append(b)}
  const zoomButton=button('',()=>showZoomMenu(zoomButton),'画布缩放');zoomButton.id='workflowCanvasZoomButton';zoomButton.dataset.canvasAction='zoom';zoomButton.setAttribute('aria-expanded','false');zoomButton.setAttribute('aria-controls','workflowZoomMenu');zoomButton.append(glyph('wf-zoom-in'));host.append(zoomButton)
  let warning=$('workflowRoutingWarning');if(!warning){warning=node('div',undefined,'workflow-routing-warning');warning.id='workflowRoutingWarning';warning.hidden=true;warning.setAttribute('role','status');$('workflowCanvasHost').append(warning)}
  const zoom=node('span','100%','workflow-zoom');zoom.id='workflowZoom';zoom.setAttribute('aria-label','画布缩放比例');host.append(zoom)
  if(window.applyIcons)window.applyIcons(host);canvasModeSet('select');updateZoom()
 }
 let cardResizeGesture=null
 function cardResizeHit(event){
  if(!canvas||!['select','resize'].includes(canvasMode)||event.target!==canvas.canvas||canvas.node_dragged||canvas.dragging_canvas||canvas.connecting_node)return null
  const point=splitPoint(event),tolerance=6/canvas.ds.scale
  for(const n of graph._nodes.slice().reverse()){
   if(canvasMode!=='resize'&&!canvas.selected_nodes[n.id])continue
   const left=n.pos[0],right=left+n.size[0],top=n.pos[1]-LiteGraph.NODE_TITLE_HEIGHT,bottom=n.pos[1]+n.size[1]
   if(point[0]<left-tolerance||point[0]>right+tolerance||point[1]<top-tolerance||point[1]>bottom+tolerance)continue
   // Selection mode keeps port connections; explicit resizing owns the entire edge.
   if(canvasMode!=='resize'&&[...(n.inputs||[]).map((_,i)=>n.getConnectionPos(true,i)),...(n.outputs||[]).map((_,i)=>n.getConnectionPos(false,i))].some(p=>Math.hypot(point[0]-p[0],point[1]-p[1])<10/canvas.ds.scale))continue
   const x=Math.abs(point[0]-left)<=tolerance?-1:Math.abs(point[0]-right)<=tolerance?1:0,y=Math.abs(point[1]-top)<=tolerance?-1:Math.abs(point[1]-bottom)<=tolerance?1:0
   if(x||y)return{node:n,x,y,cursor:x&&y?(x===y?'nwse-resize':'nesw-resize'):x?'ew-resize':'ns-resize'}
  }
  return null
 }
 function moveCardResize(event){
  const g=cardResizeGesture;if(!g||!canvas)return
  const point=splitPoint(event),dx=point[0]-g.start[0],dy=point[1]-g.start[1],ports=Math.max(connectedPorts(g.node,true),connectedPorts(g.node,false)),minHeight=Math.max(cardTheme.height-LiteGraph.NODE_TITLE_HEIGHT,ports*LiteGraph.NODE_SLOT_HEIGHT+22)
  const width=g.x?Math.max(200,Math.min(520,g.size[0]+g.x*dx)):g.size[0],height=g.y?Math.max(minHeight,Math.min(Math.max(360,minHeight),g.size[1]+g.y*dy)):g.size[1]
  g.node.size=[width,height];g.node.properties.cardSize=[width,height];g.node.pos=[g.pos[0]+(g.x<0?g.size[0]-width:0),g.pos[1]+(g.y<0?g.size[1]-height:0)];canvas.canvas.style.cursor=g.cursor;canvas.setDirty(true,true)
 }
 function finishCardResize(cancel){
  const g=cardResizeGesture;if(!g)return;cardResizeGesture=null
  if(cancel){g.node.pos=g.pos;g.node.size=g.size;if(g.custom)g.node.properties.cardSize=g.custom;else delete g.node.properties.cardSize}
  else if(g.node.size[0]!==g.size[0]||g.node.size[1]!==g.size[1]){dirty=true;if(graph)graph.change()}
  if(canvas){canvas.canvas.style.cursor='';canvas.setDirty(true,true)}
 }
 function resizeCardByKey(event){
  if(mode!=='editor'||canvasMode!=='resize'||!canvas||cardResizeGesture||event.target!==canvas.canvas||event.isComposing||event.ctrlKey||event.metaKey||event.altKey)return false
  const delta={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[event.key],nodes=Object.values(canvas.selected_nodes)
  if(!delta||nodes.length!==1)return false
  const n=nodes[0],step=event.shiftKey?10:2,ports=Math.max(connectedPorts(n,true),connectedPorts(n,false)),minHeight=Math.max(cardTheme.height-LiteGraph.NODE_TITLE_HEIGHT,ports*LiteGraph.NODE_SLOT_HEIGHT+22)
  n.size=[Math.max(200,Math.min(520,n.size[0]+delta[0]*step)),Math.max(minHeight,Math.min(Math.max(360,minHeight),n.size[1]+delta[1]*step))];n.properties.cardSize=Array.from(n.size)
  dirty=true;graph.change();canvas.setDirty(true,true);event.preventDefault();event.stopImmediatePropagation();return true
 }
 function showZoomMenu(control){
  if(canvasMenu&&canvasMenu.id==='workflowZoomMenu'){closeCanvasMenu(true);return}
  closeCanvasMenu(false);const bounds=control.getBoundingClientRect(),menu=node('div',undefined,'workflow-canvas-menu workflow-zoom-menu'),label=node('label','画布缩放'),range=node('input'),row=node('div',undefined,'workflow-zoom-actions')
  menu.id='workflowZoomMenu';menu.setAttribute('role','group');menu.setAttribute('aria-label','画布缩放');range.type='range';range.min='10';range.max='1000';range.step='5';range.value=String(Math.round(canvas.ds.scale*100));range.setAttribute('aria-label','缩放比例');label.append(range)
  const change=factor=>{canvas.ds.changeScale(canvas.ds.scale*factor,[canvas.canvas.width/2,canvas.canvas.height/2]);canvas.setDirty(true,true);updateZoom();range.value=String(Math.round(canvas.ds.scale*100))}
  const minus=button('−',()=>change(1/1.1),'缩小画布'),plus=button('+',()=>change(1.1),'放大画布'),reset=button('100%',()=>{canvas.ds.changeScale(1);canvas.setDirty(true,true);updateZoom();range.value='100'},'恢复100%'),fit=button('适应全部',()=>{fitGraph();range.value=String(Math.round(canvas.ds.scale*100))})
  row.append(minus,reset,plus,fit);menu.append(label,row);range.addEventListener('input',()=>{canvas.ds.changeScale(Number(range.value)/100);canvas.setDirty(true,true);updateZoom()});menu.style.left=Math.max(8,Math.min(bounds.right+8,innerWidth-270))+'px';menu.style.top=Math.max(8,Math.min(bounds.top,innerHeight-130))+'px';canvasMenu=menu;canvasMenuReturn=control;control.setAttribute('aria-expanded','true');document.body.append(menu);range.focus()
  menu.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();closeCanvasMenu(true)}else if(event.key==='Tab')closeCanvasMenu(true)})
 }
 document.addEventListener('keydown',event=>{if(canvasMenu&&event.key==='Escape'&&!event.isComposing){event.preventDefault();event.stopImmediatePropagation();closeCanvasMenu(true)}},true)
 const pointer=typeof LiteGraph!=='undefined'?LiteGraph.pointerevents_method:'pointer'
 let linkPress=null
 document.addEventListener(pointer+'down',event=>{
  if(mode==='editor'&&event.button===0){linkPress={x:event.clientX,y:event.clientY};updatePortHints(event)}
  if(canvasMenu&&!canvasMenu.contains(event.target)&&!event.target.closest('[data-canvas-action=zoom]')&&!event.target.closest('#workflowArrange'))closeCanvasMenu(false)
  if(mode==='editor'&&event.button===0){const hit=cardResizeHit(event);if(hit){if(canvasMode==='resize')canvas.selectNode(hit.node);cardResizeGesture={...hit,start:splitPoint(event),pos:Array.from(hit.node.pos),size:Array.from(hit.node.size),custom:hit.node.properties.cardSize&&Array.from(hit.node.properties.cardSize)};canvas.canvas.focus();event.preventDefault();event.stopImmediatePropagation();return}}
  if(mode==='editor'&&canvasMode==='resize'&&canvas&&event.target===canvas.canvas&&event.button===0){const point=splitPoint(event),n=graph.getNodeOnPos(point[0],point[1],canvas.visible_nodes);if(n){canvas.selectNode(n);canvas.canvas.focus();event.preventDefault();event.stopImmediatePropagation();return}}
  if(mode!=='editor'||canvasMode!=='split'||event.target!==$('workflowCanvas')||event.button!==0)return
  const start=splitPoint(event)
  splitGesture={axis:null,start,nodes:graph._nodes.map(n=>({node:n,pos:Array.from(n.pos),sideX:n.pos[0]+n.size[0]/2<start[0]?-1:1,sideY:n.pos[1]+(n.size[1]-LiteGraph.NODE_TITLE_HEIGHT)/2<start[1]?-1:1})),moved:false}
  splitGuide=start;canvas.canvas.focus();canvas.setDirty(true,true);event.preventDefault();event.stopImmediatePropagation()
 },true)
 document.addEventListener(pointer+'move',event=>{
  if(canvas?.node_dragged||canvas?.dragging_canvas)return
  updatePortHints(event)
  if(cardResizeGesture){moveCardResize(event);event.preventDefault();event.stopImmediatePropagation();return}
  if(mode==='editor'&&['select','resize'].includes(canvasMode)&&canvas&&event.target===canvas.canvas){const hit=cardResizeHit(event);queueMicrotask(()=>{if(canvas&&event.target===canvas.canvas&&['select','resize'].includes(canvasMode))canvas.canvas.style.cursor=hit?hit.cursor:'default'})}
  if(canvas&&mode==='editor'&&canvas.dragging_rectangle)canvas.setDirty(true,true)
  if(mode!=='editor'||canvasMode!=='split'||!canvas||!splitGesture&&event.target!==$('workflowCanvas'))return
  moveSplit(event);if(splitGesture){event.preventDefault();event.stopImmediatePropagation()}
 },true)
 document.addEventListener(pointer+'up',event=>{
  const press=linkPress;linkPress=null
  // 抬手时按最终落点重新判定：点哪条线就把属性面板切到哪条线，拖拽过的不算点击。
  if(mode==='editor'&&press&&event.button===0&&Math.hypot(event.clientX-press.x,event.clientY-press.y)<5&&canvas&&event.target===canvas.canvas&&!canvasPointerOnNode(event)&&!canvasPointerOnPort(event)){
   const hit=canvasLinkAt(event)
   if(hit)linkParameter(hit)
   else if(selectedLink){clearLinkSelection();parameter(null)}
  }
  if(mode==='editor')requestAnimationFrame(()=>{clearPortHints();syncAllPorts();if(canvas)canvas.setDirty(true,true)})
  if(cardResizeGesture){moveCardResize(event);finishCardResize(false);event.preventDefault();event.stopImmediatePropagation();return}
  if(splitGesture){moveSplit(event);finishSplit(false);event.preventDefault();event.stopImmediatePropagation();return}
  if(mode==='editor'&&canvasMode==='box')Promise.resolve().then(()=>{if(canvas&&canvasMode==='box')canvasModeSet('select')})
 },true)
 document.addEventListener('pointercancel',()=>{clearPortHints(true);finishSplit(true);finishCardResize(true)},true)
 $('workflowCanvas').addEventListener('mouseleave',()=>{clearPortHints();if(!splitGesture){splitGuide=null;if(canvas)canvas.setDirty(true,true)}})
 $('workflowCanvas').addEventListener('keydown',event=>{if(resizeCardByKey(event))return;if(event.key==='Escape'){finishCardResize(true);finishSplit(true);closeCanvasMenu(false);canvasModeSet('select');if(canvas){canvas.deselectAllNodes();canvas.dragging_rectangle=null;canvas.setDirty(true,true)}event.preventDefault()}if(event.key==='ContextMenu'||event.shiftKey&&event.key==='F10'){event.preventDefault();const box=$('workflowCanvas').getBoundingClientRect();showCanvasMenu(box.left+40,box.top+40)}},true)
 $('workflowCanvasHost').addEventListener('wheel',event=>{if(!canvas||mode!=='editor')return;event.preventDefault();event.stopImmediatePropagation();if(splitGesture||cardResizeGesture||!event.deltaY)return;const rect=canvas.canvas.getBoundingClientRect();canvas.ds.changeScale(canvas.ds.scale*(event.deltaY<0?1.1:1/1.1),[event.clientX-rect.left,event.clientY-rect.top]);canvas.setDirty(true,true);updateZoom()},{passive:false,capture:true})
 window.addEventListener('blur',()=>{clearPortHints(true);finishSplit(true);finishCardResize(true);closeCanvasMenu(false)})
 function resize(){
  if(canvas&&mode==='editor'&&!page.classList.contains('hidden')){
   const host=$('workflowCanvasHost'),width=host.clientWidth,height=host.clientHeight
   if(!width||!height||canvas.canvas.width===width&&canvas.canvas.height===height)return
   // Resize both LiteGraph buffers to the actual content box, including the
   // first sidebar transition. Keep graph coordinates and the camera intact.
   canvas.resize(width,height)
   syncCanvasTheme()
   canvas.draw(true,true)
  }
 }
 async function create(withSkeleton){
  const name=await window.appDialogs.prompt('新建流程','资料整理流程')
  if(!name)return
  if(Array.from(name.trim()).length>15){notice('流程名称不能超过15个字，详细说明请填写到流程描述');return}
  // 新流程默认带上开始与结束：空画布无法通过流程校验，用户必须自己补齐起止才能保存。
  edit(withSkeleton?{version:1,name,nodes:[{id:'start',type:'start',title:'开始',text:'',outputs:[{name:'文本',type:'text'}],pos:[80,140]},{id:'end',type:'end',title:'结束',inputs:[{name:'输入1',type:'text'}],deliverable:{format:'text',name:'流程产出'},pos:[520,140]}],edges:[{from:'start',to:'end',slot:0,outputSlot:0}]}:{version:1,name,nodes:[],edges:[]})
  dirty=true
 }
 function removeSelectedNode(){if(selectedNode)removeNode(selectedNode)}
 $('openWorkflows').addEventListener('click',open)
 $('workflowClose').addEventListener('click',async()=>{
  if(!await confirmLeaveEditor())return
  hide()
  $('contentFrame').classList.remove('hidden')
 })
 // 创建入口收敛为分段按钮：主体直接新建流程，下拉里才是两种创建方式。
 const createMenuShown=()=>!createEntry.menu.classList.contains('hidden')
 function closeCreateMenu(focus){
  if(!createMenuShown())return
  createEntry.menu.classList.add('hidden')
  createEntry.toggle.setAttribute('aria-expanded','false')
  if(focus)createEntry.toggle.focus()
 }
 function openCreateMenu(){
  if(createMenuShown())return
  createEntry.menu.classList.remove('hidden')
  createEntry.toggle.setAttribute('aria-expanded','true')
  const first=createEntry.menu.querySelector('button')
  if(first)first.focus()
 }
 const chooseCreate=run=>()=>{closeCreateMenu(false);run().catch(e=>notice(e.message))}
 createEntry.toggle.addEventListener('click',event=>{event.stopPropagation();if(createMenuShown())closeCreateMenu(true);else openCreateMenu()})
 createEntry.toggle.addEventListener('keydown',event=>{if(event.key==='ArrowDown'){event.preventDefault();openCreateMenu()}})
 createEntry.menu.addEventListener('keydown',event=>{
  if(event.key==='Escape'){event.preventDefault();closeCreateMenu(true);return}
  if(event.key!=='ArrowDown'&&event.key!=='ArrowUp')return
  event.preventDefault()
  const items=Array.from(createEntry.menu.querySelectorAll('button')),index=items.indexOf(document.activeElement),step=event.key==='ArrowDown'?1:items.length-1
  items[(index+step+items.length)%items.length].focus()
 })
 document.addEventListener('pointerdown',event=>{if(createMenuShown()&&!createEntry.host.contains(event.target))closeCreateMenu(false)})
 $('workflowAI').addEventListener('click',chooseCreate(()=>window.workflowChat.open({mode:'create'})))
 $('workflowNewBlank').addEventListener('click',chooseCreate(()=>create(false)))
 $('workflowNew').addEventListener('click',chooseCreate(()=>create(true)))
 controls.back.addEventListener('click',async()=>{
  if(mode==='editor'&&!await confirmLeaveEditor())return
  dirty=false
  notice('')
  if(mode==='detail'){view('runs');renderRuns()}
  else{filter='';view('flows');refresh()}
 })
 $('workflowAllRuns').addEventListener('click',()=>{notice('');filter='';$('workflowSearch').value='';view('runs');renderRuns();refresh()})
 $('workflowRunCategory').addEventListener('change',()=>{filter=$('workflowRunCategory').value;view('runs');renderRuns()})
 $('workflowRunStatus').addEventListener('change',renderRuns)
 $('workflowRunReset').addEventListener('click',()=>{filter='';$('workflowRunStatus').value='';$('workflowSearch').value='';view('runs');renderRuns()})
 $('workflowSearch').addEventListener('input',()=>{if(mode==='runs')renderRuns();else renderFlows()})
 const materialEditor=window.createWorkflowMaterials({host:$('workflowMaterials'),onChange:()=>{dirty=true}})
 let scheduleTask=null,scheduleLoaded=true
 function scheduleFields(){const enabled=$('workflowScheduleEnabled').checked,kind=$('workflowScheduleKind').value;$('workflowScheduleFields').hidden=!enabled;$('workflowScheduleTimeField').hidden=kind==='interval';$('workflowScheduleWeekdayField').hidden=kind!=='weekly';$('workflowScheduleMinutesField').hidden=kind!=='interval'}
 function flowSchedule(){return{taskId:scheduleTask&&scheduleTask.id,taskRevision:scheduleTask&&scheduleTask.revision,enabled:$('workflowScheduleEnabled').checked,rule:{kind:$('workflowScheduleKind').value,time:$('workflowScheduleTime').value,weekday:Number($('workflowScheduleWeekday').value),minutes:Number($('workflowScheduleMinutes').value),timezone:$('workflowScheduleTimezone').value.trim()},catchUp:!!(scheduleTask&&scheduleTask.catchUp)}}
 function setSchedule(task){scheduleTask=task||null;const rule=task&&task.rule||{kind:'daily',time:'09:00',weekday:1,minutes:60,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone||'Asia/Shanghai'};$('workflowScheduleEnabled').checked=!!(task&&task.enabled);for(const[key,value]of Object.entries({Kind:rule.kind,Time:rule.time||'09:00',Weekday:rule.weekday===undefined?1:rule.weekday,Minutes:rule.minutes||60,Timezone:rule.timezone}))$('workflowSchedule'+key).value=value;$('workflowScheduleStatus').textContent=task?(task.enabled?'已同步 · 下次 '+new Date(task.nextAt).toLocaleString():'对应定时任务已暂停'):'尚未启用定时执行';scheduleFields()}
 function loadFlowProperties(flow){materialEditor.load(flow.materials);const target=editing;$('workflowDescription').value=flow.description||'';setSchedule(null);if(!flow.id){scheduleLoaded=true;controls.save.disabled=false;return}scheduleLoaded=false;controls.save.disabled=true;$('workflowScheduleStatus').textContent='正在加载定时配置…';window.dsh.taskRequest('list').then(result=>{if(editing!==target)return;setSchedule(result.tasks.find(t=>t.workflow&&t.workflow.id===flow.id));scheduleLoaded=true}).catch(error=>{if(editing===target){$('workflowScheduleStatus').textContent='加载失败：'+error.message;notice('定时配置加载失败，请重新打开流程，避免覆盖已有设置。')}}).finally(()=>{if(editing===target)controls.save.disabled=!scheduleLoaded})}
 $('workflowDescription').addEventListener('input',()=>{dirty=true})
 for(const id of ['Enabled','Kind','Time','Weekday','Minutes','Timezone'])$('workflowSchedule'+id).addEventListener('change',()=>{dirty=true;scheduleFields();$('workflowScheduleStatus').textContent='定时设置将在保存流程时同步'})
 $('workflowName').placeholder='流程名称（最多15个字）'
 $('workflowName').setAttribute('aria-description','流程名称最多15个字，详细说明请填写到流程描述')
 $('workflowName').addEventListener('input',()=>{dirty=true})
 function editorDefinition(){
   const ports=(n,input)=>{const list=n[input?'inputs':'outputs']||[];let count=0;for(let i=0;i<list.length;i++)if(portConnected(list[i],input))count=i+1;return list.slice(0,count).map(p=>({name:p.name,type:'text'}))}
   const nodes=graph._nodes.map(n=>({...Object.fromEntries(NODE_CONFIG_FIELDS.filter(k=>n.properties[k]!==undefined&&!(k==='interaction'&&n.type!=='workflow/human')).map(k=>[k,n.properties[k]])),id:n.properties.workflowId||nextNodeId(n.type.split('/')[1]),type:n.type.split('/')[1],title:n.title,text:n.properties.text||'',description:n.properties.description||'',humanKind:n.properties.humanKind||'review',humanModes:humanModes(n.properties),rest:n.properties.rest||{url:'',method:'GET'},inputs:ports(n,true),outputs:ports(n,false),size:Array.from(n.size||[]),pos:Array.from(n.pos)}))
   const byGraph=new Map(graph._nodes.map((n,i)=>[n.id,nodes[i].id])),known=new Set(nodes.map(n=>n.id))
   const edges=Object.values(graph.links).filter(Boolean).map(l=>{const properties=l.properties||{},kind=properties.kind==='reject'?'reject':null,rejectTo=kind?null:properties.rejectTo;return kind?{from:byGraph.get(l.origin_id),to:byGraph.get(l.target_id),kind}:{from:byGraph.get(l.origin_id),to:byGraph.get(l.target_id),slot:l.target_slot||0,outputSlot:l.origin_slot||0,...(rejectTo&&known.has(rejectTo)?{rejectTo}:{})}})
   const definition={...editing,editor:'canvas',name:$('workflowName').value,description:$('workflowDescription').value,materials:materialEditor.get(),nodes,edges}
   delete definition.rejections
   return definition
 }
 controls.save.addEventListener('click',async()=>{
  const b=controls.save;b.disabled=true
  try{
   const name=$('workflowName').value.trim();if((!editing.id||name!==editing.name)&&(!name||Array.from(name).length>15))throw Error('流程名称不能为空且不能超过15个字，详细说明请填写到流程描述')
   clearPortHints(true);syncAllPorts()
   if(graph._nodes.some(n=>Object.keys(n.properties.schemaErrors||{}).length))throw Error('请先修正节点 Schema 或输入映射 JSON')
   if(!scheduleLoaded)throw Error('定时配置尚未加载完成，请稍后保存')
   const definition=editorDefinition(),schedule=flowSchedule();if(schedule.enabled&&definition.nodes.some(n=>['agent','tool','rest'].includes(n.type))){if(!await window.appDialogs.confirm('保存并启用定时执行“'+definition.name+'”？\n\n定时执行会调用此流程配置的接口、工具或 Agent，并沿用节点中的工具白名单与限额。人工环节仍需确认；已有未结束实例时跳过。'))return;schedule.confirmed=true}
   const result=await window.dsh.taskRequest('saveWorkflow',{definition,schedule});editing=result.workflow;if(result.syncError){dirty=true;notice('流程已保存，但定时设置未同步：'+result.syncError+'。修正后可再次保存。');return}
   dirty=false
   view('flows')
   notice('流程已保存')
   await refresh()
  }catch(e){notice(e.message)}
  finally{b.disabled=b.id==='workflowStopAll'&&(stoppingAll||!data.runs.some(run=>(!filter||run.workflowId===filter)&&stoppable(run)))}
 })
 $('workflowLinkReject').addEventListener('change',event=>{if(!selectedLink||!graph||graph.links[selectedLink.id]!==selectedLink){clearLinkSelection();event.target.value='';return}setLinkKind(selectedLink,event.target.value==='reject'?'reject':null)})
$('workflowLinkRemove').addEventListener('click',()=>{const link=selectedLink;if(!link)return;removeLink(link);clearLinkSelection();parameter(null)})
$('workflowNodeTitle').addEventListener('input',()=>{if(selectedNode){selectedNode.title=$('workflowNodeTitle').value;dirty=true;graph.setDirtyCanvas(true,true);refreshLinkPanel()}})
 $('workflowNodeText').addEventListener('input',()=>{if(selectedNode){selectedNode.properties.text=$('workflowNodeText').value;dirty=true;graph.setDirtyCanvas(true,true)}})
 $('workflowNodeDescription').addEventListener('input',()=>{if(selectedNode){selectedNode.properties.description=$('workflowNodeDescription').value;dirty=true}})
 $('workflowRestUrl').addEventListener('input',()=>{if(selectedNode){selectedNode.properties.rest={...(selectedNode.properties.rest||{method:'GET'}),url:$('workflowRestUrl').value};dirty=true}})
 for(const radio of document.querySelectorAll('[name=workflowRestMethod]'))radio.addEventListener('change',()=>{if(selectedNode&&radio.checked){selectedNode.properties.rest={...(selectedNode.properties.rest||{url:''}),method:radio.value};dirty=true}})
 $('workflowRemoveNode').addEventListener('click',removeSelectedNode)
 $('workflowCanvas').addEventListener('keydown',e=>{
  if((e.key==='Delete'||e.key==='Backspace')&&selectedNode&&document.activeElement===$('workflowCanvas')){
   e.preventDefault()
   removeSelectedNode()
  }
 })
 document.addEventListener('click',e=>{if(e.target.closest('#openLibrary,#openCustomize,#newSession,.session-item,.project-item'))hide()})
 if(typeof MutationObserver==='function'){
  const themeObserver=new MutationObserver(()=>syncCanvasTheme())
  themeObserver.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']})
 }
 Promise.resolve().then(()=>api('list')).then(next=>{
  if(next&&Array.isArray(next.workflows))$('workflowCount').textContent=String(next.workflows.length)
  if(next&&Array.isArray(next.nodes)&&next.nodes.length)data.nodes=next.nodes
 }).catch(()=>{})
 const timer=setInterval(()=>{if(!document.hidden&&!page.classList.contains('hidden')&&mode!=='editor')refresh()},1500)
 window.addEventListener('resize',resize)
 let canvasResizeFrame=0
 const canvasSizeObserver=typeof ResizeObserver==='function'?new ResizeObserver(()=>{
  if(disposed||canvasResizeFrame)return
  canvasResizeFrame=requestAnimationFrame(()=>{canvasResizeFrame=0;if(!disposed)resize()})
 }):null
 if(canvasSizeObserver)canvasSizeObserver.observe($('workflowCanvasHost'))
 // 卡片变宽变窄时重新分配“显示几步”，否则收起来的步骤回不来。
 // 观察外层滚动容器而不是卡片本身：重绘只改高度，不会反过来触发自己。
 if(typeof ResizeObserver==='function'){
  const scroll=$('workflowCards').closest('.workflow-scroll')
  let cardWidth=scroll?scroll.clientWidth:0
  const observer=new ResizeObserver(()=>{const width=scroll?scroll.clientWidth:0;if(!width||Math.abs(width-cardWidth)<8)return;cardWidth=width;if(mode==='flows'&&!disposed)requestAnimationFrame(()=>{if(mode==='flows'&&!disposed)renderFlows(true)})})
  if(scroll)observer.observe(scroll)
 }
 window.addEventListener('beforeunload',()=>{executionMapCleanup();disposed=true;clearInterval(timer);if(canvasSizeObserver)canvasSizeObserver.disconnect();if(canvasResizeFrame)cancelAnimationFrame(canvasResizeFrame);if(canvas)canvas.dispose()})
 async function openDraft(id){
  if(!await confirmLeaveEditor())return
  open();const latest=await api('list');data=latest;const flow=latest.workflows.find(w=>w.id===id);if(!flow)throw Error('流程不存在');edit(flow)
 }
 async function startDraft(id,options={}){
  if(!await confirmLeaveEditor())return
  const latest=await api('list'),flow=latest.workflows.find(w=>w.id===id);if(!flow)throw Error('流程不存在，请重新设计或选择已有流程')
  if(options.inConversation&&options.inputs===undefined&&!flow.nodes.some(n=>n.type==='start'&&n.inputSchema)){const existing=latest.runs.find(run=>(options.runIds||[]).includes(run.id)&&run.workflowId===id&&run.revision===flow.revision&&stoppable(run));if(existing)return existing}
  const run=await startRun(flow,options);if(!run)return
  if(options.inConversation)return run
  open();data=latest;filter=id;activeRun=run.id;runSelection='';pinnedSelection=false;detailSignature='';view('detail');await refresh()
  return run
 }
 async function openReference(ref){
  open()
  if(ref.runId){activeRun=ref.runId;filter=ref.workflowId;runSelection=ref.nodeId||'';pinnedSelection=!!ref.nodeId;detailSignature='';view('detail');await refresh()}
  else if(ref.workflowId)await openDraft(ref.workflowId)
  else{view('flows');await refresh()}
 }
 window.workflowUI={open,hide,refresh,openDraft,startDraft,openReference,buildHumanTask,humanTaskView,detectRejectTarget,renderHumanForm,renderArtifacts}
})()
