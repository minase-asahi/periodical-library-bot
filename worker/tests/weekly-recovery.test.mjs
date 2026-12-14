import test from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.mjs'
import {taskStatus} from '../src/schedule.mjs'
import {database} from './db.mjs'
import catalog from '../../data/index.json' with {type:'json'}

const sunday=Date.UTC(2026,11,13,10)
const timer=(env,minute)=>worker.scheduled({cron:'0-20,30,40,50 10,11 * * SUN',
  scheduledTime:sunday+minute*60000},env)
const dayCheck=env=>worker.scheduled({cron:'11 2 * * *',scheduledTime:sunday-469*60000},env)
const weekly=env=>env.DB.prepare("SELECT result FROM task_status WHERE task='weekly'").first('result')
const tree=catalog.issues.flatMap(item=>[
  {type:'tree',path:item.source_url.split('/tree/master/')[1]},
  ...Object.values(item.assets).map(a=>({...a,type:'blob',mode:'100644'}))
])
function entry(date,ready=true){
  const path='01_economist/te_'+date
  return [{type:'tree',path},...(ready?[{type:'blob',path:path+'/TheEconomist.'+date+'.pdf',mode:'100644',size:250}]:[])]
}
function fixture(t,{extra=[],verify}={}){
  const DB=database()
  t.after(()=>DB.close())
  const posted=[]
  const chat={type:'channel',id:-1001234567890,username:'the_econimist_weekly'}
  const github=t.mock.fn(async()=>Response.json({sha:catalog.source_sha,truncated:false,tree:[...tree,...extra]}))
  const transport=async(url,{body})=>{
    const method=url.split('/').at(-1)
    const args=JSON.parse(body)
    if(method==='getMe' && verify){
      const reply=await verify()
      if(reply) return reply
    }
    if(method==='sendMessage'){
      assert.equal(args.chat_id,chat.id)
      assert.equal(args.disable_notification,true)
      posted.push(args)
    }
    const results={getMe:{id:7,username:'Economist_push_bot'},getChat:chat,
      getChatMember:args.user_id===42?{status:'creator'}:{status:'administrator',can_post_messages:true,can_edit_messages:true},
      sendMessage:{message_id:100+posted.length}}
    assert.ok(Object.hasOwn(results,method),method)
    return Response.json({ok:true,result:results[method]})
  }
  const env={DB,github,transport,DEPLOYMENT:'production',DIRECT_SCAN:'enabled',CHANNEL_WEEKLY:'enabled',
    BOT_TOKEN:crypto.randomUUID(),BOT_USERNAME:'Economist_push_bot',CHANNEL_ID:String(chat.id),ADMIN_USER_ID:'42',
    PRODUCTION_LINK_ORIGIN:'https://production.example.test',CHANNEL_LINK_ORIGIN:'https://production.example.test',coverLoader:async()=>null}
  return {env,posted}
}
async function bind(env){
  await env.DB.prepare("INSERT INTO test_channel(id,chat_id,state,message_id) VALUES(1,?,'pinned',1)")
    .bind(Number(env.CHANNEL_ID)).run()
}

for(const minute of [3,8,10,20,30,40,50,70]){
  test('missed initial run recovers exactly once at minute '+minute+' and resumes later',async t=>{
    const {env,posted}=fixture(t,{extra:[...entry('2026.12.19'),...entry('2026.12.26')]})
    await bind(env)
    await Promise.all([timer(env,minute),timer(env,minute)])
    assert.equal(posted.length,3)
    await timer(env,minute)
    await timer(env,0)
    assert.equal(env.github.mock.callCount(),1)
    assert.equal(posted.length,3)
    await timer(env,minute>=20?71:minute+1)
    assert.equal(posted.length,4)
    assert.equal(new Set(posted.map(p=>p.text)).size,4)
    for(const card of posted){
      const url=card.reply_markup.inline_keyboard[0][0].url
      assert.ok(url.startsWith(env.CHANNEL_LINK_ORIGIN+'/d/'))
      assert.equal((await worker.fetch(new Request(url,{method:'HEAD'}),env)).status,302)
    }
  })
}

