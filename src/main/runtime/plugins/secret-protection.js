'use strict'
const path=require('path'),{spawn}=require('child_process')
const fail=()=>Error('SYSTEM_CREDENTIALS_UNAVAILABLE: 当前系统凭据保护不可用，拒绝明文存储')
function dpapi(mode,input,signal){
 if(process.platform!=='win32')return Promise.reject(fail())
 if(signal&&signal.aborted)return Promise.reject(Error('ABORTED'))
 const script="$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;$b=[Convert]::FromBase64String([Console]::In.ReadToEnd());$e=[Text.Encoding]::UTF8.GetBytes('agent-platform-secret-v1');$r=[Security.Cryptography.ProtectedData]::"+(mode==='protect'?'Protect':'Unprotect')+"($b,$e,[Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Out.Write([Convert]::ToBase64String($r))"
 return new Promise((resolve,reject)=>{
  const executable=path.join(process.env.SystemRoot||"C:\\Windows",'System32','WindowsPowerShell','v1.0','powershell.exe')
  const child=spawn(executable,['-NoLogo','-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,stdio:['pipe','pipe','pipe']});let output='',settled=false
  let failure=null
  const cancel=error=>{if(settled||failure)return;failure=error;child.kill()},abort=()=>cancel(Error('ABORTED')),timer=setTimeout(()=>cancel(fail()),15000)
  function finish(error,value){if(settled)return;settled=true;clearTimeout(timer);if(signal)signal.removeEventListener('abort',abort);if(error)reject(error);else resolve(value)}
  if(signal){signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort()}
  child.stdout.on('data',c=>{output+=c;if(output.length>16384)cancel(fail())});child.stderr.on('data',()=>{});child.stdin.on('error',()=>cancel(fail()));child.on('error',()=>cancel(fail()))
  child.on('close',code=>{if(failure||code!==0)return finish(failure||fail());try{const value=Buffer.from(output.trim(),'base64');if(!value.length||value.toString('base64')!==output.trim())throw fail();finish(null,value)}catch(_){finish(fail())}})
  child.stdin.end(input.toString('base64'))
 })
}
function platformProtection(){
 let storage
 if(process.versions.electron&&!process.env.ELECTRON_RUN_AS_NODE)try{storage=require('electron').safeStorage}catch(_){}
 if(process.platform!=='win32'&&storage&&storage.isEncryptionAvailable()&&(process.platform!=='linux'||typeof storage.getSelectedStorageBackend==='function'&&storage.getSelectedStorageBackend()!=='basic_text'))return{
  async protect(bytes){return{scheme:'electron-safe-storage-v1',data:storage.encryptString(bytes.toString('base64')).toString('base64')}},
  async unprotect(value){if(value.scheme!=='electron-safe-storage-v1')throw fail();return Buffer.from(storage.decryptString(Buffer.from(value.data,'base64')),'base64')}
 }
 return{
  async protect(bytes,signal){return{scheme:'windows-dpapi-v1',data:(await dpapi('protect',bytes,signal)).toString('base64')}},
  async unprotect(value,signal){if(value.scheme!=='windows-dpapi-v1')throw fail();return dpapi('unprotect',Buffer.from(value.data,'base64'),signal)}
 }
}
module.exports={name:'core/secret-protection',inject:['agentConfig'],apply(ctx){ctx.provide('secretProtection',ctx.agentConfig.secretProtection||platformProtection())}}
module.exports.platformProtection=platformProtection
