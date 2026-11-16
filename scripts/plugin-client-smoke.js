'use strict'
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path'),crypto=require('crypto')
const {PluginHost}=require('../src/main/plugins/plugin-host'),{writeZip}=require('../src/main/mcp/documents/zip'),{inspect}=require('../src/main/extensions/archive')
const C=require('../src/main/contracts/extensions'),sha=bytes=>crypto.createHash('sha256').update(bytes).digest('hex')
function bundle(version='1.0.0',change={}) {
 const files=new Map([
  ['index.cjs',Buffer.from(`module.exports={name:'test.client',cordis:true,apply(){},clientMethods:{echo:input=>({echo:input}),wait:(_,{signal})=>new Promise((resolve,reject)=>{if(signal.aborted)return reject(Error('ABORTED'));signal.addEventListener('abort',()=>reject(Error('ABORTED')),{once:true})})}}`)],
  ['client/index.js',Buffer.from("window.AgentClientModules.define('test.client',{inject:['slots'],apply(ctx){}})")],
  ['client/theme.css',Buffer.from('.test-view{color:var(--text)}')],
  ['private.txt',Buffer.from('not-public')]
 ])
 const manifest={formatVersion:1,publisher:'test',name:'client',displayName:'前端测试',description:'真实插件宿主契约回归',version,type:'plugin',engines:{extensionApi:1,node:'16',electron:'22',chromium:'108'},targets:['any'],entry:'index.cjs',client:{apiVersion:1,root:'client',entry:'client/index.js',methods:['echo','wait']},files:Object.fromEntries([...files].map(([name,bytes])=>[name,sha(bytes)])),...change}
 files.set('manifest.json',Buffer.from(JSON.stringify(manifest)));return writeZip(files)
}
async function main(){
 require('child_process').execFileSync(process.execPath,[path.join(__dirname,'build-client-runtime.js'),'--check'],{stdio:'inherit'})
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'agent-plugin-client-')),settings={file:path.join(home,'settings.json'),data:{},all(){return this.data}};let host
 async function start(){host=new PluginHost({settings,workspaceRoot:home});await host.ready();const api=host.get('extensions');await api.attach(host);return api}
 try{
  let api=await start(),bytes=bundle(),preview=await api.inspect({data:bytes.toString('base64')});await api.install({token:preview.token})
  let entry=api.list().packages[0],pin={id:entry.id,version:entry.version,digest:entry.digest}
  assert.throws(()=>api.clientRead({...pin,path:'client/index.js'}),/INACTIVE/)
  await api.enable({id:pin.id,enabled:true});entry=api.list().packages[0];assert(entry.active&&entry.client.apiVersion===1)
  assert(Buffer.from(api.clientRead({...pin,path:'client/index.js'}).data,'base64').toString().includes('AgentClientModules.define'))
  assert.throws(()=>api.clientRead({...pin,path:'index.cjs'}),/FORBIDDEN/)
  assert.throws(()=>api.clientRead({...pin,path:'private.txt'}),/FORBIDDEN/)
  assert.throws(()=>api.clientRead({...pin,path:'client/../index.cjs'}),/路径/)
  assert.throws(()=>api.clientRead({...pin,digest:'0'.repeat(64),path:'client/index.js'}),/STALE/)
  assert.deepStrictEqual(await api.clientCall({...pin,method:'echo',input:{text:'offline'}}),{echo:{text:'offline'}})
  await assert.rejects(api.clientCall({...pin,method:'constructor'}),/FORBIDDEN/)
  await assert.rejects(api.clientCall({...pin,method:'echo',input:'x'.repeat(1024*1024)}),/TOO_LARGE/)
  const record=JSON.parse(fs.readFileSync(path.join(home,'extensions/installed.json'))).packages[0]
  const target=path.join(home,'extensions/packages',record.directory,'client/index.js'),original=fs.readFileSync(target)
  fs.writeFileSync(target,'changed');assert.throws(()=>api.clientRead({...pin,path:'client/index.js'}),/TAMPERED/);fs.writeFileSync(target,original)
  const waiting=api.clientCall({...pin,method:'wait'});const cancelled=assert.rejects(waiting,/ABORTED/)
  await api.enable({id:pin.id,enabled:false});await cancelled
  await assert.rejects(api.clientCall({...pin,method:'echo'}),/INACTIVE/)
  await api.enable({id:pin.id,enabled:true});await host.dispose();api=await start()
  assert.deepStrictEqual(await api.clientCall({...pin,method:'echo',input:1}),{echo:1})
  await api.enable({id:pin.id,enabled:false});preview=await api.inspect({data:bundle('1.1.0').toString('base64')});await api.install({token:preview.token});await api.enable({id:pin.id,enabled:true})
  await assert.rejects(api.clientCall({...pin,method:'echo'}),/STALE/)
  await api.enable({id:pin.id,enabled:false});await api.remove({id:pin.id});assert.deepStrictEqual(api.list().packages,[])
  const raw=inspect(bytes).manifest
  for(const client of [{...raw.client,entry:'client/index.mjs'},{...raw.client,apiVersion:2},{...raw.client,entry:'index.cjs'},{...raw.client,root:'..'},{...raw.client,methods:['__proto__']},{...raw.client,methods:['echo','echo']}])assert.throws(()=>C.manifest({...raw,client}),/扩展包/)
  assert.throws(()=>C.manifest({...raw,type:'skill',entry:'SKILL.md'}),/扩展包/)
  console.log('Plugin client Host passed: actual Cordis package installation/enable; prebuilt browser factory archive; scoped verified resources; method and version gates; cancellation; restart; upgrade; removal. Node '+process.versions.node)
 } finally {if(host)await host.dispose();fs.rmSync(home,{recursive:true,force:true})}
}
main().catch(e=>{console.error(e);process.exitCode=1})
