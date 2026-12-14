import test from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.mjs'
import {database} from './db.mjs'
import baseline from '../../data/index.json' with {type:'json'}
import {scan} from '../src/upstream.mjs'

const schedule={cron:'0 10 * * SUN',scheduledTime:Date.UTC(2026,11,13,10,0)}
const fixture=()=>({
  DB:database(),BOT_USERNAME:'PeriodicalLibraryTest_bot',DIRECT_SCAN:'enabled',
  github:async()=>Response.json({truncated:true,tree:[]}),
  sourceFetch:async()=>new Response(null,{status:404}),
  transport:async()=>assert.fail('unexpected Telegram request')
})
test('a failed Sunday check retains the last good snapshot and skips publication',async()=>{
  const env={...fixture(),CHANNEL_WEEKLY:'enabled'}
  await env.DB.prepare('INSERT INTO catalog_snapshot VALUES(1,?)').bind(JSON.stringify(baseline)).run()
  await assert.rejects(worker.scheduled(schedule,env))
  assert.equal(await env.DB.prepare('SELECT payload FROM catalog_snapshot').first('payload'),JSON.stringify(baseline))
  assert.match(await env.DB.prepare("SELECT result FROM task_status WHERE task='scan'").first('result'),/失败/)
})
test('disabled scan or unrelated timers never contact upstream',async()=>{
  const env={...fixture(),github:async()=>assert.fail('unexpected scan')}
  await worker.scheduled(schedule,{...env,DIRECT_SCAN:''})
  await worker.scheduled({...schedule,cron:'23 * * * *'},env)
})
test('daily scan stores a valid complete index and reports the check separately from issue dates', async()=>{
  const env=fixture()
  const tree=baseline.issues.flatMap(i=>[
    {type:'tree',path:i.source_url.split('/tree/master/')[1]},
    ...Object.values(i.assets).map(a=>({...a,type:'blob',mode:'100644'}))
  ])
  const github=async()=>Response.json({sha:'a'.repeat(40),truncated:false,tree})
  await worker.scheduled({...schedule,cron:'11 2 * * *'},{...env,github})
  const result=JSON.parse(await env.DB.prepare('SELECT payload FROM catalog_snapshot').first('payload'))
  assert.equal(result.issues.length,baseline.issues.length)
  assert.match(await env.DB.prepare("SELECT result FROM task_status WHERE task='scan'").first('result'),/172/)
})
async function pinned(t,settings={}){
  const env={...fixture(),...settings}, sends=[]
  t.after(()=>env.DB.close())
  const chat={id:-1001234567890,type:'channel',title:'外刊test',
    ...(settings.DEPLOYMENT==='production'?{username:'the_econimist_weekly'}:{})}
  await env.DB.prepare("INSERT INTO test_channel(id,chat_id,state,message_id) VALUES(1,?,'pinned',1)").bind(chat.id).run()
  const tree=baseline.issues.flatMap(i=>[
    {type:'tree',path:i.source_url.split('/tree/master/')[1]},
    ...Object.values(i.assets).map(a=>({...a,type:'blob',mode:'100644'}))
  ])
  const path='01_economist/te_2027.01.02'
  const live={...env,CHANNEL_WEEKLY:'enabled',BOT_TOKEN:crypto.randomUUID(),ADMIN_USER_ID:'42',
    REPORT_CRON:'37 11 * * SUN',
    github:async()=>Response.json({sha:'b'.repeat(40),truncated:false,tree:[...tree,{type:'tree',path},
      {type:'blob',mode:'100644',size:100,path:path+'/TheEconomist.2027.01.02.pdf'}]}),
    transport:async(url,opts)=>{
      const method=url.split('/').at(-1),body=JSON.parse(opts.body)
      if(method==='sendMessage') sends.push(body)
      return Response.json({ok:true,result:{getMe:{id:7,username:env.BOT_USERNAME},getChat:chat,
        getChatMember:body.user_id===42?{status:'creator'}:{status:'administrator',can_post_messages:true,can_edit_messages:true},
        sendMessage:{message_id:9}}[method]})
    }}
  return {live,sends,chat}
}
test('production migration excludes exactly the two requested issues from its baseline',async t=>{
  const {live,sends}=await pinned(t,{DEPLOYMENT:'production',BOT_USERNAME:'Economist_push_bot',
    CHANNEL_ID:'-1001234567890',PRODUCTION_LINK_ORIGIN:'https://production.example.test',CHANNEL_LINK_ORIGIN:'https://production.example.test'})
  const production={...live,github:async()=>{
    const remote=await (await live.github()).json()
    return Response.json({...remote,tree:remote.tree.slice(0,-2)})
  }}
  await worker.scheduled(schedule,production)
  await worker.scheduled(schedule,production)
  assert.equal(sends.length,2)
  const urls=sends.map(s=>s.reply_markup.inline_keyboard.flat()
    .find(b=>b.url.startsWith('https://t.me/Economist_push_bot?start=ch_')).url)
  assert.deepEqual(urls,['new_yorker_2026-12-14','economist_2026-12-12']
    .map(id=>'https://t.me/Economist_push_bot?start=ch_'+id))
  assert.doesNotMatch(JSON.stringify(sends),/PeriodicalLibraryTest_bot|外刊test/)
})
test('Sunday 18:00 Shanghai posts only to the pinned test channel, never by DM',async t=>{
  const {live,sends,chat}=await pinned(t)
  const env=live
  for(const cron of ['11 2 * * *',live.REPORT_CRON,'7 11 * * SUN']) await worker.scheduled({...schedule,cron},live)
  assert.equal(sends.length,0)
  const {tasks}=await import('../src/schedule.mjs')
  const newer=JSON.parse(await env.DB.prepare('SELECT payload FROM catalog_snapshot').first('payload'))
  await tasks(live,schedule,newer)
  await tasks(live,schedule,newer)
  assert.deepEqual(sends.map(s=>s.chat_id),[chat.id])
  assert.equal(sends[0].disable_notification,true)
  assert.match(sends[0].reply_markup.inline_keyboard[0][0].url,/ch_economist_2027-01-02$/)
  const more={...baseline.issues.find(i=>i.magazine_id==='economist'),issue_id:'economist_2027-01-09',publication_date:'2027-01-09',assets:{}}
  await env.DB.prepare('UPDATE catalog_snapshot SET payload=?').bind(JSON.stringify({...newer,issues:[more,...newer.issues]})).run()
  await env.DB.prepare("UPDATE week_plan SET ids=json_insert(ids,'$[#]',?)").bind(more.issue_id).run()
  const resumed={...live,github:async()=>assert.fail('must reuse the saved weekly snapshot')}
  const follow={cron:'1-9 10 * * SUN',scheduledTime:schedule.scheduledTime+60000}
  const history=baseline
  await tasks(resumed,follow,history)
  await tasks(resumed,follow,history)
  assert.equal(sends.length,2)
  assert.match(sends[1].text,/2 \/ 2/)
})

