import test from 'node:test'
import assert from 'node:assert/strict'
import {database} from './db.mjs'
import {syncCommands} from '../src/menu.mjs'
import {personalAssets} from '../src/personal.mjs'
import {redirect} from '../src/links.mjs'
import {cover,publish} from '../src/issue-post.mjs'
import worker from '../src/index.mjs'
import catalog from '../../data/index.json' with {type:'json'}
import magazines from '../../config/magazines.json' with {type:'json'}

const origin='https://production.example.test'
const channel='-1001234567890'
const issue=catalog.issues.find(row=>row.assets?.epub)
const invalid=[
  {DEPLOYMENT:'test'},{DEPLOYMENT:undefined},{BOT_USERNAME:'PeriodicalLibraryTest_bot'},
  {CHANNEL_ID:'123'},{CHANNEL_LINK_ORIGIN:'https://example.test'},{PRODUCTION_LINK_ORIGIN:undefined},
]
function fixture(t){
  const calls=[]
  const DB=database()
  t.after(()=>DB.close())
  const me='Economist_push_bot'
  const env={DB,DEPLOYMENT:'production',BOT_USERNAME:me,PRODUCTION_LINK_ORIGIN:origin,CHANNEL_LINK_ORIGIN:origin,CHANNEL_ID:channel,
    BOT_TOKEN:crypto.randomUUID(),ADMIN_USER_ID:'42',WEBHOOK_SECRET:crypto.randomUUID(),
    PERSONAL_READING:'enabled',ANALYTICS_HMAC_SECRET:crypto.randomUUID(),
    sourceFetch:async()=>new Response(null,{status:404}),
    transport:async (url,opts)=>{
      const method=url.split('/').at(-1)
      const body=JSON.parse(opts.body)
      calls.push({method,...body})
      if(method==='getMyCommands') return Response.json({ok:true,result:calls.find(c=>
        c.method==='setMyCommands' && c.scope.type===body.scope.type).commands})
      const result={getMe:{id:55,username:me},sendMessage:{message_id:10},
        sendDocument:{message_id:11,document:{file_id:body.document}}}
      return Response.json({ok:true,result:result[method]??true})
    }}
  return {env,calls}
}

function webhook(env,id,text,base=origin,user=42){
  const message={from:{id:user},message_id:id,chat:{type:'private',id:user},text}
  return worker.fetch(new Request(base+'/webhook',{method:'POST',
    headers:{'X-Telegram-Bot-Api-Secret-Token':env.WEBHOOK_SECRET},
    body:JSON.stringify({message,update_id:id})}),env)
}

test('production personal access still requires the admin, an opt-in and a permitted issue',t=>{
  const {env}=fixture(t)
  const ctx={env,magazines,sourceSha:catalog.source_sha,userId:42}
  assert.equal(personalAssets(ctx,issue).epub.path,issue.assets.epub.path)
  assert.deepEqual(personalAssets({...ctx,userId:43},issue),{})
  assert.deepEqual(personalAssets(ctx,{...issue,rights_status:'denied'}),{})
  for(const values of [...invalid,{PERSONAL_READING:'disabled'}])
    assert.deepEqual(personalAssets({...ctx,env:{...env,...values}},issue),{})
})

test('production commands are verified, scoped and installed once independently of test state',async t=>{
  const {env,calls}=fixture(t)
  for(const values of invalid) await syncCommands({...env,...values})
  assert.equal(calls.length,0)
  await env.DB.exec("INSERT INTO admin_limits(action,next_at) VALUES('menu_v1',9999999999)")
  await syncCommands(env)
  await syncCommands(env)
  const lists=calls.filter(c=>c.method==='setMyCommands')
  assert.equal(lists.length,2)
  assert.equal(lists[0].commands.some(c=>c.command==='admin'),false)
  assert.deepEqual(lists[1].scope,{type:'chat',chat_id:42})
  assert.ok(lists[1].commands.some(c=>c.command==='admin'))
  assert.equal(calls.filter(c=>c.method==='setChatMenuButton').length,1)
})

