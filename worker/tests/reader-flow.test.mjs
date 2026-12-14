import test from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.mjs'
import {report} from '../src/analytics.mjs'
import {database} from './db.mjs'
import catalog from '../../data/index.json' with {type:'json'}
import magazines from '../../config/magazines.json' with {type:'json'}

const origin='https://production.example.test'
const raw='https://raw.githubusercontent.com/hehonghui/awesome-english-ebooks/'+catalog.source_sha+'/'
const sample=[
  'economist_2026-11-28','economist_2026-12-05','economist_2026-12-12',
  'new_yorker_2026-12-14','atlantic_2026-09','wired_2026-12',
]
const find=id=>catalog.issues.find(row=>row.issue_id===id)
const buttons=card=>card.reply_markup.inline_keyboard.flat()
const cache=(env,ref,handle)=>env.DB.prepare('INSERT INTO document_cache(ref,file_id) VALUES(?,?)')
  .bind(ref,handle).run()

function setup(t){
  const DB=database()
  t.after(()=>DB.close())
  t.mock.method(globalThis,'fetch',async()=>{throw Error('unexpected external request')})
  const calls=[]
  const env={DB,DEPLOYMENT:'production',BOT_USERNAME:'Economist_push_bot',CHANNEL_ID:'-1001234567890',
    PRODUCTION_LINK_ORIGIN:origin,CHANNEL_LINK_ORIGIN:origin,PERSONAL_READING:'enabled',READER_LINKS:'enabled',ADMIN_USER_ID:'42',
    BOT_TOKEN:crypto.randomUUID(),WEBHOOK_SECRET:crypto.randomUUID(),ANALYTICS_HMAC_SECRET:crypto.randomUUID(),
    sourceFetch:async()=>new Response(null,{status:404}),
    transport:async (url,opts)=>{
      const method=url.split('/').at(-1)
      const body=JSON.parse(opts.body)
      calls.push({method,...body})
      const photo=body.photo?[{file_id:body.photo}]:undefined
      const document=body.document?{file_id:body.document}:undefined
      return Response.json({ok:true,result:{message_id:10,photo,document}})
    }}
  let nextId=0
  async function open({text='',data='',user=77,config=env}){
    const id=++nextId
    const message={message_id:id,chat:{type:'private',id:user},from:{id:user},text}
    const input=data?{callback_query:{message,data,from:message.from,id:String(id)}}:{message}
    const start=calls.length
    const result=await worker.fetch(new Request(origin+'/webhook',{method:'POST',
      headers:{'X-Telegram-Bot-Api-Secret-Token':env.WEBHOOK_SECRET},
      body:JSON.stringify({...input,update_id:id})}),config)
    assert.equal(result.status,200)
    const replies=calls.slice(start).filter(c=>['sendMessage','sendPhoto','editMessageText','sendDocument'].includes(c.method))
    assert.equal(replies.length,1)
    assert.equal(replies[0].chat_id,user)
    return replies[0]
  }
  return {env,open,calls}
}

async function assertLinks(env,card,issue){
  const links=buttons(card).filter(b=>b.url?.startsWith(origin+'/r/'))
  assert.doesNotMatch(JSON.stringify(buttons(card)),/file:|admin:/)
  assert.equal(links.length,issue.formats.length,issue.issue_id+' must expose every indexed format')
  for(const format of issue.formats){
    const button=links.find(b=>new URL(b.url).pathname.endsWith('.'+format))
    assert.ok(button,issue.issue_id+' missing '+format)
    assert.ok(button.text.toLowerCase().includes(format))
    for(const method of ['HEAD','GET']){
      const response=await worker.fetch(new Request(button.url,{method}),env)
      assert.equal(response.status,302)
      assert.equal(response.headers.get('location'),raw+issue.assets[format].path)
    }
  }
  return links[0].url
}