const tick=(env,minutes=0)=>worker.scheduled({
  cron:minutes===0?schedule.cron:'1-9 10 * * SUN',
  scheduledTime:schedule.scheduledTime+minutes*60000
},env)
const temporary=()=>new Response('sensitive upstream diagnostics',{status:503})
const deferred=(env,minutes)=>worker.scheduled({
  cron:'10,20,30,40,50 10,11 * * SUN',
  scheduledTime:schedule.scheduledTime+minutes*60000
},env)
test('late backoff is bounded to Sunday 19:10 Shanghai, and never runs unprompted',async t=>{
  const {live,sends}=await pinned(t)
  let attempts=0
  const failing={...live,github:async()=>{attempts++;return temporary()}}
  for(const minute of [10,20,70]) await deferred(failing,minute)
  assert.equal(attempts,0)
  await assert.rejects(tick(failing))
  for(const minute of [10,20,30,40,50,60,70,80,90,100,110]){
    await Promise.allSettled([deferred(failing,minute),deferred(failing,minute)])
  }
  assert.equal(attempts,7)
  assert.equal(sends.length,0)
})
test('a long rate limit waits for the first available scheduled retry',async t=>{
  t.mock.method(Date,'now',()=>schedule.scheduledTime)
  const {live,sends}=await pinned(t)
  let attempts=0
  const reset=(schedule.scheduledTime+53*60000)/1000
  const delayed={...live,github:async(...args)=>++attempts===1?new Response(null,{
    status:403,headers:{'X-RateLimit-Remaining':'0','X-RateLimit-Reset':String(reset)}
  }):live.github(...args)}
  await assert.rejects(tick(delayed))
  for(const minute of [3,8]) await tick(delayed,minute)
  for(const minute of [10,20,30,40,50]) await deferred(delayed,minute)
  assert.equal(attempts,1)
  await Promise.all([deferred(delayed,70),deferred(delayed,70)])
  assert.equal(attempts,2)
  assert.equal(sends.length,1)
})
test('Sunday retries once per eligible minute, never using a stale daily snapshot',async t=>{
  const {live,sends}=await pinned(t)
  await worker.scheduled({...schedule,cron:'11 2 * * *'},live)
  let attempts=0
  const failing={...live,github:async()=>{attempts++;return temporary()}}
  const failed=await scan({github:temporary},baseline).catch(e=>e)
  await assert.rejects(tick(failing))
  const status=await live.DB.prepare("SELECT result FROM task_status WHERE task='scan'").first('result')
  assert.ok(failed.safeReason && status.includes(failed.safeReason))
  assert.doesNotMatch(status,/sensitive/)
  for(const minute of [0,1,2,3,3,4,5,6,7,8,8,9,10,63,7*24*60+3]){
    await Promise.allSettled([tick(failing,minute),tick(failing,minute)])
    assert.equal(attempts,minute<3?1:minute<8?2:3)
  }
  assert.equal(attempts,3)
  assert.deepEqual(sends,[])
  assert.equal(await live.DB.prepare('SELECT week FROM week_plan').first(),null)
})