test('production webhook refuses untrusted origins and mixed deployments before any outbound calls',async t=>{
  const {env,calls}=fixture(t)
  assert.equal((await webhook(env,1,'/start','https://example.test')).status,404)
  for(const values of invalid) assert.equal((await webhook({...env,...values},1,'/start')).status,404)
  assert.equal(calls.length,0)
  assert.equal((await webhook(env,1,'/start ch_home')).status,200)
  assert.match(calls.at(-1).text,/外刊图书馆/)
  await webhook(env,2,'/start ch_'+issue.issue_id)
  assert.match(JSON.stringify(calls.at(-1)),/file:/)
  await webhook(env,3,'/start ch_'+issue.issue_id,origin,77)
  assert.doesNotMatch(JSON.stringify(calls.at(-1)),/file:/)
  const granted={...env,GRANTS:JSON.stringify({[issue.issue_id]:{approved:true,files:{epub:'example_handle'}}})}
  await webhook(granted,4,'/start ch_dl_epub_'+issue.issue_id,origin,77)
  assert.equal(calls.at(-1).method,'sendDocument')
  assert.equal(calls.at(-1).chat_id,77)
})

test('production links require an exact origin, a posted receipt and live eligibility',async t=>{
  const {env}=fixture(t)
  const key=crypto.randomUUID().replaceAll('-','')
  const url=origin+'/d/'+key+'/'+issue.issue_id+'.epub'
  const run=(link,config=env)=>worker.fetch(new Request(link),config)
  await env.DB.prepare('INSERT INTO test_digest(week,issues,link_key) VALUES(?,?,?)')
    .bind('2026-12-07#01',JSON.stringify([issue.issue_id]),key).run()
  assert.equal((await run(url)).status,404)
  await env.DB.exec('UPDATE test_digest SET message_id=1')
  assert.equal((await run(url.replace(origin,'https://example.test'))).status,404)
  for(const values of invalid) assert.equal((await run(url,{...env,...values})).status,404)
  const denied={...catalog,issues:[{...issue,rights_status:'denied'}]}
  assert.equal((await redirect(new Request(url),env,async()=>denied)).status,404)
  const result=await run(url)
  assert.equal(result.status,302)
  assert.equal(result.headers.get('location'),
    'https://raw.githubusercontent.com/hehonghui/awesome-english-ebooks/'+catalog.source_sha+'/'+issue.assets.epub.path)
})

test('outgoing production posts cannot switch channel or deployment',async t=>{
  const {env,calls}=fixture(t)
  const args={chat_id:Number(channel),text:'Weekly'}
  await assert.rejects(publish(env,null,{...args,chat_id:-100321}))
  for(const values of invalid){
    await assert.rejects(publish({...env,...values},null,args))
    assert.equal(await cover({...env,...values,coverLoader:()=>true},issue,catalog.source_sha),null)
  }
  assert.equal(calls.length,0)
  await publish(env,null,args)
  assert.equal(calls.length,1)
  assert.equal(calls[0].chat_id,Number(channel))
})

test('menu ownership cannot be inferred from a non-bot identity or a test token',async t=>{
  for(const identity of [{username:'Economist_push_bot',is_bot:false},{username:'PeriodicalLibraryTest_bot'}]){
    const {env,calls}=fixture(t)
    const transport=async (url,opts)=>url.endsWith('/getMe') ?
      Response.json({ok:true,result:identity}) : env.transport(url,opts)
    await syncCommands({...env,transport})
    assert.deepEqual(calls,[])
  }
})

test('production channel previews accept only the configured channel and never post',async t=>{
  const {env,calls}=fixture(t)
  await webhook(env,1,'https://t.me/c/987654321/9')
  assert.ok(!calls.some(c=>c.method==='getMe'))
  await webhook(env,2,'https://t.me/c/'+channel.slice(4)+'/9')
  assert.equal(calls.filter(c=>c.method==='getMe').length,1)
  assert.ok(!calls.some(c=>String(c.chat_id)===channel && c.method==='sendMessage'))
  assert.equal(await env.DB.prepare('SELECT * FROM test_channel').first(),null)
  await assert.rejects(worker.scheduled({cron:'weekly'},{...env,DEPLOYMENT:'test'}),/invalid deployment/)
})