for(const id of sample){
  test('reader search, issue button and channel start serve matching cover and formats for '+id,async t=>{
    const {env,open}=setup(t)
    const issue=find(id)
    const magazine=magazines.find(m=>m.id===issue.magazine_id)
    const photo='cover_'+id
    await cache(env,'cover/'+catalog.source_sha+'/'+issue.assets.epub.path,photo)
    for(const request of [{text:magazine.name+' '+issue.publication_date},{data:'issue:'+id},{text:'/start ch_'+id}]){
      const card=await open(request)
      assert.equal(card.method,'sendPhoto')
      assert.equal(card.photo,photo)
      assert.ok(card.caption.includes(magazine.name))
      await assertLinks(env,card,issue)
    }
  })
}

test('missing cover still serves reader links, disabled mode revokes old links and hides new ones',async t=>{
  const {env,open}=setup(t)
  const issue=find(sample[2])
  const text='/start ch_'+issue.issue_id
  const card=await open({text})
  assert.equal(card.method,'sendMessage')
  const url=await assertLinks(env,card,issue)
  assert.equal((await worker.fetch(new Request(url.replace(origin,'https://example.test')),env)).status,404)
  for(const READER_LINKS of ['disabled',undefined]){
    const config={...env,READER_LINKS}
    const fallback=await open({text,config})
    assert.doesNotMatch(JSON.stringify(buttons(fallback)),/\/r\/|file:|admin:/)
    assert.equal((await worker.fetch(new Request(url),config)).status,404)
  }
})

test('production snapshot loss keeps browsing but cannot restore withdrawn links or covers',async t=>{
  const {env,open}=setup(t)
  const config={...env,DIRECT_SCAN:'enabled'}
  const issue=find(sample[0])
  const text='/start ch_'+issue.issue_id
  const save=entry=>env.DB.prepare('INSERT OR REPLACE INTO catalog_snapshot VALUES(1,?)')
    .bind(JSON.stringify({...catalog,issues:[entry]})).run()
  await cache(env,'cover/'+catalog.source_sha+'/'+issue.assets.epub.path,'cover_current')
  await save(issue)
  const url=await assertLinks(config,await open({text,config}),issue)
  const key=crypto.randomUUID().replaceAll('-','')
  await env.DB.prepare('INSERT INTO test_digest(week,issues,link_key,message_id) VALUES(?,?,?,1)')
    .bind('2026-12-07#01',JSON.stringify([issue.issue_id]),key).run()
  const channel=origin+'/d/'+key+'/'+issue.issue_id+'.pdf'
  await save({...issue,rights_status:'denied'})
  for(const sql of ['SELECT 1','DELETE FROM catalog_snapshot','DROP TABLE catalog_snapshot']){
    await env.DB.exec(sql)
    const card=await open({text,config})
    assert.equal(card.method,'sendMessage')
    assert.ok(card.text.includes(issue.publication_date))
    assert.doesNotMatch(JSON.stringify(buttons(card)),/\/r\/|file:/)
    for(const link of [url,channel]){
      const res=await worker.fetch(new Request(link,{method:'HEAD'}),config)
      assert.equal(res.status,sql==='SELECT 1'?404:503)
    }
  }
})

test('forged download callbacks cannot reuse the private admin document cache',async t=>{
  const {env,open,calls}=setup(t)
  const issue=find(sample[0])
  const data='file:'+issue.issue_id+':epub'
  const handle='private_cached_document'
  await cache(env,catalog.source_sha+'/'+issue.assets.epub.path,handle)
  const admin=await open({text:'/start ch_'+issue.issue_id,user:42})
  assert.ok(buttons(admin).some(button=>button.callback_data===data))
  const reader=await open({data})
  assert.doesNotMatch(JSON.stringify(reader),/private_cached_document|file:|admin:/)
  assert.equal(calls.some(call=>call.method==='sendDocument'),false)
  const sent=await open({data,user:42})
  assert.equal(sent.method,'sendDocument')
  assert.equal(sent.document,handle)
})

