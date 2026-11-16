'use strict'
const MAX_BYTES=256*1024,MAX_PAYLOAD=170*1024
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)
function fail(reason){throw Error('AMF_INVALID: '+reason)}
function fields(value,keys){if(!object(value)||Object.keys(value).length!==keys.length||Object.keys(value).some(k=>!keys.includes(k)))fail('fields')}
function text(value,max,empty=false){if(typeof value!=='string'||Array.from(value).length>max||(!empty&&!value.trim())||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value))fail('text');return value}
function canonical(value){if(value===null||typeof value==='string'||typeof value==='boolean')return JSON.stringify(value);if(typeof value==='number'&&Number.isFinite(value))return JSON.stringify(value);if(Array.isArray(value))return'['+value.map(canonical).join(',')+']';if(object(value))return'{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';fail('JSON')}
function version(value){if(typeof value!=='string'||!/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/.test(value))fail('version');return value}
function compare(a,b){const x=version(a).split('.').map(Number),y=version(b).split('.').map(Number);for(let i=0;i<3;i++)if(x[i]!==y[i])return x[i]>y[i]?1:-1;return 0}
function memory(value){fields(value,['id','kind','content','confidence']);if(typeof value.id!=='string'||!/^[A-Za-z0-9._-]{1,80}$/.test(value.id))fail('memory id');if(!['fact','preference','profile','experience'].includes(value.kind))fail('kind');text(value.content,4000);if(typeof value.confidence!=='number'||!Number.isFinite(value.confidence)||value.confidence<0||value.confidence>1)fail('confidence');return value}
function payload(value){fields(value,['package','memories']);const p=value.package;fields(p,['id','name','version','description']);if(typeof p.id!=='string'||!/^[a-z][a-z0-9.-]{1,79}$/.test(p.id))fail('package id');text(p.name,64);text(p.description,2000,true);version(p.version);if(!Array.isArray(value.memories)||value.memories.length>500)fail('memories');const ids=new Set();for(const entry of value.memories){memory(entry);if(ids.has(entry.id))fail('duplicate memory id');ids.add(entry.id)}const encoded=canonical(value);if(Buffer.byteLength(encoded)>MAX_PAYLOAD)fail('payload too large');return JSON.parse(encoded)}
module.exports={MAX_BYTES,MAX_PAYLOAD,fields,text,canonical,version,compare,memory,payload}
