'use strict'
;(function(){
 const {Context,FiberState}=window.AgentCordis,ctx=new Context(),definitions=new Map(),entries=new Map(),modules=new Map(),instances=new Map(),failures=new Map()
 let chain=Promise.resolve(),sessionProvider=null
 const slots={
  define(name,render){if(definitions.has(name))throw Error('CLIENT_SLOT_DUPLICATE');definitions.set(name,render);return async()=>{for(const item of [...entries.values()].filter(item=>item.slot===name))await item.dispose();definitions.delete(name)}},
  register(slot,item){const render=definitions.get(slot),key=slot+':'+item.id;if(!render||entries.has(key)||!/^[a-z][a-z0-9.-]{0,100}$/.test(item.id))throw Error('CLIENT_SLOT_INVALID');const cleanup=render(item),entry={slot,dispose:async()=>{if(entries.get(key)!==entry)return;entries.delete(key);await cleanup()}};entries.set(key,entry);return entry.dispose}
 }
 const previewProviders = new Map()
 const previewToken = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')

 function openPreviewFrame(container, data, transfer, signal, { notify, onDirectoryChange }) {
  if (signal.aborted) return
  const challenge = previewToken()
  const frame = document.createElement('iframe')
  frame.className = 'document-preview-frame'
  frame.title = '文档原件'
  frame.setAttribute('sandbox', 'allow-scripts')
  frame.referrerPolicy = 'no-referrer'
  const { port1, port2 } = new MessageChannel()
  const root = document.documentElement
  const syncTheme = () => port1.postMessage(root.dataset.theme === 'light' ? 'theme:light' : 'theme:dark')
  const themeObserver = new MutationObserver(syncTheme)
  let bootstrapped = false, sent = false, closing = false, onClosed
  const finish = () => { port1.close(); if (!bootstrapped) port2.close(); frame.remove() }
  const timeout = setTimeout(() => { if (!closing) notify('failed') }, 30000)
  frame.addEventListener('load', () => {
    if (signal.aborted) return
    bootstrapped = true
    frame.contentWindow.postMessage(challenge, '*', [port2])
  }, { once: true })
  port1.onmessage = ({ data: state }) => {
    if (state === 'closed') { onClosed?.(); return }
    if (closing || signal.aborted) return
    if (state === 'ready' && !sent) {
      sent = true
      syncTheme()
      themeObserver.observe(root, { attributes: true, attributeFilter: ['data-theme'] })
      port1.postMessage({ ...data, hostDirectory: typeof onDirectoryChange === 'function' }, transfer)
    }
    if (!sent) return
    if (state === 'directory:expanded' || state === 'directory:collapsed') onDirectoryChange?.(state === 'directory:expanded')
    if (state === 'painted' || state === 'failed') { clearTimeout(timeout); notify(state) }
  }
  frame.src = new URL('document-preview-frame.html#' + challenge, location.href).href
  container.append(frame)
  async function close() {
    if (closing) return
    closing = true
    themeObserver.disconnect()
    clearTimeout(timeout)
    if (bootstrapped && frame.isConnected) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 350)
        onClosed = () => { clearTimeout(timer); resolve() }
        port1.postMessage('close')
      })
    }
    finish()
  }
  return { close, toggleDirectory() {
    if (onDirectoryChange && sent && !closing) port1.postMessage('directory:toggle')
  } }
 }

 function mountDocument(container, options) {
  const provider = previewProviders.get(options.format)
  if (!provider || options.signal.aborted) return false
  const controller = new AbortController()
  const { signal } = controller
  let dispose, disposing, disposeFrame, toggleDirectory
  const stop = () => {
    if (disposing) return disposing
    disposing = Promise.resolve().then(async () => { try { await dispose?.() } finally { await disposeFrame } })
    controller.abort()
    options.signal.removeEventListener('abort', onAbort)
    provider.active.delete(stop)
    return disposing
  }
  const onAbort = () => { void stop().catch(error => console.error('文档预览清理失败', error)) }
  stop.unregister = async () => { await stop(); if (!options.signal.aborted) options.onUnavailable() }
  provider.active.add(stop)
  options.signal.addEventListener('abort', onAbort, { once: true })
  try {
    dispose = provider.mount(Object.freeze({
      format: options.format, signal,
      read: () => options.read(signal),
      paint: (data, transfer) => {
        const frame = openPreviewFrame(container, data, transfer, signal, options)
        if (frame) {
          toggleDirectory = frame.toggleDirectory
          signal.addEventListener('abort', () => { disposeFrame = frame.close() }, { once: true })
        }
      },
      fail: error => { if (!signal.aborted) options.notify('failed', error) },
    }))
  } catch (error) { options.notify('failed', error) }
  return { dispose: stop, toggleDirectory: () => toggleDirectory?.() }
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
 }))
 ctx.effect(() => ctx.slots.define('document.preview', item => {
  if (typeof item.mount !== 'function' || !Array.isArray(item.formats) || !item.formats.length ||
      item.formats.some(ext => !/^[a-z0-9]{1,12}$/.test(ext) || previewProviders.has(ext))) throw Error('CLIENT_PREVIEW_INVALID')
  const provider = { mount: item.mount, active: new Set() }
  for (const ext of item.formats) previewProviders.set(ext, provider)
  return async () => {
    for (const ext of item.formats) previewProviders.delete(ext)
    await Promise.all([...provider.active].map(stop => stop.unregister()))
  }
 }))}})
 async function settle(){let fibers;do{fibers=[...ctx.registry.values()].flatMap(runtime=>[...runtime.fibers]);await Promise.all(fibers.map(fiber=>fiber.await()))}while([...ctx.registry.values()].flatMap(runtime=>[...runtime.fibers]).some(fiber=>fiber.inertia||!fibers.includes(fiber)))}
 async function stop(id){const item=instances.get(id);if(!item)return;instances.delete(id);item.closed=true;try{if(item.fiber)await item.fiber.dispose()}finally{for(const node of item.nodes)node.remove();for(const url of item.urls)URL.revokeObjectURL(url);modules.delete(id)}}
 window.AgentClientModules=Object.freeze({define(id,plugin){if(!instances.has(id)||modules.has(id)||!plugin||typeof plugin.apply!=='function')throw Error('CLIENT_MODULE_INVALID');modules.set(id,plugin)}})
 async function load(record){
  const item={record,nodes:new Set(),urls:new Set(),closed:false,fiber:null,eventHandlers:new Set()};instances.set(record.id,item)
  const pin={id:record.id,version:record.version,digest:record.digest}
  async function read(path){
   if(item.closed)throw Error('CLIENT_CLOSED')
   const value=await window.dsh.extensionRequest('clientRead',{...pin,path})
   if(item.closed)throw Error('CLIENT_CLOSED')
   const decoded=atob(value.data),bytes=new Uint8Array(decoded.length)
   for(let i=0;i<decoded.length;i++)bytes[i]=decoded.charCodeAt(i)
   return bytes
  }
  const assets=Object.freeze({async bytes(path){return (await read(path)).buffer},async text(path){return new TextDecoder().decode(await read(path))},async url(path,type='application/octet-stream'){const value=await read(path),url=URL.createObjectURL(new Blob([value],{type}));item.urls.add(url);return url},async style(path){const text=await assets.text(path),style=document.createElement('style');style.textContent=text;document.head.append(style);item.nodes.add(style)}})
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
 window.clientPlugins=Object.freeze({mountDocument,setSessionProvider(fn){sessionProvider=typeof fn==='function'?fn:null},sync(packages){const result=chain.then(()=>sync(packages));chain=result.catch(()=>{});return result},clientEvent(id,payload){const item=instances.get(id);if(!item||item.closed)return;for(const handler of [...item.eventHandlers]){try{handler(payload)}catch(_){}}},status(id){return failures.get(id)?.error||(instances.has(id)?'active':'')},async dispose(){await chain;for(const id of [...instances.keys()])await stop(id);await ctx.dispose()}})
})()
