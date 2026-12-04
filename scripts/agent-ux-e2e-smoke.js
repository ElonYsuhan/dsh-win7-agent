'use strict'
// Real Chromium UI acceptance, isolated home/workspace; no model or external service calls.
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path'),http=require('http')
const {spawn}=require('child_process')
const {BrowserDriver}=require('../src/main/agent/browser-driver')
const ROOT=path.resolve(__dirname,'..')
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
async function wait(check,label){for(let i=0;i<100;i++){try{const v=await check();if(v)return v}catch(e){}await sleep(100)}throw Error('Timeout: '+label)}
async function reloadSession(driver,sessionId,label){
 await driver.evaluate('window.__agentUXBeforeReload=true;setTimeout(()=>location.reload(),0);true')
 await wait(()=>driver.evaluate('!window.__agentUXBeforeReload && typeof state!=="undefined" && !!state.runPoll && currentSession()?.id==='+JSON.stringify(sessionId)),label)
}
async function port(){const s=http.createServer();await new Promise(resolve=>s.listen(0,'127.0.0.1',resolve));const p=s.address().port;await new Promise(resolve=>s.close(resolve));return p}
function get(url){return new Promise((resolve,reject)=>http.get(url,r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>{try{resolve(JSON.parse(b))}catch(e){reject(e)}})}).on('error',reject))}
let passed=0
function ok(name,value){assert(value,name);console.log('PASS '+name);passed++}
async function main(){
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'agent-ux-browser-')),home=path.join(temp,'home'),workspace=path.join(temp,'workspace'),driver=new BrowserDriver()
 fs.mkdirSync(workspace,{recursive:true});fs.writeFileSync(path.join(workspace,'example.txt'),'reference file')
 fs.mkdirSync(home,{recursive:true});fs.writeFileSync(path.join(home,'settings.json'),JSON.stringify({workspacePath:workspace,recentWorkspacePath:workspace}))
 const p=await port(),base='http://127.0.0.1:'+p
 const child=spawn(process.execPath,[path.join(ROOT,'server/index.js')],{cwd:ROOT,env:{...process.env,HOST:'127.0.0.1',PORT:String(p),PORT_MAX_ATTEMPTS:'1',AGENT_HOME:home,WORKSPACE_PATH:workspace},stdio:['ignore','pipe','pipe']})
 let logs='';child.stdout.on('data',c=>logs+=c);child.stderr.on('data',c=>logs+=c)
 try{
  await wait(()=>get(base+'/api/health'),'service')
  await driver.launch(base+'/', {electronPath:process.env.AGENT_BROWSER_EXECUTABLE||require('electron'),userDataDir:path.join(temp,'browser')})
  await wait(()=>driver.evaluate('typeof state!=="undefined" && state.settings && window.agentUI && document.getElementById("serviceConnection").textContent==="服务已连接"'),'UI ready')
  ok('空会话有示例任务入口',await driver.evaluate('document.querySelectorAll(".chat-empty button").length===3'))
  const data=await driver.evaluate(`(async()=>{clearInterval(state.runPoll);state.runPoll=null;const s=createSession('', '界面验收', 'recent');updateSessionMessages(s.id,[{role:'user',content:'验证计划恢复'}]);await selectSession(s.id);await syncRunningState();addRun(s.id);applyRunState();await handleEvent({type:'assistant:thinking',sessionId:s.id,text:'检查仓库结构'});await handleEvent({type:'tool:start',sessionId:s.id,name:'edit_file',args:{path:'example.txt',oldText:'old line',newText:'new line'}});await handleEvent({type:'tool:result',sessionId:s.id,name:'edit_file',outcome:'success',result:'edited example.txt matches=1'});await handleEvent({type:'tool:start',sessionId:s.id,name:'run_command',args:{command:'npm test'}});await handleEvent({type:'tool:result',sessionId:s.id,name:'run_command',outcome:'error',result:'exitCode=2\\n'+('output line\\n'.repeat(500))+'END-OF-OUTPUT'});return {id:s.id,steps:document.querySelectorAll('.tl-step').length,failed:document.querySelectorAll('.tl-err').length,diff:document.querySelector('.artifact-diff').textContent,tail:document.querySelectorAll('.tl-output')[1].textContent.endsWith('END-OF-OUTPUT'),status:document.getElementById('runStatus').className}})()`,{awaitPromise:true})
  ok('实际步骤分离，非零命令退出码显示失败',data.steps>=3&&data.failed===1)
  ok('文件编辑显示真实 old/new 替换片段',data.diff.includes('-old line')&&data.diff.includes('+new line'))
  ok('长输出可折叠且没有额外截断尾部',data.tail)
  ok('运行中状态仍供辅助技术读取',!data.status.includes('hidden'))
  ok('步骤卡片默认展开且总耗时独立右对齐',await driver.evaluate('document.querySelector(".process-timeline").open && getComputedStyle(document.querySelector(".timeline-summary-time")).marginLeft!=="0px"'))
  ok('单步使用可展开详情，摘要没有重复思考旋转图标',await driver.evaluate('document.querySelector(".tl-step").tagName==="DETAILS" && getComputedStyle(document.querySelector(".process-timeline > summary"),"::before").animationName==="none"'))
  const plan='[agent-plan:v1]'+JSON.stringify({steps:[{title:'分析仓库',status:'completed'},{title:'修复并验证',status:'blocked'}]})
  // Live tool facts must survive A -> B -> A before finished arrives.
  const livePlan='[agent-plan:v1]'+JSON.stringify({steps:[{title:'分析仓库',status:'completed'},{title:'运行中修复',status:'in_progress'}]})
  const other=await driver.evaluate(`(async()=>{await handleEvent({type:'tool:result',sessionId:${JSON.stringify(data.id)},name:'update_plan',result:${JSON.stringify(plan)}});const s=createSession('', '计划隔离验收', 'recent');await selectSession(s.id);return s.id})()`,{awaitPromise:true})
  ok('切到无计划的会话不残留其他会话计划',await driver.evaluate('document.getElementById("taskPlan").classList.contains("hidden")'))
  await driver.evaluate(`(async()=>{await selectSession(${JSON.stringify(data.id)});return true})()`,{awaitPromise:true})
  ok('运行中切回会话恢复计划，不等待 finished',await driver.evaluate('document.querySelectorAll("#taskPlan .plan-item").length===2 && document.getElementById("taskPlan").textContent.includes("受阻")'))
  await driver.evaluate(`(async()=>{await selectSession(${JSON.stringify(other)});await handleEvent({type:'tool:result',sessionId:${JSON.stringify(data.id)},name:'update_plan',result:${JSON.stringify(livePlan)}});return true})()`,{awaitPromise:true})
  ok('后台更新计划不污染当前会话',await driver.evaluate('document.getElementById("taskPlan").classList.contains("hidden")'))
  await driver.evaluate(`(async()=>{await selectSession(${JSON.stringify(data.id)});return true})()`,{awaitPromise:true})
  ok('切回显示后台更新后的最新计划',await driver.evaluate('document.getElementById("taskPlan").textContent.includes("运行中修复") && !document.getElementById("taskPlan").textContent.includes("受阻")'))
  await wait(async()=>{const d=await get(base+'/api/ui-store');return Object.values(d.store.sessions).flat().some(s=>s.id===data.id&&JSON.stringify(s).includes('运行中修复'))},'live plan persistence')
  await reloadSession(driver,data.id,'live plan reload')
  ok('未收到 finished 时重载页面也恢复计划',await driver.evaluate('document.getElementById("taskPlan").textContent.includes("运行中修复")'))
  // The fixture simulates a host-side run, so rehydrate its active timeline before feeding more events.
  await driver.evaluate(`clearInterval(state.runPoll);state.runPoll=null;addRun(${JSON.stringify(data.id)});renderMessages(currentSession());applyRunState();true`)
  const answer='变更检查完成。\n\n```mermaid\nflowchart TB\nA["模型"] --> B["工具"]\n```\n\n```svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><script>window.__svgUnsafe=1</script><rect width="80" height="80" fill="#aaa" onclick="window.__svgUnsafe=2"/></svg>\n```'
  await driver.evaluate(`(async()=>{await handleEvent({type:'tool:start',sessionId:${JSON.stringify(data.id)},name:'update_plan',args:{steps:[]}});await handleEvent({type:'tool:result',sessionId:${JSON.stringify(data.id)},name:'update_plan',outcome:'success',result:${JSON.stringify(plan)}});await handleEvent({type:'assistant:message',sessionId:${JSON.stringify(data.id)},text:${JSON.stringify(answer)}});await handleEvent({type:'finished',sessionId:${JSON.stringify(data.id)},execution:{status:'failed'},messages:[{role:'user',content:'验证计划恢复'},{role:'tool',content:${JSON.stringify(plan)}},{role:'assistant',content:${JSON.stringify(answer)}}]});return true})()`,{awaitPromise:true})
  ok('计划按实际报告展示完成和受阻状态',await driver.evaluate('document.querySelectorAll("#taskPlan .plan-item").length===2 && document.getElementById("taskPlan").textContent.includes("受阻")'))
  ok('流程图与隔离 SVG 预览并提供导出按钮',await driver.evaluate('document.querySelectorAll(".artifact-preview svg").length===1 && !!document.querySelector("iframe.artifact-svg-frame[sandbox]") && Array.from(document.querySelectorAll(".artifact-actions button")).some(x=>x.textContent==="导出 SVG")'))
  ok('SVG 脚本和事件属性不进入页面',await driver.evaluate('!window.__svgUnsafe && document.querySelectorAll(".artifact-preview script,.artifact-preview [onclick]").length===0'))
  ok('围栏 SVG 在窄栏内保持比例且没有内层滚动', await driver.evaluate(`(() => {
    const host = document.createElement('div'); host.style.width = '180px'; document.body.append(host);
    const cases = [['viewBox="0 0 400 1600"', 1/4], ['viewBox="0 0 1600 400"', 4], ['width="80" height="400"', 1/5], ['viewBox="invalid"', 2]];
    const measured = cases.every(([attrs, ratio]) => {
      host.innerHTML = '<pre data-fence-closed="true"><code data-lang="svg"></code></pre>';
      host.querySelector('code').textContent = '<svg xmlns="http://www.w3.org/2000/svg" ' + attrs + '><rect width="80" height="80"/></svg>';
      window.agentUI.artifacts(host, true);
      const preview = host.querySelector('.artifact-svg-preview'), box = preview.querySelector('iframe').getBoundingClientRect();
      return box.width > 0 && box.height > 0 && box.width <= preview.clientWidth + 1 && box.height <= innerHeight/2 + 1 &&
        Math.abs(box.width - ratio * box.height) <= 1 && preview.scrollHeight <= preview.clientHeight + 1;
    });
    host.remove(); return measured;
  })()`))
  const svgCard = '.artifact-card:has(.artifact-svg-preview)'
  const switchView = async (index, mode) => {
    await driver.evaluate(`document.querySelector(${JSON.stringify(svgCard + ' .artifact-view-switch button:nth-child(' + index + ')')}).click();true`)
    assert.equal(await driver.evaluate(`document.querySelector(${JSON.stringify(svgCard + ' .artifact-view-switch button[aria-pressed="true"]')}).textContent`), mode)
  }
  await switchView(2, '源码')
  await switchView(1, '预览')
  await driver.evaluate('(()=>{const button=Array.from(document.querySelectorAll(".artifact-card:has(.artifact-svg-preview) .artifact-actions button")).find(button=>button.textContent==="放大");button.focus();button.click();return true})()')
  ok('SVG 放大层仍可用', await driver.evaluate('Boolean(document.querySelector(".artifact-viewer iframe[sandbox]"))'))
  await driver.evaluate('document.querySelector(".artifact-viewer > button").dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", bubbles:true}));true')
  const previewClosed = await driver.evaluate('({closed:!document.querySelector(".artifact-viewer"), focus:document.activeElement.textContent.slice(0,30), tag:document.activeElement.tagName})')
  assert.deepStrictEqual(previewClosed, {closed:true, focus:'放大', tag:'BUTTON'})
  ok('SVG 放大层按 Escape 关闭并恢复焦点', true)
  ok('结束后动画、状态行与发送按钮一致',await driver.evaluate('!currentRunning() && document.querySelectorAll(".thinking-active").length===0 && document.getElementById("runStatus").classList.contains("hidden")'))
  await driver.evaluate(`(async()=>{await selectSession(${JSON.stringify(other)});await selectSession(${JSON.stringify(data.id)});return true})()`,{awaitPromise:true})
  ok('已完成会话切回仍从权威消息恢复计划',await driver.evaluate('document.querySelectorAll("#taskPlan .plan-item").length===2 && document.getElementById("taskPlan").textContent.includes("受阻")'))
  await driver.evaluate('requestApproval({kind:"command",program:"npm",title:"Run npm",detail:"npm test"},"验收会话","ux-approval").then(x=>window.__approvalResult=x);"started"')
  ok('授权以对话内卡片呈现，未覆盖整个应用',await driver.evaluate('getComputedStyle(document.getElementById("approvalModal")).position==="static" && document.getElementById("approvalModal").parentElement.id==="contentFrame"'))
  ok('授权操作按允许一次、会话允许、拒绝排列',await driver.evaluate('Array.from(document.querySelector(".approval-actions").children).slice(0,3).map(x=>x.id).join(",")==="approvalOnce,approvalSession,approvalDeny"'))
  ok('计划卡片位于对话内且在步骤卡片之前',await driver.evaluate('document.getElementById("taskPlan").parentElement.id==="messagesInner" && Boolean(document.getElementById("taskPlan").compareDocumentPosition(document.querySelector(".process-timeline")) & Node.DOCUMENT_POSITION_FOLLOWING)'))
  await driver.evaluate('document.getElementById("messages").scrollTop=0;true')
  fs.writeFileSync(path.join(os.tmpdir(),'agent-cards-dark.png'),Buffer.from(await driver.screenshot(),'base64'))
  await driver.evaluate('applyTheme("light");true')
  fs.writeFileSync(path.join(os.tmpdir(),'agent-cards-light.png'),Buffer.from(await driver.screenshot(),'base64'))
  await driver.evaluate('applyTheme("dark");true')
  await driver.click('#composerMore');ok('加号打开分组气泡，不增加模态弹窗',await driver.evaluate('byId("composerMore").getAttribute("aria-expanded")==="true" && document.activeElement.dataset.composerAction==="attach" && !document.querySelector(".artifact-overlay") && Array.from(byId("composerMoreMenu").children).map(node=>node.getAttribute("aria-label")).join(",")==="文件,会话与工作区,命令"'))
  await driver.keypress('ArrowDown');ok('加号气泡支持方向键',await driver.evaluate('document.activeElement.dataset.composerAction==="reference"'))
  await driver.keypress('ESC');ok('气泡 Escape 关闭并返回加号，不拒绝待处理授权',await driver.evaluate('byId("composerMoreMenu").classList.contains("hidden") && document.activeElement===byId("composerMore") && !window.__approvalResult'))
  await driver.click('#approvalDeny');await wait(()=>driver.evaluate('Boolean(window.__approvalResult)'),'approval result')
  ok('拒绝按钮给出真实拒绝决定并收起卡片',await driver.evaluate('window.__approvalResult.approved===false && document.getElementById("approvalModal").classList.contains("hidden")'))
  const approval = await driver.evaluate(`(async()=>{
    const old=window.dsh.approve, calls=[];
    const request={kind:'command',program:'test',title:'测试授权',detail:'isolated approval'};
    const event=(id,sessionId=state.currentSessionId)=>({type:'approval',id,sessionId,request});
    const errors=()=>document.querySelectorAll('.bubble.error').length;
    const before=errors(), grants=sessionApprovals(currentSession()).slice();
    window.dsh.approve=async(id,approved)=>{
      calls.push([id,approved]);
      if(id==='active')return {ok:true};
      if(id==='unreachable')throw new Error('transport unavailable');
      return old(id,approved);
    };
    try {
      const shown=handleEvent(event('expired-visible'));
      const queued=handleEvent(event('expired-queued',${JSON.stringify(other)}));
      const active=handleEvent(event('active'));
      await handleEvent({...event('expired-queued',${JSON.stringify(other)}),expired:true});
      await handleEvent({...event('expired-visible'),expired:true});
      await Promise.all([shown,queued]);
      const nextVisible=state.approvalCurrentId==='active'&&!byId('approvalModal').classList.contains('hidden');
      byId('approvalDeny').click(); await active;
      const stale=handleEvent(event('gone-before-click'));
      byId('approvalSession').click(); await stale;
      const staleClean=errors()===before&&JSON.stringify(sessionApprovals(currentSession()))===JSON.stringify(grants);
      const failed=handleEvent(event('unreachable'));
      byId('approvalOnce').click(); await failed;
      return {calls,nextVisible,staleClean,transportVisible:errors()===before+1&&document.querySelector('.bubble.error:last-child')?.textContent.includes('未能确认授权结果')};
    } finally {window.dsh.approve=old;}
  })()`,{awaitPromise:true})
  ok('当前与排队授权超时不回传，下一条仍可真实拒绝',approval.nextVisible&&JSON.stringify(approval.calls)==='[["active",false],["gone-before-click",true],["unreachable",true]]')
  ok('迟到决定遇到真实 404 不弹红框、不保存会话放行；网络失败仍有提示',approval.staleClean&&approval.transportVisible)
  await driver.evaluate('setInputContent("@");document.getElementById("input").dispatchEvent(new InputEvent("input",{bubbles:true}));true')
  await wait(()=>driver.evaluate('document.querySelector(".reference-list button")?.textContent.includes("example.txt")'),'file in the current chat folder')
  await driver.click('.reference-list button');ok('@文件选择插入实际项目路径',await driver.evaluate('document.getElementById("input").textContent.includes("example.txt") && document.querySelectorAll(".artifact-overlay").length===0'))
  /* 上下文用量估算随运行时监控插件提供，改由 telemetry 浏览器回归验证。 */
  const count=await driver.evaluate('currentSession().messages.length')
  await driver.evaluate('setInputContent("输入法选词");document.getElementById("input").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,isComposing:true}));true')
  ok('中文输入法选词 Enter 不发送消息',await driver.evaluate('currentSession().messages.length')===count)
  await driver.evaluate('window.agentUI.connection(false,"验收：连接中断");true')
  ok('连接异常有明确提示和重试入口',await driver.evaluate('!document.getElementById("connectionAlert").classList.contains("hidden") && !document.getElementById("statusRetry").classList.contains("hidden")'))
  await driver.evaluate('window.agentUI.connection(true);true')
  await wait(async()=>{const d=await get(base+'/api/ui-store');return Object.values(d.store.sessions).flat().some(s=>s.id===data.id&&s.processTimeline&&s.lastExecution)},'UI persistence')
  await reloadSession(driver,data.id,'completed session reload')
  ok('重开后计划、文件差异和失败步骤仍可查看',await driver.evaluate('document.querySelectorAll("#taskPlan .plan-item").length===2 && document.querySelectorAll(".file-change").length>0 && document.querySelectorAll(".tl-err").length>0'))
  await driver.evaluate('window.agentUI.planFromMessages(currentSession().messages.concat([{role:"user",content:"下一轮简单问题"}]),currentSession().processTimeline);true')
  ok('新一轮任务不会误显示上一轮计划',await driver.evaluate('document.getElementById("taskPlan").classList.contains("hidden")'))
  await driver.evaluate('window.agentUI.planFromMessages(currentSession().messages);true')
  // Long-task history: many tool messages advance the window, but afterMessage
  // remains the start-of-turn lower bound for all intermediate replies.
  const historyId=await driver.evaluate(`(async()=>{const s=createSession('', '过程分页验收', 'recent');s.messages=[{role:'user',content:'长任务'}];s.processTimeline=[];for(let i=0;i<36;i++){const reply='分页回复-'+i+'-结束';s.messages.push({role:'assistant',content:reply},{role:'tool',content:'工具历史-'+i});s.processTimeline.push({beforeText:reply,afterMessage:1,html:'<div class="thinking-tool">分页过程-'+i+'-结束</div>'});}saveSessionStore();await selectSession(s.id);return s.id})()`,{awaitPromise:true})
  ok('长会话首屏可见回复仍有对应过程',await driver.evaluate('document.getElementById("messagesInner").textContent.includes("分页过程-35-结束") && !document.getElementById("messagesInner").textContent.includes("分页过程-0-结束")'))
  await driver.evaluate(`(async()=>{await selectSession(${JSON.stringify(data.id)});await selectSession(${JSON.stringify(historyId)});return true})()`,{awaitPromise:true})
  ok('长会话切走再切回不丢过程',await driver.evaluate('document.getElementById("messagesInner").textContent.includes("分页过程-35-结束")'))
  await wait(async()=>{const d=await get(base+'/api/ui-store');return Object.values(d.store.sessions).flat().some(s=>s.id===historyId&&s.processTimeline.length===36)},'long history persistence')
  await reloadSession(driver,historyId,'long history reload')
  ok('页面重载后长会话过程仍在',await driver.evaluate('document.getElementById("messagesInner").textContent.includes("分页过程-35-结束")'))
  for(let page=0;page<3&&await driver.evaluate('Boolean(document.querySelector(".history-more"))');page++){
    await driver.click('.history-more');await wait(()=>driver.evaluate('!historyJob'),'history page')
  }
  ok('真实历史回填后36段过程齐全、各一次、在对应回复前',await driver.evaluate('(()=>{const text=document.getElementById("messagesInner").textContent;return !document.querySelector(".history-more") && Array.from({length:36},(_,i)=>i).every(i=>text.split("分页过程-"+i+"-结束").length===2 && text.indexOf("分页过程-"+i+"-结束")<text.indexOf("分页回复-"+i+"-结束"))})()'))
  const output=process.env.AGENT_UX_SCREENSHOT||path.join(os.tmpdir(),'agent-0.4-ux.png');fs.writeFileSync(output,Buffer.from(await driver.screenshot(),'base64'));console.log('Screenshot: '+output)
 }catch(error){console.error(logs.slice(-2000));throw error}finally{await driver.close();child.kill('SIGTERM');await wait(()=>child.exitCode!==null||child.signalCode!==null,'shutdown').catch(()=>child.kill('SIGKILL'));fs.rmSync(temp,{recursive:true,force:true})}
 console.log('Agent UX real Chromium: '+passed+' checks passed')
}
main().catch(error=>{console.error(error);process.exitCode=1})