test('private link opens convert once per reader and issue without adding Telegram sends',async t=>{
  const {env,open}=setup(t)
  const text='/start ch_'+sample[0]
  const urls=async user=>buttons(await open({text,user})).filter(b=>b.url).map(b=>b.url)
  const [a,b]=await urls(77)
  const [again]=await urls(77)
  const [other]=await urls(88)
  const tag=url=>new URL(url).pathname.split('/')[3]
  assert.match(tag(a),/^[a-f0-9]{32}$/)
  assert.equal(tag(a),tag(b))
  assert.notEqual(tag(a),tag(again))
  assert.notEqual(tag(a),tag(other))
  const visit=async(url,opts)=>(await worker.fetch(new Request(url,opts),env)).status
  assert.equal(await visit(a.replace(tag(a),tag(other))),404)
  assert.equal(await visit(a.replace(tag(a)+'/','')),404)
  assert.equal(await visit(other,{method:'HEAD'}),302)
  assert.equal(await visit(other,{headers:{'User-Agent':'TelegramBot'}}),302)
  for(const url of [a,b,again,a]) assert.equal(await visit(url),302)
  for(const mode of ['overview','weekly']){
    const text=await report(env,'week',mode)
    assert.match(text,/Bot 私聊 · GitHub 链接访问 4 次/)
    assert.match(text,/转化率 50\.0%/)
    assert.match(text,/Telegram 下载请求 0 次/)
    assert.match(text,/不代表下载完成/)
    assert.doesNotMatch(text,/数据不完整|\/r\//)
  }
  assert.equal(await visit(other),302)
  assert.match(await report(env,'today'),/转化率 100\.0%/)
  assert.equal(await env.DB.prepare("SELECT count(*) n FROM events WHERE event_name='card_link_open'").first('n'),3)
})

test('when click attribution fails a valid link works and conversion is marked unavailable',async t=>{
  const {env,open}=setup(t)
  const url=buttons(await open({text:'/start ch_'+sample[0]})).find(b=>b.url).url
  await env.DB.exec("CREATE TRIGGER drop_click BEFORE INSERT ON events WHEN NEW.event_name='card_link_open' BEGIN SELECT RAISE(ABORT,'offline'); END")
  assert.equal((await worker.fetch(new Request(url),env)).status,302)
  const text=await report(env,'today')
  assert.match(text,/数据不完整/)
  assert.match(text,/转化率 —/)
  assert.match(text,/Bot 私聊 · GitHub 链接访问 1 次/)
})

test('a fast reader can click before the message receipt and view are persisted',async t=>{
  const {env,open}=setup(t)
  const config={...env,transport:async(url,opts)=>{
    const response=await env.transport(url,opts)
    const card=JSON.parse(opts.body)
    const link=buttons(card).find(b=>b.url).url
    assert.equal((await worker.fetch(new Request(link),env)).status,302)
    return response
  }}
  await open({text:'/start ch_'+sample[0],config})
  assert.match(await report(env,'today'),/转化率 100\.0%/)
  const click=await env.DB.prepare("SELECT * FROM events WHERE event_name='card_link_open'").first()
  assert.equal(click.anonymous_user_id,'')
  assert.equal(click.update_id,0)
})

test('a forwarded link outside the original day never attributes a click to another card',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-12T15:55:00Z')})
  const {env,open}=setup(t)
  const text='/start ch_'+sample[0]
  const first=buttons(await open({text})).find(b=>b.url).url
  t.mock.timers.tick(600000)
  assert.equal((await worker.fetch(new Request(first),env)).status,302)
  assert.match(await report(env,'today'),/活跃 0 人/)
  await open({text})
  assert.doesNotMatch(await report(env,'today'),/转化率 100\.0%/)
  assert.match(await report(env,'week'),/转化率 100\.0%/)
})
