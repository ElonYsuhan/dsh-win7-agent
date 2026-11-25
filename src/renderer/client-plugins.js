'use strict'
;(function(){
 const {Context,FiberState}=window.AgentCordis,ctx=new Context(),definitions=new Map(),entries=new Map(),modules=new Map(),instances=new Map(),failures=new Map()
 let chain=Promise.resolve(),sessionProvider=null
 const slots={
  define(name,render){if(definitions.has(name))throw Error('CLIENT_SLOT_DUPLICATE');definitions.set(name,render);return async()=>{for(const item of [...entries.values()].filter(item=>item.slot===name))await item.dispose();definitions.delete(name)}},
  register(slot,item){const render=definitions.get(slot),key=slot+':'+item.id;if(!render||entries.has(key)||!/^[a-z][a-z0-9.-]{0,100}$/.test(item.id))throw Error('CLIENT_SLOT_INVALID');const cleanup=render(item),entry={slot,dispose:async()=>{if(entries.get(key)!==entry)return;entries.delete(key);await cleanup()}};entries.set(key,entry);return entry.dispose}
 }
 ctx.plugin({name:'core/client-slots',apply(ctx){ctx.provide('slots',slots)}})
 ctx.plugin({name:'core/client-shell',inject:['slots'],apply(ctx){ctx.effect(()=>ctx.slots.define('composer.toolbar',item=>{
  if(!item||typeof item.mount!=='function')throw Error('CLIENT_VIEW_INVALID')
  const toolbar=document.querySelector('.composer-status-row');if(!toolbar)throw Error('CLIENT_SLOT_UNAVAILABLE')
  const box=document.createElement('div');box.className='client-toolbar-slot';box.dataset.clientContribution=item.id;toolbar.appendChild(box)
  let cleanup;try{cleanup=item.mount(box);if(cleanup!==undefined&&typeof cleanup!=='function')throw Error('CLIENT_VIEW_DISPOSER_INVALID')}catch(e){box.remove();throw e}
  return async()=>{try{if(cleanup)await cleanup()}finally{box.remove()}}
 }))
 ctx.effect(()=>ctx.slots.define('capabilities.tabs',item=>{
  if(typeof item.title!=='string'||!item.title.trim()||item.title.length>100||typeof item.mount!=='function')throw Error('CLIENT_VIEW_INVALID')
  const center=document.getElementById('capabilityCenter'),tab=document.createElement('button'),panel=document.createElement('section')
  tab.type='button';tab.id='plugin-tab-'+item.id;tab.textContent=item.title;tab.dataset.capTab='plugin-'+item.id;tab.setAttribute('role','tab');tab.setAttribute('aria-selected','false');tab.tabIndex=-1
  panel.id='plugin-view-'+item.id;panel.className='hidden plugin-client-view';panel.dataset.pluginView=item.id;panel.setAttribute('role','tabpanel');panel.setAttribute('aria-labelledby',tab.id);tab.setAttribute('aria-controls',panel.id)
  center.querySelector('.capability-tabs').append(tab);center.append(panel)
  let cleanup;try{cleanup=item.mount(panel);if(cleanup!==undefined&&typeof cleanup!=='function')throw Error('CLIENT_VIEW_DISPOSER_INVALID')}catch(e){tab.remove();panel.remove();throw e}
  return async()=>{const selected=tab.getAttribute('aria-selected')==='true',focused=panel.contains(document.activeElement)||document.activeElement===tab;try{if(cleanup)await cleanup()}finally{tab.remove();panel.remove();if(selected){const next=document.getElementById('capTabPlugins');next.click();if(focused)next.focus()}}}
 }))}})
 async function settle(){let fibers;do{fibers=[...ctx.registry.values()].flatMap(runtime=>[...runtime.fibers]);await Promise.all(fibers.map(fiber=>fiber.await()))}while([...ctx.registry.values()].flatMap(runtime=>[...runtime.fibers]).some(fiber=>fiber.inertia||!fibers.includes(fiber)))}
 async function stop(id){const item=instances.get(id);if(!item)return;instances.delete(id);item.closed=true;try{if(item.fiber)await item.fiber.dispose()}finally{for(const node of item.nodes)node.remove();for(const url of item.urls)URL.revokeObjectURL(url);modules.delete(id)}}
 window.AgentClientModules=Object.freeze({define(id,plugin){if(!instances.has(id)||modules.has(id)||!plugin||typeof plugin.apply!=='function')throw Error('CLIENT_MODULE_INVALID');modules.set(id,plugin)}})
 async function load(record){
  const item={record,nodes:new Set(),urls:new Set(),closed:false,fiber:null,eventHandlers:new Set()};instances.set(record.id,item)
  const pin={id:record.id,version:record.version,digest:record.digest}
  async function read(path){if(item.closed)throw Error('CLIENT_CLOSED');const value=await window.dsh.extensionRequest('clientRead',{...pin,path});if(item.closed)throw Error('CLIENT_CLOSED');return Uint8Array.from(atob(value.data),c=>c.charCodeAt(0))}
  const assets=Object.freeze({async text(path){return new TextDecoder().decode(await read(path))},async url(path,type='application/octet-stream'){const value=await read(path),url=URL.createObjectURL(new Blob([value],{type}));item.urls.add(url);return url},async style(path){const text=await assets.text(path),style=document.createElement('style');style.textContent=text;document.head.append(style);item.nodes.add(style)}})
  const connection=Object.freeze({async call(method,input){if(item.closed)throw Error('CLIENT_CLOSED');const value=await window.dsh.extensionRequest('clientCall',{...pin,method,input});if(item.closed)throw Error('CLIENT_CLOSED');return value},
   /* 宿主推送（plugin:client-event）按插件 id 分发到这里；返回解绑函数。 */
   onEvent(callback){if(item.closed)throw Error('CLIENT_CLOSED');if(typeof callback!=='function')throw Error('CLIENT_EVENT_HANDLER_INVALID');item.eventHandlers.add(callback);return()=>item.eventHandlers.delete(callback)}})
  try{
   const source=await window.dsh.extensionRequest('clientSource',pin),script=document.createElement('script');script.src=source.url;script.integrity=source.integrity;item.nodes.add(script)
   await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('CLIENT_SCRIPT_TIMEOUT')),15000);script.onload=()=>{clearTimeout(timer);resolve()};script.onerror=()=>{clearTimeout(timer);reject(Error('CLIENT_SCRIPT_FAILED'))};document.head.append(script)})
   const plugin=modules.get(record.id);if(!plugin)throw Error('CLIENT_FACTORY_REQUIRED: AgentClientModules.define')
   const session=Object.freeze({current(){try{const value=sessionProvider&&sessionProvider();return{id:String(value&&value.id||''),estimatedTokens:Number.isFinite(Number(value&&value.estimatedTokens))?Number(value&&value.estimatedTokens):null}}catch(_){return{id:'',estimatedTokens:null}}}})
   item.fiber=ctx.plugin({name:record.id,inject:plugin.inject||[],apply:ctx=>plugin.apply(ctx,Object.freeze({connection,assets,dialogs:window.appDialogs,session}))});await settle()
   if(FiberState[item.fiber.state].toLowerCase()!=='active')throw Error('CLIENT_PLUGIN_NOT_ACTIVE')
   failures.delete(record.id)
  }catch(e){await stop(record.id);failures.set(record.id,{digest:record.digest,error:e.message});throw e}
 }
 async function sync(packages){await settle();const desired=new Map(packages.filter(p=>p.active&&p.client).map(p=>[p.id,p]));for(const[id,item]of [...instances])if(!desired.has(id)||desired.get(id).digest!==item.record.digest)await stop(id);for(const id of [...failures.keys()])if(!desired.has(id))failures.delete(id);for(const record of desired.values())if(!instances.has(record.id)&&failures.get(record.id)?.digest!==record.digest)try{await load(record)}catch(e){console.error('插件界面加载失败：'+record.id,e.message)}}
 window.clientPlugins=Object.freeze({setSessionProvider(fn){sessionProvider=typeof fn==='function'?fn:null},sync(packages){const result=chain.then(()=>sync(packages));chain=result.catch(()=>{});return result},clientEvent(id,payload){const item=instances.get(id);if(!item||item.closed)return;for(const handler of [...item.eventHandlers]){try{handler(payload)}catch(_){}}},status(id){return failures.get(id)?.error||(instances.has(id)?'active':'')},async dispose(){await chain;for(const id of [...instances.keys()])await stop(id);await ctx.dispose()}})
})()
