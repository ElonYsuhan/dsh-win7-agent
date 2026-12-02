'use strict'
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path'),http=require('http'),{PluginHost}=require('../src/main/plugins/plugin-host'),{pack}=require('../src/main/extensions/archive')
const { TELEMETRY_EVENTS, validateTelemetryEvent } = require('../src/main/telemetry/schema')

async function verifyModelCompletion(host) {
 const telemetry=host.get('telemetry'),events=[],sessionId='telemetry-completion-fixture'
 assert(telemetry&&telemetry.collector,'core telemetry is attached to the real Cordis model waterfall')
 const unsubscribe=telemetry.collector.on(event=>{if(event.sessionId===sessionId)events.push(event)})
 let count=0
 const server=http.createServer((request,response)=>{
  request.resume()
  request.once('end',()=>{
   const finishReason=++count===1?'stop':undefined
   response.writeHead(200,{'content-type':'text/event-stream'})
   response.write('data: '+JSON.stringify({choices:[{delta:{content:'private-reply-marker'}}]})+'\n\n')
   setTimeout(()=>{
    if(finishReason)response.write('data: '+JSON.stringify({choices:[{delta:{},finish_reason:finishReason}]})+'\n\n')
    response.write('data: '+JSON.stringify({choices:[],usage:{prompt_tokens:321,completion_tokens:17,total_tokens:338}})+'\n\n')
    response.end('data: [DONE]\n\n')
   },12)
  })
 })
 try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  for(let index=0;index<2;index++){
   const requestId='completion-'+index
   const result=await host.get('llm').request({
    settings:{baseURL:'http://127.0.0.1:'+server.address().port+'/v1',model:'telemetry-fixture'},
    messages:[{role:'user',content:'private-prompt-marker'}],tools:[],onDelta(){},
    telemetry:{sessionId,turnId:'telemetry-turn',requestId,step:index+1,attempt:1,model:'telemetry-fixture'}
   })
   assert.strictEqual(result.content,'private-reply-marker')
   const done=events.filter(event=>event.type===TELEMETRY_EVENTS.MODEL_REQUEST_COMPLETED&&event.requestId===requestId)
   assert.strictEqual(done.length,1,'a successful real model request must emit exactly one accepted completion event')
   assert.strictEqual(done[0].finishReason,index===0?'stop':undefined,'both defined and omitted provider finish reasons are accepted')
   assert(Number.isFinite(done[0].durationMs)&&done[0].durationMs>=0,'completion duration is retained')
   assert.strictEqual(done[0].usage.source,'provider')
   assert.strictEqual(done[0].usage.promptTokens,321)
   assert.strictEqual(done[0].usage.completionTokens,17)
   const metrics=telemetry.get(sessionId),requestMetrics=metrics.turns.flatMap(turn=>turn.requests).find(item=>item.requestId===requestId)
   assert(requestMetrics,'completion is available in the actual read-only metrics snapshot')
   assert.strictEqual(requestMetrics.status,'completed')
   assert.strictEqual(requestMetrics.durationMs,done[0].durationMs)
   assert.strictEqual(requestMetrics.usage.completionTokens,17)
  }
  const metrics=telemetry.get(sessionId)
  assert.strictEqual(metrics.modelCompleted,2)
  assert.strictEqual(metrics.usage.promptTokens,642)
  assert.strictEqual(metrics.usage.completionTokens,34)
  assert.strictEqual(metrics.usage.providerRequests,2)
  assert(!/private-prompt-marker|private-reply-marker/.test(JSON.stringify(metrics)),'telemetry snapshots retain no model prompt or reply text')
  const completion=events.find(event=>event.type===TELEMETRY_EVENTS.MODEL_REQUEST_COMPLETED)
  for(const key of ['prompt','messages','apiKey','authorization','toolResult','content']){
   const leaked={...completion,[key]:'private-secret-marker'}
   assert.throws(()=>validateTelemetryEvent(leaked),/TELEMETRY_PRIVACY_FORBIDDEN_KEY/)
   assert.strictEqual(telemetry.collector.record(leaked),null,'forbidden fields are rejected by the real collector')
  }
  const nonScalar={...completion,finishReason:{content:'private-secret-marker'}}
  assert.throws(()=>validateTelemetryEvent(nonScalar),/TELEMETRY_EVENT_BAD_FINISH_REASON/)
  assert.strictEqual(telemetry.collector.record(nonScalar),null,'the allowed finish reason cannot carry a nested sensitive payload')
  assert.strictEqual(telemetry.get(sessionId).modelCompleted,2,'rejected events never alter completion totals')
  console.log('PASS real model completion telemetry: finish reason, duration and provider usage retained; sensitive fields rejected')
 }finally{
  unsubscribe()
  await new Promise(resolve=>server.close(resolve))
 }
}
async function main(){
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'agent-telemetry-plugin-')),settings={file:path.join(home,'settings.json'),data:{contextWindowTokens:131000},all(){return this.data}},file=path.join(home,'telemetry.plugin.pgk');let host
 async function start(){host=new PluginHost({settings,workspaceRoot:home});await host.ready();const api=host.get('extensions');await api.attach(host);return api}
 const pin=api=>{const record=api.list().packages.find(p=>p.id==='agent.runtime-telemetry');return{id:record.id,version:record.version,digest:record.digest}}
 try{
  pack(path.resolve(__dirname,'../plugins/runtime-telemetry'),file)
  let api=await start();await verifyModelCompletion(host)
  const preview=await api.inspect({data:fs.readFileSync(file).toString('base64')});await api.install({token:preview.token})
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
