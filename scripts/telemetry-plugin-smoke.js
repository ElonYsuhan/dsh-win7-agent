'use strict'
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path'),{PluginHost}=require('../src/main/plugins/plugin-host'),{pack}=require('../src/main/extensions/archive')
async function main(){
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'agent-telemetry-plugin-')),settings={file:path.join(home,'settings.json'),data:{contextWindowTokens:131000},all(){return this.data}},file=path.join(home,'telemetry.plugin.pgk');let host
 async function start(){host=new PluginHost({settings,workspaceRoot:home});await host.ready();const api=host.get('extensions');await api.attach(host);return api}
 const pin=api=>{const record=api.list().packages.find(p=>p.id==='agent.runtime-telemetry');return{id:record.id,version:record.version,digest:record.digest}}
 try{
  pack(path.resolve(__dirname,'../plugins/runtime-telemetry'),file)
  let api=await start(),preview=await api.inspect({data:fs.readFileSync(file).toString('base64')});await api.install({token:preview.token})
  assert(!host.get('runtimeTelemetry'));await api.enable({id:'agent.runtime-telemetry',enabled:true})
  assert(host.get('runtimeTelemetry')&&typeof host.get('runtimeTelemetry').snapshot==='function','service provided only while enabled')
  const before=pin(api)
  await assert.rejects(api.clientCall({...before,method:'snapshot',input:{}}),/SESSION_REQUIRED/)
  const empty=await api.clientCall({...before,method:'snapshot',input:{sessionId:'unknown-session'}})
  assert.deepStrictEqual({sessionId:empty.sessionId,hasData:empty.hasData,limit:empty.limit},{sessionId:'unknown-session',hasData:false,limit:131000})
  await assert.rejects(api.clientCall({...before,method:'constructor'}),/FORBIDDEN/)
  await api.enable({id:'agent.runtime-telemetry',enabled:false});assert(!host.get('runtimeTelemetry'))
  await assert.rejects(api.clientCall({...before,method:'snapshot',input:{sessionId:'x'}}),/INACTIVE/)
  await api.enable({id:'agent.runtime-telemetry',enabled:true});await host.dispose();api=await start()
  assert(host.get('runtimeTelemetry'),'service restored after restart while enabled')
  await api.enable({id:'agent.runtime-telemetry',enabled:false});await api.remove({id:'agent.runtime-telemetry'});assert.deepStrictEqual(api.list().packages,[])
  console.log('Runtime telemetry plugin Host passed: real Cordis .plugin.pgk install/enable; session-scoped read-only snapshot; declared-method gate; service lifecycle on disable, restart and removal. Node '+process.versions.node)
 }finally{if(host)await host.dispose();fs.rmSync(home,{recursive:true,force:true})}
}
main().catch(error=>{console.error(error);process.exitCode=1})
