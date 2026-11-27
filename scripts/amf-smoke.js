'use strict'
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path'),crypto=require('crypto')
const {PluginHost}=require('../src/main/plugins/plugin-host'),{pack}=require('../src/main/extensions/archive'),codec=require('../plugins/amf-growth/codec.cjs'),P=require('../plugins/amf-growth/protocol.cjs')
const sha=bytes=>crypto.createHash('sha256').update(bytes).digest('hex')
const { extensionPolicy, sessionExtensions } = require('../src/main/service/sageflow-extensions')
const sample=version=>({package:{id:'example.writing',name:'写作经验',version:version||'1.0.0',description:'测试公开成长包'},memories:[{id:'concise',kind:'preference',content:'先给出结论，再说明原因。',confidence:1}]})
async function main(){
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'agent-amf-')),settings={file:path.join(home,'settings.json'),data:{},all(){return this.data}},file=path.join(home,'growth.plugin.pgk'),repoRoot=path.join(home,'plugin-data/agent.amf-growth');let host
 const fallback={async protect(bytes){return{scheme:'test-only',data:bytes.toString('base64')}},async unprotect(raw){if(raw.scheme!=='test-only')throw Error('TEST_WRAPPER_INVALID');return Buffer.from(raw.data,'base64')}}
 async function start(broken=false){const options={settings,workspaceRoot:home};if(process.platform!=='win32')options.secretProtection=fallback;if(broken)options.secretProtection={async protect(){throw Error('SYSTEM_CREDENTIALS_UNAVAILABLE')},async unprotect(){throw Error('SYSTEM_CREDENTIALS_UNAVAILABLE')}};host=new PluginHost(options);await host.ready();const api=host.get('extensions');await api.attach(host);return api}
 async function invoke(api,method,input={}){const record=api.list().packages.find(p=>p.id==='agent.amf-growth');return api.clientCall({id:record.id,version:record.version,digest:record.digest,method,input})}
 async function importData(api,payload){const preview=await invoke(api,'inspect',{data:codec.plain(payload).toString('base64')});return invoke(api,'install',{token:preview.token})}
 try{
  const plain=codec.plain(sample());assert.deepStrictEqual(await codec.decode(plain),sample());assert.strictEqual(P.canonical({b:1,a:2}),'{"a":2,"b":1}')
  const protectedBytes=await codec.encode(sample(),'example-passphrase');assert(!protectedBytes.includes(Buffer.from('先给出结论')));assert.deepStrictEqual(await codec.decode(protectedBytes,'example-passphrase'),sample());await assert.rejects(codec.decode(protectedBytes,'wrong-password'),/DECRYPT_FAILED/)
  const altered=JSON.parse(plain);altered.payload.memories[0].content='changed';await assert.rejects(codec.decode(Buffer.from(JSON.stringify(altered))),/SHA256/)
  const badKdf=JSON.parse(protectedBytes);badKdf.protection.N=1073741824;await assert.rejects(codec.decode(Buffer.from(JSON.stringify(badKdf)),'example-passphrase'),/protection/)
  assert.throws(()=>codec.plain({...sample(),memories:[sample().memories[0],sample().memories[0]]}),/duplicate/);assert.throws(()=>codec.plain({...sample(),script:'bad'}),/fields/);await assert.rejects(codec.decode(Buffer.alloc(P.MAX_BYTES+1)),/large/)
  pack(path.resolve(__dirname,'../plugins/amf-growth'),file);let api=await start();const preview=await api.inspect({data:fs.readFileSync(file).toString('base64')});assert(!host.get('amfGrowth'));await api.install({token:preview.token});assert(!host.get('amfGrowth'));await api.enable({id:'agent.amf-growth',enabled:true})
  let state=await invoke(api,'list');assert.strictEqual(state.packages.length,1);const id=state.packages[0].id;assert(state.packages[0].isDefault&&state.packages[0].enabled)
  const index=path.join(repoRoot,'index.agm'),before=sha(fs.readFileSync(index));await assert.rejects(invoke(api,'remove',{id}),/DEFAULT_PROTECTED/);await assert.rejects(invoke(api,'toggle',{id,enabled:false}),/DEFAULT_PROTECTED/);assert.strictEqual(sha(fs.readFileSync(index)),before)
  await assert.rejects(invoke(api,'remember',{content:'客户端不可写入'}),/FORBIDDEN/);await host.get('amfGrowth').remember({content:'回顾时先看里程碑。',kind:'experience'});await assert.rejects(host.get('amfGrowth').remember({content:'API key should not be stored'}),/SENSITIVE/);const metadata=await invoke(api,'list',{id,offset:0});assert(!('selected' in metadata));assert(!JSON.stringify(metadata).includes('里程碑'));assert(metadata.packages.every(p=>!('memories' in p)))
  assert.strictEqual(host.getTool('amf_search').plugin,'agent.amf-growth');assert((await host.get('amfGrowth').search('里程碑')).items.length===1)
  const serviceExtensions = sessionExtensions(extensionPolicy(), host, () => undefined)
  assert.strictEqual(serviceExtensions.permits(host.getTool('amf_search')), true)
  assert.strictEqual(serviceExtensions.permits(host.getTool('memory_search')), false)
  const agent = { serviceBinding: { id: 'fixture' }, serviceExtensions, serviceToolPolicy: serviceExtensions.permits }
  assert.match(await host.executeTool('amf_search', { query: '里程碑' }, { agent, settings: {} }), /里程碑/)
  assert.match(await host.executeTool('memory_search', { query: '里程碑' }, { agent, settings: {} }), /^DENIED:/)
  const exported=await invoke(api,'export',{id,password:'portable-passphrase'});assert((await codec.decode(Buffer.from(exported.data,'base64'),'portable-passphrase')).memories.length===1);assert(!fs.readFileSync(index).includes(Buffer.from('里程碑')))
  const previews=await Promise.allSettled(Array.from({length:8},()=>invoke(api,'inspect',{data:protectedBytes.toString('base64'),password:'example-passphrase'})))
  assert.strictEqual(previews.filter(r=>r.status==='fulfilled').length,4)
  for(const result of previews){if(result.status==='fulfilled')await invoke(api,'discard',{token:result.value.token});else assert.match(result.reason.message,/PREVIEW_LIMIT/)}
  const ownBefore=sha(fs.readFileSync(index)),own=await invoke(api,'inspect',{data:exported.data,password:'portable-passphrase'});assert(own.isDefault);await invoke(api,'install',{token:own.token});assert.strictEqual(sha(fs.readFileSync(index)),ownBefore)
  await host.get('amfGrowth').remember({content:'新记忆不会被旧备份清空。',kind:'fact'})
  const oldBackup=await invoke(api,'inspect',{data:exported.data,password:'portable-passphrase'}),newerIndex=sha(fs.readFileSync(index));await invoke(api,'install',{token:oldBackup.token});assert.strictEqual(sha(fs.readFileSync(index)),newerIndex)
  const restorePayload=await codec.decode(Buffer.from(exported.data,'base64'),'portable-passphrase');restorePayload.package.name='备份名称不能覆盖默认名称';restorePayload.memories.push({id:'restored-entry',kind:'experience',content:'补回备份中缺少的复盘经验。',confidence:1})
  const restore=await invoke(api,'inspect',{data:(await codec.encode(restorePayload,'restore-passphrase')).toString('base64'),password:'restore-passphrase'});await invoke(api,'install',{token:restore.token});let restored=(await invoke(api,'list')).packages.find(p=>p.isDefault);assert.strictEqual(restored.id,id);assert.strictEqual(restored.name,'默认成长包');assert.strictEqual(restored.count,3);assert(restored.enabled)
  const saved=sha(fs.readFileSync(index));await importData(api,restorePayload);assert.strictEqual(sha(fs.readFileSync(index)),saved)
  const conflict=JSON.parse(JSON.stringify(restorePayload));conflict.memories.unshift({id:'must-not-partially-import',kind:'fact',content:'事务失败时不能写入',confidence:1});conflict.memories[1].content='冲突内容不可覆盖原记忆';await assert.rejects(importData(api,conflict),/MEMORY_CONFLICT/);assert.strictEqual(sha(fs.readFileSync(index)),saved)
  const oversized={package:restorePayload.package,memories:Array.from({length:500},(_,i)=>({id:'extra-'+i,kind:'fact',content:'容量校验',confidence:1}))};await assert.rejects(importData(api,oversized),/AMF_INVALID/);assert.strictEqual(sha(fs.readFileSync(index)),saved)
  const {Repository:PeerRepository}=require('../plugins/amf-growth/repository.cjs'),peer=new PeerRepository(path.join(home,'peer'),host.get('secretProtection'));await peer.open()
  try{await peer.remember({content:'别人分享的成长经验。',kind:'experience'});const peerId=peer.list().packages[0].id,peerExport=await codec.encode(peer.get(peerId),'peer-passphrase'),preview=await invoke(api,'inspect',{data:peerExport.toString('base64'),password:'peer-passphrase'});assert(!preview.isDefault);await invoke(api,'install',{token:preview.token});assert(!(await invoke(api,'list')).packages.find(p=>p.id===peerId).enabled);await invoke(api,'toggle',{id:peerId,enabled:true});assert.strictEqual((await host.get('amfGrowth').search('别人分享')).items.length,1);const beforePeer=sha(fs.readFileSync(index)),localExport=await invoke(api,'export',{id:peerId,password:'another-passphrase'}),again=await invoke(api,'inspect',{data:localExport.data,password:'another-passphrase'});await invoke(api,'install',{token:again.token});assert.strictEqual(sha(fs.readFileSync(index)),beforePeer);assert((await invoke(api,'list')).packages.find(p=>p.id===peerId).enabled)}finally{await peer.close()}
  await importData(api,sample());state=await invoke(api,'list');assert(!state.packages.find(p=>p.id==='example.writing').enabled);assert(!(await host.get('amfGrowth').search('结论')).items.length)
  await invoke(api,'toggle',{id:'example.writing',enabled:true});assert((await host.get('amfGrowth').search('结论')).items.length===1);await assert.rejects(invoke(api,'remove',{id:'example.writing'}),/DISABLE/);await assert.rejects(importData(api,sample('1.1.0')),/UPGRADE/)
  await invoke(api,'toggle',{id:'example.writing',enabled:false});await importData(api,sample('1.1.0'));await assert.rejects(importData(api,sample()),/UPGRADE/)
  await host.dispose();api=await start();state=await invoke(api,'list');assert(state.packages.find(p=>p.id===id).isDefault);assert.strictEqual(state.packages.find(p=>p.isDefault).count,3)
  const encrypted=sha(fs.readFileSync(index));await api.enable({id:'agent.amf-growth',enabled:false});assert(!host.getTool('amf_search'));assert(!host.get('amfGrowth'));await api.remove({id:'agent.amf-growth'});assert.strictEqual(sha(fs.readFileSync(index)),encrypted)
  const recheck=await api.inspect({data:fs.readFileSync(file).toString('base64')});await api.install({token:recheck.token});await api.enable({id:'agent.amf-growth',enabled:true});assert((await invoke(api,'list')).packages.some(p=>p.id===id&&p.isDefault))
  await api.enable({id:'agent.amf-growth',enabled:false});await host.dispose();api=await start(true);await assert.rejects(api.enable({id:'agent.amf-growth',enabled:true}),/未激活|SYSTEM_CREDENTIALS/);assert.strictEqual(sha(fs.readFileSync(index)),encrypted)
  await host.dispose();api=await start();await api.enable({id:'agent.amf-growth',enabled:true});assert((await invoke(api,'list')).packages.find(p=>p.isDefault).count===3)
  const remember = (input, settings) => host.executeTool('amf_remember',input,{settings})
  const search = query => host.executeTool('amf_search',{query})
  const growth = host.get('amfGrowth')
  const topic = 'reply length'
  const previous = { topic, kind: 'preference', content: 'Prefer long answers.' }
  const correction = { ...previous, topic: ' Reply  Length ', content: 'Prefer concise answers.' }
  assert.match(await remember(previous,{permissionMode:'readonly'}),/^DENIED:/)
  assert.deepStrictEqual(JSON.parse(await remember(previous)),{ok:true})
  const beforeCorrection = await codec.decode(Buffer.from((await invoke(api,'export',{id,password:'growth-passphrase'})).data,'base64'),'growth-passphrase')
  await remember(correction)
  const currentRevision = (await growth.list()).revision
  await remember(correction)
  assert.strictEqual((await growth.list()).revision,currentRevision)
  await importData(api,beforeCorrection)
  assert.strictEqual((await growth.list()).revision,currentRevision)
  assert.deepStrictEqual(JSON.parse(await search(topic)).items.map(item=>item.content),[correction.content])
  assert.strictEqual((await growth.search('long answers')).items.length,0)
  const withHistory = await codec.decode(Buffer.from((await invoke(api,'export',{id,password:'growth-passphrase'})).data,'base64'),'growth-passphrase')
  assert(withHistory.memories.some(memory=>memory.content===previous.content))
  assert(withHistory.memories.some(memory=>memory.content===correction.content))
  await host.dispose()
  api=await start()
  await api.enable({id:'agent.amf-growth',enabled:true})
  assert.deepStrictEqual((await host.get('amfGrowth').search(topic)).items.map(item=>item.content),[correction.content])
  const {Repository}=require('../plugins/amf-growth/repository.cjs');const locked=new Repository(home,fallback);await assert.rejects(locked.open(),/LOCKED/)
  // Verify failure atomicity on a separate store; the simulated wrapper is only a test fixture.
  const repo=new Repository(path.join(home,'atomic'),fallback);await repo.open();const atomicIndex=path.join(repo.root,'index.agm'),old=sha(fs.readFileSync(atomicIndex)),atomic=repo.atomic;repo.atomic=()=>{throw Error('SIMULATED_WRITE_FAILURE')};await assert.rejects(repo.remember({content:'故障写入不可见'}),/WRITE_FAILURE/);assert.strictEqual(sha(fs.readFileSync(atomicIndex)),old);assert.strictEqual(repo.list().packages.find(p=>p.isDefault).count,0);repo.atomic=atomic;await repo.close()
  const keyFile=path.join(repo.root,'key.json'),wrapped=fs.readFileSync(keyFile);fs.unlinkSync(keyFile)
  await assert.rejects(new Repository(path.join(home,'atomic'),fallback).open(),/KEY_MISSING/)
  assert(!fs.existsSync(keyFile));assert.strictEqual(sha(fs.readFileSync(atomicIndex)),old);fs.writeFileSync(keyFile,wrapped)
  const recovered=new Repository(path.join(home,'atomic'),fallback);await recovered.open();assert.strictEqual(recovered.list().packages.find(p=>p.isDefault).count,0);await recovered.close()

  console.log('AMF passed: strict plain/encrypted protocol; real Cordis .plugin.pgk install/enable/restart; default protection; metadata-only client without memory content or client writes; import/upgrade/toggle/search; topic correction/deduplication/backup/restart; portable export; own default safe/idempotent restore, conflict/overflow atomicity and other-owner encrypted roundtrip; no plaintext store; write-failure atomicity; uninstall preservation; credentials-unavailable refusal; '+(process.platform==='win32'?'actual current-user DPAPI':'test-only protection fixture')+'. Node '+process.versions.node)
 }finally{if(host)await host.dispose();fs.rmSync(home,{recursive:true,force:true})}
}
main().catch(e=>{console.error(e);process.exitCode=1})
