import test from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.mjs'
import {database} from './db.mjs'
import { access, telegram } from '../src/telegram.mjs'
import { parseUpdate, authorize } from '../src/security.mjs'

const userId = 42
const message = {chat:{id:userId,type:'private'}, from:{id:userId},message_id:1,text:'/start'}
const secret = crypto.randomUUID()
const headers = {'X-Telegram-Bot-Api-Secret-Token':secret}
const make = (body,extra={}) => new Request('https://example.test/webhook',
  {method:'POST',headers,body:JSON.stringify(body),...extra})

test('webhook authentication and payload boundaries',async()=>{
  const env = {WEBHOOK_SECRET:secret}
  assert.equal(await authorize(make({}),env),true)
  assert.equal(await authorize(make({},{headers:{}}),env),false)
  assert.equal(await authorize(make({}),{}),false)
  assert.equal((await worker.fetch(make({},{headers:{}}),env)).status,403)
  assert.equal((await worker.fetch(make({},{body:'bad'}),env)).status,400)
  assert.equal((await worker.fetch(make({},{body:'x'.repeat(66000)}),env)).status,413)
  assert.equal((await worker.fetch(new Request('https://example.test/'),env)).status,404)
  assert.equal((await worker.fetch(make({update_id:3}),env)).status,200)
  assert.equal((await worker.fetch(make({}),env)).status,400)
  assert.ok(!parseUpdate({update_id:1,message:{...message,from:{id:1}}}))
  assert.ok(!parseUpdate({update_id:1,message:{...message,chat:{id:42,type:'group'}}}))
  assert.ok(!parseUpdate({update_id:1,callback_query:{message,from:{id:42},data:'a'.repeat(65),id:'17'}}))
})
test('only approved Telegram file handles are usable',()=>{
  const issue={issue_id:'wired_2026-11',formats:['pdf','epub'],rights_status:'unknown'}
  assert.deepEqual(access({},issue).formats,[])
  assert.deepEqual(access({GRANTS:'notJSON'},issue).formats,[])
  const grant={approved:true,files:{pdf:'https://evil.test',epub:'sample_allowed_id',mobi:'unknown'}}
  const env={GRANTS:JSON.stringify({[issue.issue_id]:grant})}
  assert.deepEqual(access(env,issue).formats,['epub'])
})
test('Worker-compatible fetch refuses redirects without forwarding credentials',async()=>{
  let redirects=0
  const env={BOT_TOKEN:secret,transport:async(url,opts)=>{
    redirects++
    assert.equal(opts.redirect,'manual')
    return Response.json({ok:true,result:true},{status:302,headers:{location:'https://example.invalid'}})
  }}
  await assert.rejects(telegram(env,'sendMessage',{}),/connection failed/)
  assert.equal(redirects,1)
  const valid={...env,transport:async(url,opts)=>Response.json({ok:true,result:opts.redirect})}
  assert.equal(await telegram(valid,'sendMessage',{}),'manual')
})
test('Telegram explicit rate limit is retried once and failures sanitized',async()=>{
  let calls=0
  const env = {BOT_TOKEN:secret,transport:async()=>Response.json(++calls===1?
    {ok:false,error_code:429,parameters:{retry_after:0}}:{ok:true,result:true})}
  assert.equal(await telegram(env,'sendMessage',{}),true)
  await assert.rejects(telegram({...env,transport:async()=>{throw Error(secret)}},'sendMessage',{}),
    e=>!e.message.includes(secret))
})
test('channel to private download and admin statistics deduplicate retries and flag timeouts',async()=>{
  const DB=database(),calls=[]
  const env={DB,ADMIN_USER_ID:'99',BOT_TOKEN:secret,WEBHOOK_SECRET:secret,ANALYTICS_HMAC_SECRET:crypto.randomUUID(),
    GRANTS:JSON.stringify({'economist_2026-12-12':{approved:true,files:{pdf:'sample_handle'}}}),
    transport:async(url,opts)=>{
      const p=JSON.parse(opts.body)
      calls.push(p)
      if(p.document && calls.filter(x=>x.document).length===2) throw Error('uncertain')
      return Response.json({ok:true,result:{message_id:5,document:{file_id:'sample_handle'}}})
    }}
  const text='/start ch_dl_pdf_economist_2026-12-12'
  for(const update_id of [601,601,602]) await worker.fetch(make({update_id,message:{...message,text}}),env)
  assert.deepEqual(calls.filter(c=>c.document).map(c=>c.chat_id),[42,42])
  await worker.fetch(make({update_id:603,callback_query:{from:{id:99},id:'q',message:{...message,chat:{type:'private',id:99}},data:'admin:downloads:week'}}),env)
  const panel=calls.at(-1).text
  assert.match(panel,/下载请求 1 人 · 2 次/)
  assert.match(panel,/发送成功 1 人 · 1 次/)
  assert.match(panel,/未确认 1 次/)
  DB.close()
})
test('real index through private Telegram webhook, callbacks, dedup, feedback and admin',async()=>{
  const DB=database()
  const calls=[]
  const env={DB,ADMIN_USER_ID:'99',BOT_TOKEN:secret,WEBHOOK_SECRET:secret,
    ANALYTICS_HMAC_SECRET:crypto.randomUUID(),transport:async(url,opts)=>{
      calls.push({method:url.split('/').at(-1),...JSON.parse(opts.body)})
      return Response.json({ok:true,result:{message_id:4}})
    }}
  const dispatch=async(id,text,actor=42,data='')=>{
    const msg={...message,text,from:{id:actor},chat:{id:actor,type:'private'},
      ...(id===7?{reply_to_message:{message_id:4}}:{})}
    const payload=data?{callback_query:{from:msg.from,id:'555',message:msg,data}}:{message:msg}
    const result=await worker.fetch(make({update_id:id,...payload}),env)
    assert.equal(result.status,200)
    return calls.at(-1)
  }
  const home=await dispatch(1,'/start ch_home')
  assert.equal(home.reply_markup.inline_keyboard[0].length,2)
  const stats=()=>DB.prepare('SELECT outcome FROM greeting_status WHERE id=1').first('outcome')
  assert.equal(await stats(),'accepted')
  const broken={...env,transport:async()=>Response.json({ok:false,error_code:403,description:secret})}
  await worker.fetch(make({update_id:90,message}),broken)
  assert.equal(await stats(),'rejected_403')
  const uncertain={...env,transport:async()=>Response.json({ok:true,result:{message_id:0}})}
  await worker.fetch(make({update_id:91,message:{...message,text:'/browse'}}),uncertain)
  assert.equal(await stats(),'unconfirmed')
  const offline={...env,transport:async()=>{ throw Error(secret) }}
  await worker.fetch(make({update_id:92,message}),offline)
  assert.equal(await stats(),'transport_failure')
  const length=calls.length
  await dispatch(1,'/start ch_home')
  assert.equal(calls.length,length)
  const menu=await dispatch(2,'',42,home.reply_markup.inline_keyboard[0][0].callback_data)
  assert.equal(menu.method,'editMessageText')
  assert.match(JSON.stringify(menu),/2026-12/)
  const card=await dispatch(3,'经济学人 2026-12-12')
  assert.match(card.text,/2026/)
  assert.doesNotMatch(JSON.stringify(card),/file:/)
  assert.match((await dispatch(4,'/admin',99)).text,/管理|ADMIN|运营/)
  const form=await dispatch(5,'/start ch_feedback')
  const field=form.reply_markup.inline_keyboard[0][0].callback_data
  await dispatch(6,'',42,field)
  await dispatch(7,'example message')
  assert.ok(calls.some(c=>String(c.chat_id)==='99' && c.text.includes('example message')))
  const before=calls.length
  await worker.fetch(make({update_id:8,message}),{...env,LIMITER:{limit:async()=>({success:false})}})
  assert.equal(calls.length,before)
  const result=await worker.fetch(make({update_id:9,message}),{...env,DB:undefined})
  assert.equal(result.status,200)
  assert.ok(calls.at(-1).text.includes('外刊图书馆'))
  DB.close()
})
