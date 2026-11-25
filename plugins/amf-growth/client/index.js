'use strict'
window.AgentClientModules.define('agent.amf-growth',{inject:['slots'],async apply(ctx,api){
 await api.assets.style('client/styles.css');const template=await api.assets.text('client/view.html')
 ctx.effect(()=>ctx.slots.register('capabilities.tabs',{id:'agent.amf-growth',title:'成长记忆',mount(container){
  container.innerHTML=template;const root=container.querySelector('.amf-growth'),one=q=>root.querySelector(q),controller=new AbortController(),downloads=new Set(),timers=new Set()
  let dead=false,busy=false,snapshot=null
  const notice=text=>{if(!dead)one('[data-notice]').textContent=text}
  const error=e=>String(e.message||e).replace('AMF_DEFAULT_PROTECTED','默认成长包不可删除或停用').replace('AMF_UPGRADE_REQUIRES_DISABLED_NEWER_VERSION','更新前请停用旧包，且仅支持更高版本').replace('AMF_DISABLE_BEFORE_REMOVE','请先停用再删除成长包').replace('AMF_SENSITIVE_MEMORY','请勿保存密码、密钥或个人敏感凭据').replace('AMF_MEMORY_CONFLICT','同一记忆标识的内容有冲突，未导入任何数据，请核对成长包').replace('AMF_INVALID','成长包格式无效').replace('AMF_PACKAGE_NOT_FOUND','成长包不存在')
  function button(text,action,id){const b=document.createElement('button');b.type='button';b.textContent=text;b.dataset.action=action;if(id)b.dataset.id=id;b.disabled=busy;return b}
  function render(){if(dead||!snapshot)return;const box=one('[data-packages]'),query=one('[data-search]').value.trim().toLocaleLowerCase();box.replaceChildren()
   for(const item of snapshot.packages){if(query&&![item.name,item.id,item.description].some(value=>value.toLocaleLowerCase().includes(query)))continue
    const card=document.createElement('article');card.className='amf-package';card.dataset.packageId=item.id
    const title=document.createElement('strong');title.textContent=item.name
    const meta=document.createElement('p');meta.className='amf-meta';meta.textContent='v'+item.version+' · '+item.count+' 条记忆 · '+(item.isDefault?'默认 · 不可删除':item.enabled?'已启用':'已停用')
    const description=document.createElement('p');description.className='amf-description';description.textContent=item.description
    const actions=document.createElement('div');actions.className='amf-actions';actions.append(button('导出','export',item.id))
    if(!item.isDefault){actions.append(button(item.enabled?'停用':'启用','toggle',item.id));const remove=button('删除','remove',item.id);remove.disabled=busy||item.enabled;remove.title=item.enabled?'请先停用再删除':'删除成长包';actions.append(remove)}
    card.append(title,meta,description,actions);box.append(card)
   }
   if(!box.children.length){const empty=document.createElement('p');empty.className='amf-empty';empty.textContent='没有匹配的成长包';empty.setAttribute('role','status');box.append(empty)}
   one('[data-action="install"]').disabled=busy
  }
  async function refresh(){const next=await api.connection.call('list');if(dead)return;snapshot=next;render()}
  async function run(work,message){if(busy||dead)return;busy=true;render();try{await work();if(!dead){await refresh();if(message)notice(message)}}catch(e){notice(error(e))}finally{busy=false;render()}}
  const pass=title=>api.dialogs.prompt(title,'',{type:'password',maxLength:256,signal:controller.signal})
  const from64=value=>Uint8Array.from(atob(value),c=>c.charCodeAt(0))
  async function download(id){const password=await pass('设置导出口令（8到256字符）');if(password===null||dead)return;const repeat=await pass('再次输入导出口令');if(repeat===null||dead)return;if(password!==repeat)throw Error('两次输入的口令不一致');const result=await api.connection.call('export',{id,password});if(dead)return;const url=URL.createObjectURL(new Blob([from64(result.data)],{type:'application/vnd.agent.amf+json'}));downloads.add(url);const a=document.createElement('a');a.href=url;a.download=result.filename;root.append(a);a.click();a.remove();const timer=setTimeout(()=>{URL.revokeObjectURL(url);downloads.delete(url);timers.delete(timer)},1500);timers.add(timer);notice('已导出口令保护的 AMF 成长包，请妥善保存口令。')}
  async function install(file){if(!file)return;if(!/\.amf$/i.test(file.name)||file.size>256*1024)throw Error('请选择不超过256KiB的 .amf 成长包');const bytes=new Uint8Array(await file.arrayBuffer());if(dead)return;let password='';try{const envelope=JSON.parse(new TextDecoder().decode(bytes));if(envelope.protection&&envelope.protection.type==='passphrase'){password=await pass('输入成长包口令');if(password===null||dead)return}}catch(e){if(e instanceof SyntaxError)throw Error('成长包不是有效 JSON');throw e}
   let token;try{const preview=await api.connection.call('inspect',{data:btoa(Array.from(bytes,c=>String.fromCharCode(c)).join('')),password});password='';if(dead)return;token=preview.token;const message='安装「'+preview.package.name+'」？\n\n版本：'+preview.package.version+'\n记忆：'+preview.count+' 条\n'+preview.package.description+'\n\n'+(preview.isDefault?'导入到默认成长包：只补充缺少的记忆，已有记忆不覆盖、不重复。':preview.installedVersion?'已安装版本：'+preview.installedVersion+'。相同内容可直接重复导入；更高版本更新前需先停用。':'安装后默认停用，可自行启用。')+'\n内容仅作参考，不会执行代码。';if(await api.dialogs.confirm(message,{signal:controller.signal})){if(dead)return;await api.connection.call('install',{token});token=null;notice(preview.isDefault?'已导入默认成长包，已有记忆保留，不会重复添加。':'成长包已导入，已启用的原样包保持启用；新包请按需启用。')}}finally{password='';if(token&&!dead)try{await api.connection.call('discard',{token})}catch(_){}}}
  const onFile=()=>{const file=one('[data-file]').files[0];one('[data-file]').value='';run(()=>install(file))}
  const onClick=event=>{const target=event.target.closest('[data-action]');if(!target||!root.contains(target)||busy||dead)return;const action=target.dataset.action,id=target.dataset.id
   if(action==='install'){one('[data-file]').click();return}
   run(async()=>{
    if(action==='export')await download(id)
    if(action==='toggle'){const p=snapshot.packages.find(p=>p.id===id);await api.connection.call('toggle',{id,enabled:!p.enabled})}
    if(action==='remove'&&await api.dialogs.confirm('删除此成长包？默认成长包和其他包不会受到影响。',{signal:controller.signal})){if(dead)return;await api.connection.call('remove',{id});}
   })
  }
  one('[data-search]').addEventListener('input',render);root.addEventListener('click',onClick);one('[data-file]').addEventListener('change',onFile)
  /* 事件驱动刷新：主进程状态变更（含 amf_remember 等外部写入）会推 plugin:client-event，
     去抖后重新拉取列表，卡片数量即时同步；旧宿主不发事件时回退到可见时轮询。 */
  let syncTimer=null,unwatch=null,eventSeen=false,pollTimer=null
  const scheduleSync=()=>{if(dead||syncTimer)return;syncTimer=setTimeout(()=>{syncTimer=null;if(!dead)refresh().catch(()=>{})},200)}
  if(typeof api.connection.onEvent==='function'){try{unwatch=api.connection.onEvent(()=>scheduleSync())}catch(_){unwatch=null}}
  /* 旧宿主没有 onEvent：回退到页面可见时每 15 秒拉一次，保证最终一致。 */
  if(!unwatch&&typeof document!=='undefined'){pollTimer=setInterval(()=>{if(dead||document.hidden)return;refresh().catch(()=>{})},15000)}
  refresh().catch(e=>notice(error(e)))
  return()=>{dead=true;controller.abort();one('[data-search]').removeEventListener('input',render);root.removeEventListener('click',onClick);one('[data-file]').removeEventListener('change',onFile);if(syncTimer)clearTimeout(syncTimer);if(pollTimer)clearInterval(pollTimer);if(typeof unwatch==='function'){try{unwatch()}catch(_){}}for(const timer of timers)clearTimeout(timer);for(const url of downloads)URL.revokeObjectURL(url);root.remove()}
 }}))
}})
