'use strict'
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os'),http=require('http'),{spawn}=require('child_process')
const {BrowserDriver}=require('../src/main/agent/browser-driver'),{pack}=require('../src/main/extensions/archive')
const root=path.resolve(__dirname,'..'),sleep=ms=>new Promise(r=>setTimeout(r,ms))
async function wait(check,label){for(let i=0;i<260;i++){try{if(await check())return}catch(_){}await sleep(70)}throw Error('Timeout '+label)}
function request(method,url,data){return new Promise((resolve,reject)=>{const req=http.request(url,{method,headers:{'content-type':'application/json'}},res=>{let body='';res.on('data',c=>body+=c);res.on('end',()=>{try{const value=JSON.parse(body);if(res.statusCode>=400)throw Error(value.error);resolve(value)}catch(e){reject(e)}})});req.on('error',reject);req.end(data?JSON.stringify(data):undefined)})}
async function main(){
 const bundleIndex=process.argv.indexOf('--bundle'),bundle=bundleIndex>=0?path.resolve(process.argv[bundleIndex+1]):null,appRoot=bundle?path.join(bundle,'resources/app'):root
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'telemetry-browser-')),browser=new BrowserDriver(),binary=(bundle?path.join(bundle,'Agent.exe'):process.env.AGENT_BROWSER_EXECUTABLE)||path.join(root,'node_modules/electron/dist',fs.readFileSync(path.join(root,'node_modules/electron/path.txt'),'utf8').trim()),pkg=path.join(home,'telemetry.plugin.pgk');let child,base,logs=''
 async function stop(){if(child){child.kill();await wait(()=>child.exitCode!==null||child.signalCode!==null,'server exit');child=null}}
 async function start(){const probe=http.createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));const port=probe.address().port;await new Promise(r=>probe.close(r));base='http://127.0.0.1:'+port;child=spawn(binary,[path.join(appRoot,bundle?'service/index.js':'server/index.js')],{cwd:root,env:{...process.env,ELECTRON_RUN_AS_NODE:'1',AGENT_HOME:home,HOST:'127.0.0.1',PORT:String(port),PORT_MAX_ATTEMPTS:'0'},stdio:['ignore','pipe','pipe']});child.stdout.on('data',c=>logs+=c);child.stderr.on('data',c=>logs+=c);await wait(async()=>(await request('GET',base+'/api/health')).ok,'server ready')}
 const evaluate=code=>browser.evaluate(code,{awaitPromise:true})
 async function upload(data,name){await evaluate(`(()=>{const t=new DataTransfer(),bytes=Uint8Array.from(atob(${JSON.stringify(data)}),c=>c.charCodeAt(0));t.items.add(new File([bytes],${JSON.stringify(name)}));const f=document.querySelector('#extensionFile');f.files=t.files;f.dispatchEvent(new Event('change',{bubbles:true}));return true})()`)}
 async function confirmReady(){
  for(let i=0;i<40;i++){
   await evaluate("if(!window.__probe){window.__probe=window.appDialogs.confirm('就绪探测')} true")
   await evaluate('document.getElementById("confirmOk").click();true')
   const value=await evaluate("Promise.race([window.__probe.then(()=>'ok'),new Promise(r=>setTimeout(()=>r('wait'),120))])")
   if(value==='ok'){await evaluate('window.__probe=null;true');return}
   await sleep(120)
  }
  console.error('INIT STATE',await evaluate("({bubbles:Array.from(document.querySelectorAll('.bubble')).map(n=>n.textContent).slice(-4),status:(document.getElementById('statusLine')||{}).textContent,inited:typeof bindEvents,capSetup:!!document.querySelector('#capabilityCenter .capability-tabs')})"))
  throw Error('Confirm binding never ready')
 }
 async function confirmInstall(){for(let i=0;i<20;i++){await evaluate('document.getElementById("confirmOk").click();true');await sleep(150);if(await evaluate('document.getElementById("confirmModal").classList.contains("hidden")'))return}throw Error('Confirm click never resolved')}
 const enabled=()=>evaluate(`document.querySelector('[data-extension-id="agent.runtime-telemetry"] [role=switch]').click();true`)
 try{
  if(bundle){const device=await require('../src/main/licensing/device').deviceIdentity(),license=require('./license-authority/issuer').issue({requestText:JSON.stringify({version:1,product:'dsh-agent',deviceDigest:device.deviceDigest,platform:device.platform,arch:device.arch,name:device.name}),customer:'运行监控插件隔离验收',days:1});fs.mkdirSync(path.join(home,'licensing'));fs.writeFileSync(path.join(home,'licensing/state.json'),JSON.stringify({version:1,lastSeenAt:Date.now(),trial:null,license:license.text,sequences:{[license.claims.licenseId]:license.claims.sequence}}))}
  fs.writeFileSync(path.join(home,'settings.json'),JSON.stringify({workspacePath:home}));pack(path.join(root,'plugins/runtime-telemetry'),pkg)
  await start();await browser.launch(base,{electronPath:binary,userDataDir:path.join(home,'browser'),hidden:process.platform==='win32',width:1200,height:900,noSandbox:process.env.SMOKE_NO_SANDBOX==='1'})
  await wait(()=>evaluate('!!window.clientPlugins&&!!window.extensionUI&&!!state.settings'),'renderer ready');await confirmReady()
  assert(!await evaluate('!!document.getElementById("telemetryGroup")'),'host no longer renders telemetry UI itself')
  assert(!await evaluate('!!document.getElementById("contextUsage")'),'host context chip removed')
  await browser.click('#openCustomize');await upload(fs.readFileSync(pkg).toString('base64'),'telemetry.plugin.pgk')
  await wait(()=>evaluate('!document.getElementById("confirmModal").classList.contains("hidden")'),'install preview');await confirmInstall()
  await wait(()=>evaluate('!!document.querySelector("[data-extension-id=\\\"agent.runtime-telemetry\\\"]")'),'installed card')
  assert(!await evaluate('!!document.getElementById("telemetryGroup")'),'no UI before enable')
  await wait(()=>evaluate('!document.getElementById("extensionInstall").disabled'),'install complete');await enabled()
  await wait(()=>evaluate('!!document.getElementById("telemetryGroup")'),'pills rendered by plugin')
  assert.deepStrictEqual(await evaluate('Array.from(document.querySelectorAll("#telemetryGroup .tm-pill-label")).map(n=>n.textContent)'),['Token','TPS','Context'])
  assert(await evaluate('document.querySelector("#telemetryGroup .tm-pill-token .tm-pill-value").textContent==="\u2014"'))
  assert(await evaluate('!!document.querySelector(".composer-status-row .client-toolbar-slot #telemetryGroup")'),'mounted in its own status row')
  await browser.click('#closeCapabilities');await wait(()=>evaluate('document.getElementById("capabilityCenter").classList.contains("hidden")'),'capability center closed')
  await evaluate("state.sessions=[{id:'telemetry-smoke',projectId:state.settings.currentProjectId||'',messages:[{id:'m1',role:'user',content:'你好世界'}],createdAt:Date.now(),updatedAt:Date.now()}];state.currentSessionId='telemetry-smoke';true")
  await wait(()=>evaluate('!document.querySelector(".tm-usage").hidden&&document.querySelector(".tm-usage").textContent.startsWith("\u2248")'),'session estimate chip')
  {const text=await evaluate('document.querySelector(".tm-usage").textContent');assert(text.startsWith('≈')&&text.includes('k'),'estimate chip format')}
  const layoutIssues = await evaluate(`(() => {
    const card = document.querySelector('.composer-card')
    const label = document.querySelector('#composerModelLabel')
    const previousLabel = label.textContent
    label.textContent = 'qwen3.8-flash-next-with-a-long-model-name'
    const issues = []
    const controls = [...card.querySelectorAll('#composerMore, .permission-dropdown > button, .follow-up-strategy .select-trigger, #composerModelTrigger, #send, .tm-pill, .tm-usage')]
    for (const width of [180, 280, 420, 640]) {
      card.style.maxWidth = width + 'px'
      const bounds = card.getBoundingClientRect()
      const boxes = controls.map(control => control.getBoundingClientRect())
      for (const [index, box] of boxes.entries()) {
        if (!box.width || box.left < bounds.left - 1 || box.right > bounds.right + 1) issues.push([width, index, 'overflow'])
        for (const other of boxes.slice(0, index)) {
          if (Math.min(box.right, other.right) - Math.max(box.left, other.left) > 1 &&
              Math.min(box.bottom, other.bottom) - Math.max(box.top, other.top) > 1) issues.push([width, index, 'overlap'])
        }
      }
      for (const menu of card.querySelectorAll('.permission-dropdown .dropdown-menu, #composerModelMenu')) {
        const wasHidden = menu.classList.contains('hidden')
        menu.classList.remove('hidden')
        const box = menu.getBoundingClientRect()
        menu.classList.toggle('hidden', wasHidden)
        if (box.left < bounds.left - 1 || box.right > bounds.right + 1) issues.push([width, menu.id || 'permission', 'menu overflow'])
      }
    }
    card.style.removeProperty('max-width')
    label.textContent = previousLabel
    return issues
  })()`)
  assert.deepStrictEqual(layoutIssues, [], 'status and composer controls fit without overlap')
  await browser.click('#telemetryGroup .tm-pill-context')
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));true');await sleep(60)
  await evaluate('document.querySelector("#telemetryGroup .tm-pill-context").click();true')
  await wait(()=>evaluate('!!document.querySelector(".tm-panel:not(.hidden)")'),'detail panel')
  assert(await evaluate('document.querySelector(".tm-panel-title").textContent.includes("上下文分析")&&document.querySelectorAll(".tm-section").length<=1'),'context pill shows only its own panel')
  await evaluate('document.querySelector("#telemetryGroup .tm-pill-token").click();true');await sleep(120);assert(await evaluate('document.querySelector(".tm-panel-title").textContent.includes("模型调用")&&document.querySelectorAll(".tm-section").length<=1'),'token pill swaps to only the model panel')
  await evaluate('document.querySelector("#telemetryGroup .tm-pill-tps").click();true');await sleep(120);assert(await evaluate('document.querySelector(".tm-panel-title").textContent.includes("性能指标")&&document.querySelectorAll(".tm-section").length<=1'),'tps pill swaps to only the performance panel')
  assert.strictEqual(await evaluate('document.querySelectorAll(".tm-panel").length'),1,'one panel at a time')
  await evaluate('document.querySelector("#telemetryGroup .tm-pill-context").click();true');await sleep(120)
  {const geo=await evaluate('(()=>{const p=document.querySelector(".tm-panel"),b=document.querySelector("#telemetryGroup .tm-pill-context").getBoundingClientRect(),r=p.getBoundingClientRect(),s=getComputedStyle(p);return {top:r.top,bottom:r.bottom,anchorTop:b.top,inner:window.innerHeight,bg:s.backgroundColor,z:s.zIndex}})()');assert(geo.top>=0&&geo.bottom<=geo.inner+1,'panel stays inside the viewport');assert(geo.bottom<=geo.inner,'panel does not extend past the viewport');assert(geo.bg!=='rgba(0, 0, 0, 0)','panel background is opaque');assert(Number(geo.z)>=3000,'panel stacks above composer chrome')}
  await evaluate("(()=>{const b=document.querySelector('.tm-panel .tm-panel-body');for(let i=0;i<40;i++){const d=document.createElement('div');d.textContent='填充行';b.appendChild(d)}window.dispatchEvent(new Event('resize'));return true})()");await sleep(150)
  assert(await evaluate('document.querySelector("#telemetryGroup .tm-pill-context").getAttribute("aria-expanded")==="true"'))
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));true')
  await wait(()=>evaluate('document.querySelector(".tm-panel").classList.contains("hidden")'),'panel closed by Escape')
  await browser.click('#capTabPlugins');await enabled();await wait(()=>evaluate('!document.getElementById("telemetryGroup")'),'unloaded pills')
  assert(await evaluate('!document.querySelector(".tm-panel")&&!Array.from(document.head.querySelectorAll("style")).some(s=>s.textContent.includes(".tm-pill"))'),'panel and styles cleaned up')
  await enabled();await wait(()=>evaluate('!!document.getElementById("telemetryGroup")'),'re-enabled');assert.strictEqual(await evaluate('document.querySelectorAll("#telemetryGroup").length'),1)
  const record=(await request('GET',base+'/api/extensions')).packages.find(p=>p.id==='agent.runtime-telemetry'),source=await request('POST',base+'/api/extensions/clientSource',{id:record.id,version:record.version,digest:record.digest})
  assert(source.path==='client/index.js'&&source.integrity.startsWith('sha256-'),'resource pinned by digest')
  assert(!(await evaluate('document.querySelector("meta[http-equiv=\\"Content-Security-Policy\\"]").content')).includes("script-src 'self' blob:"),'CSP unchanged')
  console.log('Runtime telemetry browser passed: host renders no telemetry UI; .plugin.pgk install/enable mounts Token/TPS/Context pills and estimate chip through composer.toolbar slot; detail panel, Escape, unload cleanup, re-enable and digest-pinned resources; CSP unchanged.')
 }catch(error){console.error('State:',JSON.stringify(await request('GET',base+'/api/extensions')),JSON.stringify(await evaluate('({cap:document.getElementById("capabilityNotice").textContent,cards:document.querySelectorAll("[data-extension-id]").length,ids:Array.from(document.querySelectorAll("[data-extension-id]")).map(n=>n.getAttribute("data-extension-id"))})')));throw error}
 finally{await browser.close();await stop();fs.rmSync(home,{recursive:true,force:true})}
}
main().catch(error=>{console.error(error);process.exitCode=1})
