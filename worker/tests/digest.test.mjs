import test from 'node:test'
import assert from 'node:assert/strict'
import {database} from './db.mjs'
import {digest,monday} from '../src/digest.mjs'
import baseline from '../../data/index.json' with {type:'json'}

import worker from '../src/index.mjs'
import {report} from '../src/analytics.mjs'
const now = Date.UTC(2026,11,20,11,7)
test('posted issue links redirect to validated GitHub assets and record aggregate GETs only',async t=>{
  const {env,posts}=await fixture(t)
  const live={...env,PRODUCTION_LINK_ORIGIN:'https://production.example.test',CHANNEL_LINK_ORIGIN:'https://example.test',ANALYTICS_HMAC_SECRET:crypto.randomUUID()}
  const row=baseline.issues.find(i=>i.formats.includes('pdf'))
  const history={issues:baseline.issues.filter(i=>i!==row)}
  await digest(live,baseline,history,now)
  const url=posts()[0].reply_markup.inline_keyboard.flat().find(b=>b.text.includes('PDF')).url
  assert.ok(url.startsWith('https://example.test/d/'))
  const fetchLink=(link,method='GET')=>worker.fetch(new Request(link,{method}),live)
  assert.equal((await fetchLink(url,'HEAD')).status,302)
  assert.equal((await fetchLink(url.replace(row.issue_id,history.issues[0].issue_id))).status,404)
  assert.equal((await fetchLink(url+'x')).status,404)
  const result=await fetchLink(url)
  assert.equal(result.status,302)
  assert.equal(result.headers.get('location'),'https://raw.githubusercontent.com/hehonghui/awesome-english-ebooks/'+baseline.source_sha+'/'+row.assets.pdf.path)
  assert.match(await report(live,'week','downloads'),/GitHub 链接访问 1 次/)
})
const week = 7*86400000
const issue = day => ({issue_id:'economist_'+day,magazine_id:'economist',publication_date:day})
const next = issue('2026-12-19')
const index = {issues:[...baseline.issues,next]}
const chat = {type:'channel',title:'外刊test',id:-1001234567890}
async function fixture(t,overrides={}) {
  const calls=[]
  const env={DB:database(),BOT_USERNAME:'PeriodicalLibraryTest_bot',ADMIN_USER_ID:'42',
    sourceFetch:async()=>new Response(null,{status:404}),
    BOT_TOKEN:crypto.randomUUID(),transport:async (url,opts)=>{
      const method=url.split('/').at(-1),body=JSON.parse(opts.body)
      calls.push({method,...body})
      const result={getMe:{id:7,username:env.BOT_USERNAME},getChat:chat,
        getChatMember:body.user_id===42?{status:'creator'}:
          {status:'administrator',can_post_messages:true,can_edit_messages:true},
        sendMessage:{message_id:55},...overrides}[method]
      if (result instanceof Error) throw result
      return Response.json(result===false?{ok:false,error_code:403}:{ok:true,result})
    }}
  t.after(()=>env.DB.close())
  await env.DB.prepare("INSERT INTO test_channel(id,chat_id,state,message_id) VALUES(1,?,'pinned',11)").bind(chat.id).run()
  return {env,calls,posts:()=>calls.filter(c=>c.method==='sendMessage')}
}

