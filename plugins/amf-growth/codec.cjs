'use strict'
const crypto=require('crypto'),P=require('./protocol.cjs')
const sha=value=>crypto.createHash('sha256').update(P.canonical(value)).digest('hex')
function b64(value,length){if(typeof value!=='string')throw Error('AMF_INVALID: base64');const bytes=Buffer.from(value,'base64');if(bytes.toString('base64')!==value||length&&bytes.length!==length)throw Error('AMF_INVALID: base64');return bytes}
function password(value){if(typeof value!=='string'||value.length<8||value.length>256)throw Error('AMF_PASSWORD_REQUIRED: 口令须为8到256字符');return value}
function key(pass,salt){return new Promise((resolve,reject)=>crypto.scrypt(password(pass),salt,32,{N:16384,r:8,p:1,maxmem:64*1024*1024},(e,v)=>e?reject(e):resolve(v)))}
function bytes(value){const out=Buffer.from(P.canonical(value));if(out.length>P.MAX_BYTES)throw Error('AMF_INVALID: file too large');return out}
function plain(payload){const value=P.payload(payload);return bytes({format:'AMF',formatVersion:1,protection:{type:'none'},payload:value,sha256:sha(value)})}
async function encode(payload,pass){
 const value=P.payload(payload),salt=crypto.randomBytes(32),iv=crypto.randomBytes(12),secret=await key(pass,salt)
 try{const cipher=crypto.createCipheriv('aes-256-gcm',secret,iv),data=Buffer.concat([cipher.update(P.canonical(value),'utf8'),cipher.final()]);return bytes({format:'AMF',formatVersion:1,protection:{type:'passphrase',algorithm:'aes-256-gcm',kdf:'scrypt',N:16384,r:8,p:1,salt:salt.toString('base64'),iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64')},data:data.toString('base64')})}finally{secret.fill(0)}
}
async function decode(input,pass){
 if(!Buffer.isBuffer(input)||!input.length||input.length>P.MAX_BYTES)throw Error('AMF_INVALID: file too large')
 let raw;try{raw=JSON.parse(input.toString('utf8'))}catch(_){throw Error('AMF_INVALID: JSON')}
 if(raw.format!=='AMF'||raw.formatVersion!==1)throw Error('AMF_INVALID: format version')
 const p=raw.protection
 if(p&&p.type==='none'){
  P.fields(raw,['format','formatVersion','protection','payload','sha256']);P.fields(p,['type']);const value=P.payload(raw.payload)
  if(typeof raw.sha256!=='string'||raw.sha256!==sha(value))throw Error('AMF_INVALID: SHA256');return value
 }
 P.fields(raw,['format','formatVersion','protection','data']);P.fields(p,['type','algorithm','kdf','N','r','p','salt','iv','tag'])
 if(p.type!=='passphrase'||p.algorithm!=='aes-256-gcm'||p.kdf!=='scrypt'||p.N!==16384||p.r!==8||p.p!==1)throw Error('AMF_INVALID: protection')
 const salt=b64(p.salt,32),iv=b64(p.iv,12),tag=b64(p.tag,16),data=b64(raw.data),secret=await key(pass,salt)
 try{const decipher=crypto.createDecipheriv('aes-256-gcm',secret,iv);decipher.setAuthTag(tag);let value;try{value=JSON.parse(Buffer.concat([decipher.update(data),decipher.final()]).toString('utf8'))}catch(_){throw Error('AMF_DECRYPT_FAILED: 口令错误或文件损坏')}return P.payload(value)}finally{secret.fill(0)}
}
module.exports={encode,decode,plain,b64}
