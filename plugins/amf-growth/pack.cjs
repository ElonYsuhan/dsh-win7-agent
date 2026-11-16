'use strict'
// Make a non-sensitive public AMF exchange file from a payload JSON document.
const fs=require('fs'),codec=require('./codec.cjs')
if(require.main===module){const [input,output]=process.argv.slice(2);if(!input||!output||!/\.amf$/i.test(output))throw Error('用法：node plugins/amf-growth/pack.cjs payload.json output.amf');const bytes=codec.plain(JSON.parse(fs.readFileSync(input,'utf8')));fs.writeFileSync(output,bytes,{flag:'wx'});console.log('已生成符合 AMF 1.0 的公开数据包，不包含加密或发布者签名。')}