test('no credentials, wrong bot, missing pin, partial index and no changes fail closed',async t=>{
  const {env,calls}=await fixture(t)
  for (const config of [{ADMIN_USER_ID:''},{BOT_USERNAME:'Economist_push_bot'},{BOT_TOKEN:''}])
    await digest({...env,...config},index,baseline,now)
  await digest(env,baseline,baseline,now)
  await digest(env,{issues:[next]},baseline,now)
  await digest(env,index,{issues:[]},now)
  await digest(env,{issues:[...index.issues,next]},baseline,now)
  await digest(env,{issues:[...index.issues,issue('2026-02-30')]},baseline,now)
  await env.DB.exec("UPDATE test_channel SET state='bound'")
  await digest(env,index,baseline,now)
  assert.deepEqual(calls,[])
})
test('verify rejects public channels and missing permissions before posting',async t=>{
  for (const config of [{getChat:{...chat,username:'public'}},{getChatMember:{status:'member'}},
    {getMe:new Error('network')}]){
    const {env,posts}=await fixture(t,config)
    assert.ok(await digest(env,index,baseline,now))
    assert.deepEqual(posts(),[])
  }
})
test('all new issue buttons deep-link to the test bot, atomic concurrency and weekly de-duplication',async t=>{
  const {env,posts}=await fixture(t)
  const more={issues:[...index.issues,issue('2026-12-26')]}
  await Promise.all([digest(env,more,baseline,now),digest(env,more,baseline,now)])
  assert.equal(posts().length,2)
  assert.ok(posts().every(p=>p.chat_id===chat.id && p.disable_notification))
  assert.match(posts()[0].text,/The Economist.*2026\.12\.26/s)
  assert.match(posts()[1].text,/2026\.12\.19/)
  assert.match(posts()[0].reply_markup.inline_keyboard.flat()[0].url,/ch_economist_2026-12-26$/)
  assert.match(posts()[1].reply_markup.inline_keyboard.flat()[0].url,/ch_economist_2026-12-19$/)
  const newer={issues:[...more.issues,issue('2027-01-02')]}
  await digest(env,newer,baseline,now+1000)
  assert.equal(posts().length,2)
  await digest(env,newer,baseline,now+week)
  await digest(env,newer,baseline,now+week*2)
  assert.equal(posts().length,3)
})
test('each issue gets its own matching image and buttons, missing image affects only that issue',async t=>{
  const {env,posts}=await fixture(t)
  const pdf={...next,formats:['pdf','epub']}
  const photos=[]
  const live={...env,GRANTS:JSON.stringify({[pdf.issue_id]:{approved:true,files:{pdf:'samplePDF',epub:'sampleEPUB'}}}),
    coverLoader:async item=>item.issue_id===pdf.issue_id?{bytes:new Uint8Array([1,2]),type:'image/jpeg'}:null,
    transport:async(url,opts)=>{
      if(!url.endsWith('/sendPhoto'))return env.transport(url,opts)
      photos.push(opts.body)
      return Response.json({ok:true,result:{message_id:11}})
    }}
  await digest(live,{issues:[...baseline.issues,pdf,issue('2026-12-18')]},baseline,now)
  assert.equal(photos.length,1)
  const form=photos[0]
  assert.equal(form.get('chat_id'),String(chat.id))
  assert.equal(form.get('disable_notification'),'true')
  assert.equal(form.get('photo').size,2)
  assert.match(form.get('caption'),/The Economist.*2026\.12\.19/s)
  const buttons=JSON.parse(form.get('reply_markup')).inline_keyboard
  assert.deepEqual(buttons[0].map(b=>b.url),['pdf','epub'].map(f=>'https://t.me/PeriodicalLibraryTest_bot?start=ch_dl_'+f+'_'+pdf.issue_id))
  assert.equal(posts().length,1)
  assert.match(posts()[0].text,/2026\.12\.18/)
  assert.doesNotMatch(JSON.stringify(posts()),/samplePDF|ch_dl_/)
})
test('photo rejection falls back once, unknown send never duplicates',async t=>{
  for(const code of [400,500]){
    const {env,posts}=await fixture(t)
    let tries=0
    const live={...env,coverLoader:async()=>({type:'image/png',bytes:new Uint8Array([1])}),
      transport:async(url,opts)=>{
        if(!url.endsWith('/sendPhoto'))return env.transport(url,opts)
        tries++
        return Response.json({ok:false,error_code:code},{status:code})
      }}
    await digest(live,index,baseline,now)
    await digest(live,index,baseline,now)
    assert.equal(tries,1)
    assert.equal(posts().length,code===400?1:0)
  }
})
test('20 new issues can resume in batches without repeating or mixing formats',async t=>{
  const {env,posts}=await fixture(t)
  const rows=Array.from({length:20},(_,n)=>issue('2027-01-'+(n+10)))
  for(let i=0;i<8;i++) await digest(env,{issues:[...baseline.issues,...rows]},baseline,now)
  assert.equal(posts().length,20)
  assert.equal(new Set(posts().map(p=>p.reply_markup.inline_keyboard[0][0].url)).size,20)
})
test('uncertain outcome blocks later sends, explicit refusal can be retried',async t=>{
  for(const failure of [new Error('timeout'),{}]){
    const {env,posts}=await fixture(t,{sendMessage:failure})
    assert.match(await digest(env,index,baseline,now),/核对/)
    await digest(env,index,baseline,now+week)
    assert.equal(posts().length,1)
  }
  const {env,posts}=await fixture(t,{sendMessage:false})
  await digest(env,index,baseline,now)
  await digest(env,index,baseline,now)
  assert.equal(posts().length,2)
})
test('production digest only posts to the configured public channel using the production bot',async t=>{
  const prod={DEPLOYMENT:'production',BOT_USERNAME:'Economist_push_bot',CHANNEL_ID:String(chat.id),
    PRODUCTION_LINK_ORIGIN:'https://production.example.test',CHANNEL_LINK_ORIGIN:'https://production.example.test'}
  const config={getMe:{id:7,username:prod.BOT_USERNAME},getChat:{...chat,username:'the_econimist_weekly'}}
  const {env,calls,posts}=await fixture(t,config)
  await digest({...env,...prod,CHANNEL_ID:'-1009999999999'},index,baseline,now)
  assert.equal(calls.length,0)
  assert.equal(await env.DB.prepare('SELECT week FROM week_plan').first(),null)
  const grant={[next.issue_id]:{approved:true,files:{epub:'sampleEPUB'}}}
  const published={issues:[...baseline.issues,{...next,formats:['epub']}]}
  const production={...env,...prod,GRANTS:JSON.stringify(grant)}
  await digest(production,published,baseline,now)
  await digest(production,published,baseline,now)
  assert.equal(posts().length,1)
  assert.equal(posts()[0].chat_id,chat.id)
  assert.deepEqual(posts()[0].reply_markup.inline_keyboard.flat().map(b=>b.url),
    ['dl_epub_'+next.issue_id,next.issue_id,'home'].map(s=>'https://t.me/Economist_push_bot?start=ch_'+s))
  for (const override of [{getChat:chat},{getMe:{id:7,username:'PeriodicalLibraryTest_bot'}}]){
    const mismatch=await fixture(t,{...config,...override})
    await digest({...mismatch.env,...prod},index,baseline,now)
    assert.deepEqual(mismatch.posts(),[])
  }
})

