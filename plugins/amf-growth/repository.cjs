'use strict'
const fs=require('fs'),path=require('path'),crypto=require('crypto'),P=require('./protocol.cjs')
const { activeMemories, topicId, updateMemory } = require('./memory-update.cjs')
const uid=()=>crypto.randomBytes(16).toString('hex')
class Repository{
 constructor(home,protection){this.root=path.join(home,'plugin-data','agent.amf-growth');this.protection=protection;this.key=null;this.state=null;this.chain=Promise.resolve();this.closed=false;this.lockToken=uid();this.onCommitted=null}
 async open(){
  fs.mkdirSync(this.root,{recursive:true});this.lock=path.join(this.root,'owner.json')
  try{this.fd=fs.openSync(this.lock,'wx')}catch(e){if(e.code!=='EEXIST')throw e;const owner=JSON.parse(fs.readFileSync(this.lock,'utf8'));if(!Number.isSafeInteger(owner.pid)||owner.pid<1)throw Error('AMF_OWNER_INVALID');let alive=true;try{process.kill(owner.pid,0)}catch(e){if(e.code==='ESRCH')alive=false}if(alive)throw Error('AMF_OWNER_LOCKED');fs.unlinkSync(this.lock);this.fd=fs.openSync(this.lock,'wx')}
  fs.writeFileSync(this.fd,JSON.stringify({pid:process.pid,token:this.lockToken}));fs.fsyncSync(this.fd)
  try{
   const file=path.join(this.root,'key.json')
   if(fs.existsSync(file)){if(fs.statSync(file).size>16384)throw Error('AMF_KEY_INVALID');this.key=await this.protection.unprotect(JSON.parse(fs.readFileSync(file,'utf8')))}
   else{if(fs.existsSync(path.join(this.root,'index.agm')))throw Error('AMF_KEY_MISSING');this.key=crypto.randomBytes(32);const wrapped=await this.protection.protect(this.key);this.atomic(file,Buffer.from(JSON.stringify(wrapped)))}
   if(!Buffer.isBuffer(this.key)||this.key.length!==32)throw Error('AMF_KEY_INVALID')
   const index=path.join(this.root,'index.agm')
   if(fs.existsSync(index)){
    if(fs.statSync(index).size>32*1024*1024)throw Error('AMF_STORE_TOO_LARGE');const raw=JSON.parse(fs.readFileSync(index,'utf8'));P.fields(raw,['formatVersion','iv','tag','data']);if(raw.formatVersion!==1)throw Error('AMF_STORE_VERSION')
    const decipher=crypto.createDecipheriv('aes-256-gcm',this.key,Buffer.from(raw.iv,'base64'));decipher.setAuthTag(Buffer.from(raw.tag,'base64'));this.state=JSON.parse(Buffer.concat([decipher.update(Buffer.from(raw.data,'base64')),decipher.final()]).toString('utf8'));this.validate(this.state)
   }else{const id='personal.'+uid();this.commit({formatVersion:1,defaultId:id,revision:1,packages:[{enabled:true,payload:{package:{id,name:'默认成长包',version:'1.0.0',description:'个人成长记忆，默认提供且不可删除。'},memories:[]}}]})}
   return this
  }catch(e){await this.close();throw e}
 }
 validate(state){
  P.fields(state,['formatVersion','defaultId','revision','packages']);if(state.formatVersion!==1||!Number.isSafeInteger(state.revision)||state.revision<1||!Array.isArray(state.packages)||state.packages.length<1||state.packages.length>100)throw Error('AMF_STORE_INVALID')
  const ids=new Set();for(const record of state.packages){P.fields(record,['enabled','payload']);P.payload(record.payload);const id=record.payload.package.id;if(ids.has(id)||typeof record.enabled!=='boolean')throw Error('AMF_STORE_INVALID');ids.add(id)}
  if(!state.packages.some(r=>r.payload.package.id===state.defaultId&&r.enabled))throw Error('AMF_DEFAULT_INVALID')
 }
 atomic(file,bytes){const temp=file+'.'+this.lockToken+'.tmp';let fd;try{fd=fs.openSync(temp,'wx');fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;fs.renameSync(temp,file)}finally{if(fd!==undefined)fs.closeSync(fd);if(fs.existsSync(temp))fs.unlinkSync(temp)}}
 commit(state){this.validate(state);const bytes=Buffer.from(P.canonical(state));if(bytes.length>23*1024*1024)throw Error('AMF_STORE_TOO_LARGE');const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',this.key,iv),data=Buffer.concat([cipher.update(bytes),cipher.final()]);this.atomic(path.join(this.root,'index.agm'),Buffer.from(JSON.stringify({formatVersion:1,iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:data.toString('base64')})));this.state=state}
 run(work){const result=this.chain.then(()=>{if(this.closed)throw Error('AMF_CLOSED');return work()});this.chain=result.catch(()=>{});return result}
 change(work){return this.run(()=>{const next=JSON.parse(JSON.stringify(this.state));if(work(next)===false)return this.list();next.revision++;this.commit(next);const result=this.list();if(typeof this.onCommitted==='function'){try{this.onCommitted(result)}catch(e){}}return result})}
 list(){const state=this.state;return{packages:state.packages.map(r=>({...r.payload.package,enabled:r.enabled,isDefault:r.payload.package.id===state.defaultId,count:r.payload.memories.length})),protection:'system-credentials',revision:state.revision}}
 get(id){const record=this.state.packages.find(r=>r.payload.package.id===id);if(!record)throw Error('AMF_PACKAGE_NOT_FOUND');return JSON.parse(JSON.stringify(record.payload))}
 install(payload){const value=P.payload(payload);return this.change(state=>{
  const id=value.package.id,old=state.packages.find(r=>r.payload.package.id===id)
  if(id===state.defaultId){
   const existing=new Map(old.payload.memories.map(memory=>[memory.id,memory])),added=[]
   for(const memory of value.memories){const match=existing.get(memory.id);if(match){if(P.canonical(match)!==P.canonical(memory))throw Error('AMF_MEMORY_CONFLICT')}else added.push(memory)}
   if(!added.length)return false
   old.payload.memories.push(...added);return
  }
  if(old&&P.canonical(old.payload)===P.canonical(value))return false
  if(old&&(old.enabled||P.compare(value.package.version,old.payload.package.version)<=0))throw Error('AMF_UPGRADE_REQUIRES_DISABLED_NEWER_VERSION')
  state.packages=state.packages.filter(r=>r.payload.package.id!==id);state.packages.push({enabled:false,payload:value})
 })}

 toggle(id,enabled){if(typeof enabled!=='boolean')throw Error('AMF_INVALID: enabled');return this.change(state=>{if(id===state.defaultId)throw Error('AMF_DEFAULT_PROTECTED');const record=state.packages.find(r=>r.payload.package.id===id);if(!record)throw Error('AMF_PACKAGE_NOT_FOUND');record.enabled=enabled})}
 remove(id){return this.change(state=>{if(id===state.defaultId)throw Error('AMF_DEFAULT_PROTECTED');const record=state.packages.find(r=>r.payload.package.id===id);if(!record)throw Error('AMF_PACKAGE_NOT_FOUND');if(record.enabled)throw Error('AMF_DISABLE_BEFORE_REMOVE');state.packages=state.packages.filter(r=>r!==record)})}
 remember(input){return this.change(state=>{const content=P.text(input.content,4000).trim();if(/password|passwd|api[ _-]*key|access[ _-]*token|private[ _-]*key|密码|密钥|令牌|私钥|身份证|银行卡/i.test(content))throw Error('AMF_SENSITIVE_MEMORY');const kind=input.kind||'fact'
  const memories=state.packages.find(r=>r.payload.package.id===state.defaultId).payload.memories
  const id=updateMemory(memories,kind,content,input.topic)
  if(id===null)return false
  memories.push(P.memory({id,kind,content,confidence:1}))})}
 search(query,limit=8){
  const needle=P.text(query,500,true).trim().toLocaleLowerCase()
  const exactKeys=new Map()
  const max=Math.max(1,Math.min(50,Number(limit)||8))
  const matches=[]
  for(const record of this.state.packages){
   if(!record.enabled)continue
   const { topics, legacy }=activeMemories(record.payload.memories)
   const activeIds=new Set([...topics.values()].map(entry=>entry.memory.id))
   for(const memory of [...record.payload.memories].reverse()){
    const active=activeIds.has(memory.id)
    if(!active&&!legacy.has(memory))continue
    if(active&&needle&&Array.from(needle).length<=120&&!exactKeys.has(memory.kind))exactKeys.set(memory.kind,topicId(memory.kind,needle))
    const exactTopic=active&&exactKeys.has(memory.kind)&&memory.id.startsWith('amfu.'+exactKeys.get(memory.kind)+'.')
    if(!exactTopic&&needle&&!memory.content.toLocaleLowerCase().includes(needle))continue
    matches.push({score:(exactTopic?4:0)+(record.payload.package.id===this.state.defaultId?2:0)+(active?1:0),item:{...memory,packageId:record.payload.package.id,packageName:record.payload.package.name}})
   }
  }
  return {items:matches.sort((a,b)=>b.score-a.score).slice(0,max).map(match=>match.item)}
 }
 async close(){this.closed=true;await this.chain;if(this.key){this.key.fill(0);this.key=null}if(this.fd!==undefined){fs.closeSync(this.fd);this.fd=undefined;try{const owner=JSON.parse(fs.readFileSync(this.lock,'utf8'));if(owner.token===this.lockToken)fs.unlinkSync(this.lock)}catch(_){}}}
}
module.exports={Repository}