test('a fresh successful retry starts a single weekly plan and stops further retries',async t=>{
  const {live,sends}=await pinned(t)
  let attempts=0
  const recovering={...live,github:async(...args)=>++attempts===1?temporary():live.github(...args)}
  await assert.rejects(tick(recovering))
  await tick(recovering,0)
  assert.equal(attempts,1)
  await Promise.all([tick(recovering,3),tick(recovering,3)])
  assert.equal(sends.length,1)
  for(const minute of [0,3,4,8,9]) await tick(recovering,minute)
  assert.equal(attempts,2)
  assert.equal(sends.length,1)
  assert.match(sends[0].text,/2027\.01\.02/)
  assert.match(await live.DB.prepare("SELECT result FROM task_status WHERE task='scan'").first('result'),/检查完成/)
})

test('a weekly rate limit skips early slots, respecting its reset timestamp',async t=>{
  t.mock.method(Date,'now',()=>schedule.scheduledTime)
  const {live,sends}=await pinned(t)
  let attempts=0
  const reset=(schedule.scheduledTime+5*60000)/1000
  const delayed={...live,github:async(...args)=>++attempts===1?new Response(null,{
    status:403,headers:{'X-RateLimit-Remaining':'0','X-RateLimit-Reset':String(reset)}
  }):live.github(...args)}
  await assert.rejects(tick(delayed))
  await tick(delayed,3)
  assert.equal(attempts,1)
  await tick(delayed,8)
  assert.equal(attempts,2)
  assert.equal(sends.length,1)
})

test('a daily failure alone cannot authorize a weekly retry',async t=>{
  const {live,sends}=await pinned(t)
  let attempts=0
  const failing={...live,github:async()=>{attempts++;return temporary()}}
  await assert.rejects(worker.scheduled({...schedule,cron:'11 2 * * *'},failing))
  for(const minute of [3,8]) await tick(failing,minute)
  assert.equal(attempts,1)
  assert.equal(sends.length,0)
})

test('permanent failures and resets beyond the last slot do not retry',async t=>{
  t.mock.method(Date,'now',()=>schedule.scheduledTime)
  const permanent=()=>new Response(null,{status:401})
  const reset=()=>new Response(null,{status:429,headers:{'retry-after':'4300'}})
  for(const rejected of [permanent,reset]){
    const {live,sends}=await pinned(t)
    let attempts=0
    const failure={...live,github:async()=>{attempts++;return rejected()}}
    await assert.rejects(tick(failure))
    for(const minute of [3,8]) await tick(failure,minute)
    for(const minute of [10,20,30,40,50,70,80]) await deferred(failure,minute)
    assert.equal(attempts,1)
    assert.equal(sends.length,0)
  }
})

test('stale pending plan without a fresh scan cannot trigger sends after failure',async t=>{
  const {live,sends}=await pinned(t)
  await worker.scheduled({...schedule,cron:'11 2 * * *'},live)
  await live.DB.prepare('INSERT INTO week_plan VALUES(?,?)')
    .bind('2026-12-07',JSON.stringify(['economist_2027-01-02'])).run()
  const broken={...live,github:temporary}
  await assert.rejects(tick(broken))
  await tick(broken,1)
  assert.equal(sends.length,0)
})