async function productionFixture(t,overrides={}){
  const deployment={DEPLOYMENT:'production',BOT_USERNAME:'Economist_push_bot',CHANNEL_ID:String(chat.id),
    PRODUCTION_LINK_ORIGIN:'https://production.example.test',CHANNEL_LINK_ORIGIN:'https://production.example.test'}
  const {env,posts,calls}=await fixture(t,{
    getMe:{id:7,username:deployment.BOT_USERNAME},getChat:{...chat,username:'the_econimist_weekly'},...overrides})
  const sent=()=>env.DB.prepare('SELECT week,issues FROM test_digest ORDER BY week').all().results
    .map(row=>[row.week,JSON.parse(row.issues)[0]])
  return {env:{...env,...deployment},posts,calls,sent}
}

const published=(...rows)=>({...baseline,issues:[...baseline.issues,...rows]})
function pdfIssue(day){
  const date=day.replaceAll('-','.')
  const path='01_economist/te_'+date+'/TheEconomist.'+date+'.pdf'
  return {...issue(day),formats:['pdf'],assets:{pdf:{path,size:12345}}}
}

test('production defers empty issues without occupying a slot, then publishes the completed file once',async t=>{
  const {env,posts,sent}=await productionFixture(t)
  const ready=pdfIssue('2026-12-19')
  const waiting=Array.from({length:20},(_,i)=>({...issue('2027-01-'+(i+10)),formats:[],assets:{}}))
  const first=published(...waiting,ready)
  await digest(env,first,baseline,now)
  const plan=await env.DB.prepare('SELECT ids FROM week_plan').first('ids')
  assert.deepEqual(JSON.parse(plan),[ready.issue_id])
  assert.deepEqual(sent(),[[monday(now)+'#01',ready.issue_id]])
  assert.match(posts()[0].text,/1 \/ 1/)
  assert.deepEqual(posts()[0].reply_markup.inline_keyboard[0].map(b=>b.text),['↓ PDF'])
  assert.ok(posts()[0].reply_markup.inline_keyboard[0][0].url.endsWith('/'+ready.issue_id+'.pdf'))
  const filled=pdfIssue(waiting[0].publication_date)
  const updated=published(filled,ready,...waiting.slice(1))
  await digest(env,updated,baseline,now+week)
  await digest(env,updated,baseline,now+week*2)
  assert.equal(posts().length,2)
  assert.deepEqual(sent()[1],[monday(now+week)+'#01',filled.issue_id])
})

