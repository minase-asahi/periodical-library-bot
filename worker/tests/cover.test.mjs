import test from 'node:test'
import assert from 'node:assert/strict'
import {messenger} from '../src/telegram.mjs'

test('one photo includes the issue caption and direct download buttons',async()=>{
  const calls=[]
  const env={BOT_TOKEN:crypto.randomUUID(),transport:async(url,opts)=>{
    calls.push({method:url.split('/').at(-1),data:opts.body})
    return Response.json({ok:true,result:{message_id:3,photo:[{file_id:'example_image'}]}})
  }}
  const menu=[[{text:'下载 PDF',callback_data:'file:economist_2026-12-12:pdf'}]]
  const photo={bytes:new Uint8Array([1,2,3]),type:'image/jpeg'}
  await messenger(env,{userId:17}).send('The Economist · 2026-12-12',menu,{photo,ref:'cover/test'})
  assert.equal(calls.length,1)
  assert.equal(calls[0].method,'sendPhoto')
  const form=calls[0].data
  assert.equal(form.get('photo').size,3)
  assert.equal(form.get('chat_id'),'17')
  assert.equal(form.get('protect_content'),'true')
  assert.match(form.get('caption'),/2026-12-12/)
  assert.deepEqual(JSON.parse(form.get('reply_markup')).inline_keyboard,menu)
  await messenger(env,{userId:17}).send('Issue',menu,{photo:'example_image',ref:'cover/test'})
  assert.equal(JSON.parse(calls.at(-1).data).protect_content,true)
})