test('transient Telegram verification failures use bounded retries after fresh scans',async t=>{
  const verify=t.mock.fn(async()=>undefined)
  verify.mock.mockImplementationOnce(async()=>{throw Error('private upstream message')},0)
  verify.mock.mockImplementationOnce(async()=>Response.json({ok:false,error_code:503},{status:503}),1)
  const {env,posted}=fixture(t,{verify})
  await bind(env)
  await timer(env,0)
  assert.match(await weekly(env),/18:03/)
  assert.doesNotMatch(await weekly(env),/private upstream/)
  await timer(env,1)
  await Promise.all([timer(env,3),timer(env,3)])
  assert.match(await weekly(env),/18:08/)
  assert.equal(posted.length,0)
  assert.equal(await env.DB.prepare('SELECT week FROM week_plan').first(),null)
  for(const minute of [8,8,10,20,70])await timer(env,minute)
  assert.equal(env.github.mock.callCount(),3)
  assert.equal(verify.mock.callCount(),3)
  assert.equal(posted.length,2)
})

test('a verification rate limit delays retries until Telegram permits another attempt',async t=>{
  t.mock.method(Date,'now',()=>sunday)
  const verify=t.mock.fn(async()=>undefined)
  verify.mock.mockImplementationOnce(async()=>Response.json({
    ok:false,error_code:429,parameters:{retry_after:600}
  },{status:429}))
  const {env,posted}=fixture(t,{verify})
  await bind(env)
  await timer(env,0)
  assert.match(await weekly(env),/18:10/)
  for(const minute of [1,3,8,9])await timer(env,minute)
  assert.equal(verify.mock.callCount(),1)
  assert.equal(posted.length,0)
  await timer(env,10)
  assert.equal(posted.length,2)
})

test('verification cannot override identity or authorization, or run beyond the last retry',async t=>{
  for(const [minute,reply] of [[0,{ok:false,error_code:403}],[0,{ok:true,result:{id:1,username:'other'}}],
    [70,{ok:false,error_code:503}]]){
    const {env,posted}=fixture(t,{verify:async()=>Response.json(reply)})
    await bind(env)
    await timer(env,minute)
    for(const offset of [3,8,10,20,70,71,79,80,110].filter(n=>n>minute))await timer(env,offset)
    assert.equal(env.github.mock.callCount(),1)
    assert.equal(posted.length,0)
    assert.equal(await env.DB.prepare("SELECT id FROM processed WHERE id LIKE 'retry:%'").first(),null)
    if(minute===70)assert.match(await weekly(env),/不再重试/)
  }
})

test('a missing initial timer never bypasses uncertain receipts',async t=>{
  const {env,posted}=fixture(t)
  await bind(env)
  await env.DB.exec("INSERT INTO test_digest(week,issues) VALUES('2026-11-30#01','[\"unknown\"]')")
  for(const minute of [3,8,10,70])await timer(env,minute)
  assert.equal(posted.length,0)
  assert.match(await weekly(env),/核对/)
})

test('expired token shows an admin warning and still permits a validated weekly update',async t=>{
  const {env,posted}=fixture(t)
  await bind(env)
  const secret=crypto.randomUUID()
  const config={...env,GITHUB_READ_TOKEN:secret,github:(url,opts)=>opts.headers.Authorization
    ? new Response(secret,{status:401}):env.github(url,opts)}
  await dayCheck(config)
  assert.equal(posted.length,0)
  assert.match(await taskStatus(config),/令牌.*公开.*更新/)
  await timer(config,0)
  assert.equal(posted.length,2)
  assert.ok(!(await taskStatus(env)).includes(secret))
  assert.ok(!JSON.stringify(posted).includes('令牌'))
  await dayCheck(env)
  assert.doesNotMatch(await taskStatus(env),/令牌被拒绝/)
})

test('anonymous rate limiting remains in force even with missed-run recovery enabled',async t=>{
  t.mock.method(Date,'now',()=>sunday)
  const {env,posted}=fixture(t)
  await bind(env)
  const fallback=t.mock.fn(env.github)
  fallback.mock.mockImplementationOnce(async()=>new Response(null,{status:403,headers:{
    'X-RateLimit-Remaining':'0','X-RateLimit-Reset':String((sunday+25*60000)/1000)}}))
  const config={...env,GITHUB_READ_TOKEN:crypto.randomUUID(),github:(_url,opts)=>
    opts.headers.Authorization?new Response(null,{status:401}):fallback()}
  await assert.rejects(timer(config,0))
  assert.match(await taskStatus(config),/令牌.*限流/)
  for(const minute of [3,8,10,20])await timer(config,minute)
  assert.equal(fallback.mock.callCount(),1)
  assert.equal(posted.length,0)
  await timer(config,30)
  assert.equal(posted.length,2)
})