test('production never reserves an empty, invalid, or denied download, even with a cover',async t=>{
  const {env,calls,sent}=await productionFixture(t)
  const file=pdfIssue('2026-12-19')
  const coverLoader=t.mock.fn(async()=> 'cached-cover')
  const config={...env,coverLoader}
  for(const row of [{...file,rights_status:'denied'},{...file,assets:{}},
    {...file,assets:{pdf:{...file.assets.pdf,size:0}}},{...file,assets:{pdf:{...file.assets.pdf,path:'other.pdf'}}}]){
    await digest(config,published(row),baseline,now)
  }
  await digest(config,{...published(file),source_sha:'master'},baseline,now)
  const GRANTS=JSON.stringify({[file.issue_id]:{approved:true,files:{pdf:'approvedPdf'}}})
  await digest({...config,GRANTS},published({...file,rights_status:'denied'}),baseline,now)
  assert.equal(coverLoader.mock.callCount(),0)
  assert.deepEqual(calls,[])
  assert.deepEqual(sent(),[])
  assert.equal(await env.DB.prepare('SELECT ids FROM week_plan').first(),null)
})

test('resuming a partially withdrawn plan skips unavailable files and preserves the remaining slot numbers',async t=>{
  const {env,sent,posts}=await productionFixture(t)
  const ready=Array.from({length:5},(_,i)=>pdfIssue('2027-01-'+(19-i)))
  await digest(env,published(...ready),baseline,now)
  const missing={...ready[3],formats:[],assets:{}}
  const revised=published(...ready.slice(0,3),missing,ready[4])
  const result=await digest(env,revised,baseline,now)
  assert.match(result,/4 \/ 5/)
  assert.equal(posts().length,4)
  assert.deepEqual(sent().at(-1),[monday(now)+'#05',ready[4].issue_id])
  await digest(env,published(...ready),baseline,now+week)
  assert.deepEqual(sent().at(-1),[monday(now+week)+'#01',missing.issue_id])
})

test('only transient Telegram verification failures before a plan exists receive a retry ticket',async t=>{
  const rows=published(pdfIssue('2026-12-19'))
  for(const code of [0,408,429,500,401,403]){
    const {env,posts}=await productionFixture(t)
    const failing={...env,transport:async (url,opts)=>{
      if(!url.endsWith('/getMe'))return env.transport(url,opts)
      if(!code)throw Error('network')
      return Response.json({ok:false,error_code:code},{status:code})
    }}
    const onVerifyFailure=t.mock.fn(async()=>{})
    const result=await digest(failing,rows,baseline,now,{onVerifyFailure})
    assert.match(result,/核实|验权/)
    assert.equal(onVerifyFailure.mock.callCount(),[401,403].includes(code)?0:1)
    assert.deepEqual(posts(),[])
    assert.equal(await env.DB.prepare('SELECT ids FROM week_plan').first(),null)
    await env.DB.prepare('INSERT INTO week_plan VALUES(?,?)')
      .bind(monday(now),JSON.stringify([next.issue_id])).run()
    await digest(failing,rows,baseline,now,{onVerifyFailure})
    assert.equal(onVerifyFailure.mock.callCount(),[401,403].includes(code)?0:1)
  }
})

test('identity mismatches, empty weeks and uncertain sends never request a verification retry',async t=>{
  const rows=published(pdfIssue('2026-12-19'))
  for(const overrides of [{getChat:{...chat,username:'wrong_channel'}},{getChatMember:{status:'member'}},
    {sendMessage:new Error('unknown outcome')}]){
    const {env}=await productionFixture(t,overrides)
    const onVerifyFailure=t.mock.fn()
    await digest(env,baseline,baseline,now,{onVerifyFailure})
    await digest(env,rows,baseline,now,{onVerifyFailure})
    assert.equal(onVerifyFailure.mock.callCount(),0)
  }
})