function multipleIssues(live){
  return {...live,github:async()=>{
    const original=await (await live.github()).json()
    const extra=Array.from({length:7},(_,n)=>({
      type:'tree',path:'01_economist/te_2027.01.'+(n+10)
    }))
    return Response.json({...original,tree:[...original.tree,...extra]})
  }}
}
test('replaying the same continuation never consumes another batch',async t=>{
  const {live,sends}=await pinned(t)
  const multiple=multipleIssues(live)
  await tick(multiple)
  assert.equal(sends.length,3)
  await tick(multiple,1)
  await tick(multiple,1)
  assert.equal(sends.length,6)
  await tick(multiple,2)
  assert.equal(sends.length,8)
  assert.equal(new Set(sends.map(p=>p.text)).size,8)
})

const continued=(env,minutes)=>worker.scheduled({
  cron:'1-9,11-19 10,11 * * SUN',
  scheduledTime:schedule.scheduledTime+minutes*60000
},env)
test('the final 19:10 retry may continue its plan at 19:11 without rescanning',async t=>{
  t.mock.method(Date,'now',()=>schedule.scheduledTime)
  const {live,sends}=await pinned(t)
  const multiple=multipleIssues(live)
  let attempts=0
  const delayed={...live,github:async()=>++attempts===1?
    new Response(null,{status:429,headers:{'retry-after':'4000'}}):multiple.github()}
  await assert.rejects(tick(delayed))
  for(const minute of [1,3,8,11,19,61,63,68,69]) await continued(delayed,minute)
  assert.equal(attempts,1)
  assert.equal(sends.length,0)
  await deferred(delayed,70)
  assert.equal(sends.length,3)
  await Promise.all([continued(delayed,71),continued(delayed,71)])
  assert.equal(sends.length,6)
  await continued(delayed,79)
  assert.equal(sends.length,8)
  assert.equal(attempts,2)
})

test('the new follow cron retries at 18:03 and allows a continuation at 19:01',async t=>{
  const {live,sends}=await pinned(t)
  const multiple=multipleIssues(live)
  let attempts=0
  const delayed={...live,github:async()=>++attempts===1?temporary():multiple.github()}
  await assert.rejects(tick(delayed))
  await continued(delayed,3)
  assert.equal(sends.length,3)
  await continued(delayed,11)
  assert.equal(sends.length,6)
  await continued(delayed,61)
  assert.equal(sends.length,8)
  assert.equal(attempts,2)
})

const unified=(env,minute)=>worker.scheduled({
  cron:'0-20,30,40,50 10,11 * * SUN',scheduledTime:schedule.scheduledTime+minute*60000
},env)
test('unified Sunday cron shares reservations with legacy names and ignores invalid windows',async t=>{
  const {live,sends}=await pinned(t)
  const multiple=multipleIssues(live)
  let attempts=0
  const active={...live,github:async()=>{attempts++;return multiple.github()}}
  await Promise.all([unified(active,0),tick(active)])
  assert.equal(attempts,1)
  assert.equal(sends.length,3)
  for(const minute of [-60,10,20,21,30,40,50,59,60,70,80,90,100,110,120,1440])
    await unified(active,minute)
  assert.equal(attempts,1)
  assert.equal(sends.length,3)
  await unified(active,1)
  await tick(active,1)
  assert.equal(sends.length,6)
  await unified(active,61)
  assert.equal(sends.length,8)
})
test('unified Sunday cron retries at 18:03, 18:08, the permitted backoff slots and resumes at 19:11',async t=>{
  const {live,sends}=await pinned(t)
  const multiple=multipleIssues(live)
  let attempts=0
  const failing={...live,github:async()=>++attempts<9?temporary():multiple.github()}
  for(const minute of [0,3,8,10,20,30,40,50]) await assert.rejects(unified(failing,minute))
  for(const minute of [51,59,60,61,69]) await unified(failing,minute)
  assert.equal(attempts,8)
  assert.equal(sends.length,0)
  await unified(failing,70)
  assert.equal(sends.length,3)
  await unified(failing,71)
  assert.equal(sends.length,6)
  await unified(failing,79)
  assert.equal(sends.length,8)
  assert.equal(attempts,9)
})
test('unified 19:00 and non-Sunday timers cannot run a check even if publication is disabled',async t=>{
  const {live}=await pinned(t)
  let attempts=0
  const disabled={...live,CHANNEL_WEEKLY:'disabled',github:async()=>{attempts++;return live.github()}}
  for(const minute of [1,10,19,60,70,80,110,1440]) await unified(disabled,minute)
  assert.equal(attempts,0)
  await unified(disabled,0)
  assert.equal(attempts,1)
})
