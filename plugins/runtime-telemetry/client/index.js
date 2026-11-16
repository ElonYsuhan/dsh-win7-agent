'use strict'
window.AgentClientModules.define('agent.runtime-telemetry',{inject:['slots'],async apply(ctx,api){
 await api.assets.style('client/styles.css')
 ctx.effect(()=>ctx.slots.register('composer.toolbar',{id:'agent.runtime-telemetry',mount(container){
  const DASH='—',RING=2*Math.PI*6.5
  const el=(tag,cls,text)=>{const node=document.createElement(tag);if(cls)node.className=cls;if(text!==undefined&&text!==null)node.textContent=String(text);return node}
  const num=value=>value!==null&&value!==undefined&&Number.isFinite(Number(value))
  const fmtInt=value=>!num(value)?DASH:String(Math.round(Number(value))).replace(/\B(?=(\d{3})+(?!\d))/g,',')
  const fmtDuration=ms=>{if(!num(ms))return DASH;const n=Number(ms);if(n<1000)return Math.round(n)+' ms';if(n<60000)return (n/1000).toFixed(2)+' s';return Math.floor(n/60000)+' 分 '+Math.round((n%60000)/1000)+' 秒'}
  const fmtTps=value=>num(value)?Number(value).toFixed(1):DASH
  const fmtPct=value=>num(value)?Math.round(Number(value)*100)+'%':DASH
  const fmtBytes=value=>{if(!num(value))return DASH;const n=Number(value);if(n<1024)return n+' B';if(n<1024*1024)return (n/1024).toFixed(1)+' KB';return (n/(1024*1024)).toFixed(2)+' MB'}
  const fmtEstimate=value=>num(value)?'≈ '+fmtInt(value):DASH
  const STATUS={running:'进行中',completed:'已完成',cancelled:'已停止',failed:'出错',timed_out:'超时',blocked:'受阻',exhausted:'达上限',interrupted:'已中断'}
  const statusLabel=value=>STATUS[value]||value||DASH
  const group=el('div','tm-group');group.id='telemetryGroup';group.setAttribute('role','group');group.setAttribute('aria-label','运行监控')
  const refs={}
  for(const[key,label]of[['token','Token'],['tps','TPS'],['context','Context']]){
   const button=el('button','tm-pill tm-pill-'+key);button.type='button';button.dataset.telemetryKind=key;button.setAttribute('aria-haspopup','dialog');button.setAttribute('aria-expanded','false')
   button.appendChild(el('span','tm-pill-label',label));const value=el('span','tm-pill-value',DASH);button.appendChild(value)
   button.addEventListener('click',event=>{event.stopPropagation();togglePanel(key,button)})
   group.appendChild(button);refs[key]={button,value}
  }
  const ring=document.createElementNS('http://www.w3.org/2000/svg','svg');ring.setAttribute('viewBox','0 0 16 16');ring.setAttribute('class','tm-ring');ring.setAttribute('aria-hidden','true')
  for(const cls of ['tm-ring-bg','tm-ring-fg']){const circle=document.createElementNS('http://www.w3.org/2000/svg','circle');circle.setAttribute('cx','8');circle.setAttribute('cy','8');circle.setAttribute('r','6.5');circle.setAttribute('class',cls);if(cls==='tm-ring-fg'){circle.setAttribute('stroke-dasharray',RING.toFixed(2));circle.setAttribute('stroke-dashoffset',RING.toFixed(2));circle.setAttribute('transform','rotate(-90 8 8)');refs.ring=circle}ring.appendChild(circle)}
  refs.context.button.insertBefore(ring,refs.context.value)
  const usage=el('span','tm-usage');usage.setAttribute('title','会话内容粗略估算，不含系统提示词、工具定义与图片成本；不是模型计费数据。');group.appendChild(usage)
  container.appendChild(group)
  let closed=false,timer=null,panel=null,panelOpen=false,panelKind='',latest=null,panelAnchor=null
  const section=(id,title,rows)=>{const box=el('section','tm-section');box.id='tm-sec-'+id;box.appendChild(el('h4','tm-section-title',title));const wrap=el('div','tm-section-rows');for(const row of rows)if(row)wrap.appendChild(row);box.appendChild(wrap);return box}
  const kv=(key,value)=>{const row=el('div','tm-kv');row.appendChild(el('span','tm-k',key));row.appendChild(el('span','tm-v',value));return row}
  function ensurePanel(){if(panel)return panel;panel=el('div','tm-panel hidden');panel.setAttribute('role','dialog');panel.setAttribute('aria-label','运行监控详情');panel.setAttribute('aria-modal','false')
   const head=el('div','tm-panel-head'),title=el('span','tm-panel-title','运行监控'),close=el('button','tm-panel-close','×');close.type='button';close.setAttribute('aria-label','关闭');close.addEventListener('click',()=>closePanel())
   head.append(title,close);panel.appendChild(head);panel.appendChild(el('div','tm-panel-body'));panel.appendChild(el('div','tm-panel-foot','仅本次运行的内存数据，未持久化；不含提示词、消息正文与工具参数。'))
   document.body.appendChild(panel);refs.panelTitle=title;return panel}
  function position(anchor){if(!panel||!anchor)return;const box=anchor.getBoundingClientRect(),width=Math.min(360,window.innerWidth-24);panel.style.width=width+'px';panel.style.left=Math.max(12,Math.min(window.innerWidth-width-12,box.left+box.width/2-width/2))+'px';const height=Math.min(panel.getBoundingClientRect().height||220,window.innerHeight-24),below=box.bottom+8,above=box.top-8-height;panel.style.top=(below+height<=window.innerHeight-8||above<8?Math.min(below,Math.max(8,window.innerHeight-24-height)):above)+'px'}
  function renderPanel(){const body=panel.querySelector('.tm-panel-body');body.replaceChildren();if(!latest||!latest.hasData){body.appendChild(el('p','tm-empty','暂无数据（本会话尚未产生运行记录）'));return}
   const turn=latest.turn||{},usageView=turn.usage||{},provider=usageView.dataClass==='provider',context=latest.context||{},tools=latest.tools||{},counters=latest.counters||{}
   if(panelKind==='token')body.appendChild(section('model','模型调用',[
    kv('本轮请求数',String(turn.requests===undefined?0:turn.requests)),kv('请求耗时',fmtDuration(turn.durationMs)),kv('首字延迟 TTFT',fmtDuration(turn.ttftMs)),
    kv('输入 Token',provider?fmtInt(usageView.promptTokens):DASH),kv('输出 Token',provider?fmtInt(usageView.completionTokens):DASH),kv('总 Token',provider?fmtInt(usageView.totalTokens):DASH),
    kv('数据口径',provider?'供应商真实回传':'未知（不伪造）'),kv('本轮状态',statusLabel(latest.status)+(latest.reason?' · '+latest.reason:''))]))
   if(panelKind==='tps'){
    body.appendChild(section('perf','性能指标',[
     kv('TPS',latest.tpsDataClass==='provider'?fmtTps(latest.tps)+' tok/s':DASH),kv('模型累计耗时',fmtDuration(counters.modelDurationMs)),kv('工具累计耗时',fmtDuration(counters.toolDurationMs)),
     kv('请求次数',String(counters.modelRequests||0)),kv('轮次 / 步数',(counters.turns||0)+' / '+(counters.steps||0)),kv('重试次数',String(counters.retries||0))]))
    const toolSection=section('tools','工具执行',[kv('调用次数',String(tools.calls||0)),kv('成功 / 失败 / 取消',(tools.completed||0)+' / '+(tools.failed||0)+' / '+(tools.cancelled||0)),kv('总耗时',fmtDuration(tools.durationMs)),kv('缓存命中率',provider?fmtPct(tools.cacheHitRate):DASH)])
    if(Array.isArray(tools.items)&&tools.items.length){const list=el('div','tm-tool-list');for(const item of tools.items){const row=el('div','tm-tool-row');row.append(el('span','tm-tool-name',item.toolName||'unknown'),el('span','tm-tool-status','state-'+(item.status||''),statusLabel(item.status)),el('span','tm-tool-dur',fmtDuration(item.durationMs)),el('span','tm-tool-size',fmtBytes(item.resultBytes)));list.appendChild(row)}toolSection.appendChild(list)}
    body.appendChild(toolSection)}
   if(panelKind==='context'){const ctxSection=section('context','上下文分析（估算）',[
    kv('总量',fmtEstimate(context.totalTokens)),kv('System',fmtEstimate(context.systemTokens)),kv('工具定义',fmtEstimate(context.toolDefinitionTokens)),
    kv('对话历史',fmtEstimate(context.conversationTokens)),kv('图片',fmtEstimate(context.imageTokens)),kv('记忆段',context.memoryTokens===0?'0（并入 System）':fmtEstimate(context.memoryTokens)),
    kv('消息 / 工具数',(context.messageCount||0)+' / '+(context.toolCount||0)),kv('会话历史估算',fmtEstimate(latest.sessionEstimate))])
    ctxSection.appendChild(el('p','tm-note','本地估算，用于看占比；不能当计费依据。'+(context.notes?' '+context.notes:'')));body.appendChild(ctxSection)}
   if(panelOpen)position(panelAnchor)}
  function openPanel(kind,anchor){ensurePanel();panelOpen=true;panelKind=kind;panelAnchor=anchor;panel.classList.remove('hidden');for(const key of ['token','tps','context'])refs[key].button.setAttribute('aria-expanded',String(key===kind));refs.panelTitle.textContent='运行监控 · '+({token:'模型调用',tps:'性能指标',context:'上下文分析'}[kind]||'');renderPanel();position(anchor)}
  function closePanel(){if(!panel)return;panelOpen=false;panel.classList.add('hidden');for(const key of ['token','tps','context'])refs[key].button.setAttribute('aria-expanded','false')}
  function togglePanel(kind,anchor){if(panelOpen&&panelKind===kind)closePanel();else openPanel(kind,anchor)}
  function render(snapshot,info){latest=snapshot||null;if(latest)latest.sessionEstimate=info&&info.estimatedTokens!==undefined?info.estimatedTokens:null
   const turn=(snapshot&&snapshot.turn)||{},usageView=turn.usage||{},provider=usageView.dataClass==='provider'
   if(provider){refs.token.value.textContent=fmtInt(usageView.promptTokens)+' / '+fmtInt(usageView.completionTokens);refs.token.button.title='本轮输入 '+fmtInt(usageView.promptTokens)+' / 输出 '+fmtInt(usageView.completionTokens)+' token（供应商回传）'}else{refs.token.value.textContent=DASH;refs.token.button.title='本轮暂无供应商 token 数据（不伪造为 0）'}
   if(snapshot&&snapshot.tpsDataClass==='provider'&&num(snapshot.tps)){refs.tps.value.textContent=fmtTps(snapshot.tps);refs.tps.button.title='模型生成速度 '+fmtTps(snapshot.tps)+' token/秒（供应商真实输出计算）'}else{refs.tps.value.textContent=DASH;refs.tps.button.title='无供应商 usage 时不计算 TPS（估算 token 会虚高）'}
   const tokens=snapshot&&snapshot.context?snapshot.context.totalTokens:null,limit=snapshot?Number(snapshot.limit)||0:0
   if(num(tokens)){refs.context.value.textContent=fmtEstimate(tokens);refs.context.button.title='上下文占用 '+fmtEstimate(tokens)+' token（本地估算，含系统提示词与工具定义；非供应商计费数据）';if(limit>0){const ratio=Math.max(0,Math.min(1,Number(tokens)/limit));refs.ring.setAttribute('stroke-dashoffset',(RING*(1-ratio)).toFixed(2));refs.context.button.title+='，约占窗口 '+fmtPct(ratio)}}else{refs.context.value.textContent=DASH;refs.context.button.title='尚无上下文估算数据'}
   group.classList.toggle('tm-running',Boolean(snapshot&&snapshot.running))
   if(info&&num(info.estimatedTokens)){usage.hidden=false;usage.textContent='≈ '+(Number(info.estimatedTokens)/1000).toFixed(1)+'k'+(limit?' / '+Math.round(limit/1000)+'k':' tokens')}else{usage.hidden=true;usage.textContent=''}
   if(panelOpen)renderPanel()}
  async function refresh(){if(closed)return;const info=api.session.current();if(!info.id){latest=null;render(null,info);return}try{const snapshot=await api.connection.call('snapshot',{sessionId:info.id});if(!closed)render(snapshot,info)}catch(error){if(!closed){latest=null;render(null,{id:info.id,estimatedTokens:info.estimatedTokens})}}}
  function schedule(){timer=setTimeout(async()=>{if(closed)return;if(!document.hidden)await refresh();schedule()},1000)}
  const onVisible=()=>{if(!document.hidden){refresh();if(panelOpen)position(panelAnchor)}},onReposition=()=>{if(panelOpen)position(panelAnchor)},onDocClick=event=>{if(panelOpen&&panel&&!panel.contains(event.target)&&!group.contains(event.target))closePanel()},onKey=event=>{if(panelOpen&&event.key==='Escape'){event.preventDefault();closePanel();refs[panelKind].button.focus()}}
  document.addEventListener('visibilitychange',onVisible);document.addEventListener('click',onDocClick);document.addEventListener('keydown',onKey);window.addEventListener('resize',onReposition);window.addEventListener('scroll',onReposition,true)
  refresh();schedule()
  return()=>{closed=true;if(timer)clearTimeout(timer);document.removeEventListener('visibilitychange',onVisible);document.removeEventListener('click',onDocClick);document.removeEventListener('keydown',onKey);window.removeEventListener('resize',onReposition);window.removeEventListener('scroll',onReposition,true);if(panel)panel.remove();panel=null;group.remove()}
 }}))
}})
