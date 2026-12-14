import test from 'node:test'
import assert from 'node:assert/strict'
import catalog from '../../data/index.json' with {type:'json'}
import {readerAssets,redirect} from '../src/links.mjs'
import worker from '../src/index.mjs'
import {database} from './db.mjs'

const origin='https://production.example.test'
const settings={DEPLOYMENT:'production',BOT_USERNAME:'Economist_push_bot',CHANNEL_ID:'-1001234567890',
  PRODUCTION_LINK_ORIGIN:origin,CHANNEL_LINK_ORIGIN:origin,READER_LINKS:'enabled',ANALYTICS_HMAC_SECRET:crypto.randomUUID()}
const item=catalog.issues.find(i=>i.issue_id==='economist_2026-11-28')
const assets=(issue=item,env=settings,sha=catalog.source_sha)=>readerAssets(env,issue,sha)
const replace=(field,value)=>({...item,assets:{...item.assets,pdf:{...item.assets.pdf,[field]:value}}})

test('every indexed format gets a matching reader link and size, independent of channel publication',async()=>{
  for(const issue of catalog.issues){
    const files=await assets(issue)
    assert.deepEqual(Object.keys(files).sort(),[...issue.formats].sort(),issue.issue_id)
    for(const [format,file] of Object.entries(files)){
      assert.equal(file.size,issue.assets[format].size)
      assert.ok(file.link.startsWith(origin+'/r/'))
      assert.equal((await redirect(new Request(file.link,{method:'HEAD'}),settings,async()=>catalog))
        .headers.get('location'),'https://raw.githubusercontent.com/hehonghui/awesome-english-ebooks/'+catalog.source_sha+'/'+issue.assets[format].path)
    }
  }
})

test('reader mode requires a production opt-in, valid signing key and vetted catalog assets',async()=>{
  for(const override of [{READER_LINKS:'disabled'},{DEPLOYMENT:'test'},{ANALYTICS_HMAC_SECRET:undefined},
    {ANALYTICS_HMAC_SECRET:'short'},{CHANNEL_LINK_ORIGIN:'https://example.org'},{PRODUCTION_LINK_ORIGIN:undefined}]){
    assert.deepEqual(await assets(item,{...settings,...override}),{})
  }
  assert.deepEqual(await assets(item,settings,'main'),{})
  assert.deepEqual(await assets({...item,rights_status:'denied'}),{})
  for(const other of [replace('path','../foo.pdf'),replace('size',0),replace('path',item.assets.epub.path)]){
    assert.equal((await assets(other)).pdf,undefined)
  }
})

test('signature binds issue and format, while current catalog can withdraw a signed file',async()=>{
  const {pdf:{link}}=await assets()
  const get=(url,issues=[item],opts={})=>redirect(new Request(url,opts),settings,
    async()=>({...catalog,issues}))
  for(const url of [link.replace('.pdf','.mobi'),link.replace('11-28','12-05'),
    link.replace('/r/','/d/'),link.replace(/\/r\/./,'/r/z'),link.replace(origin,'https://example.org')]){
    assert.equal((await get(url,catalog.issues)).status,404)
  }
  assert.equal((await get(link,[item],{method:'POST'})).status,404)
  for(const issues of [[],[{...item,rights_status:'denied'}],[replace('path','bad')]]){
    assert.equal((await get(link,issues)).status,404)
  }
  const config={...settings,DIRECT_SCAN:'enabled',DB:{prepare(){throw Error('offline')}}}
  assert.equal((await worker.fetch(new Request(link,{method:'HEAD'}),config)).status,503)
  const busy={...settings,LIMITER:{limit:async()=>({success:false})}}
  assert.equal((await worker.fetch(new Request(link),busy)).status,429)
})

test('only genuine GET requests count, separately from channel visits and direct deliveries',async t=>{
  const DB=database()
  t.after(()=>DB.close())
  const {pdf:{link}}=await assets()
  for(const opts of [{method:'HEAD'},{headers:{'User-Agent':'TelegramBot'}},
    {headers:{'Sec-Purpose':'prefetch'}},{headers:{Purpose:'prefetch'}},{}]){
    const result=await worker.fetch(new Request(link,opts),{...settings,DB})
    assert.equal(result.status,302)
    assert.equal(result.headers.get('cache-control'),'no-store')
    assert.equal(result.headers.get('referrer-policy'),'no-referrer')
  }
  assert.deepEqual(DB.prepare('SELECT event_name,total FROM daily_totals').all().results,
    [{event_name:'reader_link_pdf',total:1}])
  assert.deepEqual(DB.prepare('SELECT * FROM analytics_gaps').all().results,[])
})

test('counter write failures on both routes keep 302 and mark the affected Beijing day only once',async t=>{
  const DB=database()
  t.after(()=>DB.close())
  const {pdf:{link}}=await assets()
  const key=crypto.randomUUID().replaceAll('-','')
  const channel=origin+'/d/'+key+'/'+item.issue_id+'.pdf'
  await DB.prepare('INSERT INTO test_digest(week,issues,message_id,link_key) VALUES(?,?,1,?)')
    .bind('2026-11-23#01',JSON.stringify([item.issue_id]),key).run()
  const boundary=Date.parse('2026-12-14T00:00:00+08:00')
  t.mock.timers.enable({apis:['Date'],now:boundary-1})
  const visit=async(url,options)=>{
    const result=await worker.fetch(new Request(url,options),{...settings,DB})
    assert.equal(result.status,302)
    assert.equal(result.headers.get('location'),'https://raw.githubusercontent.com/hehonghui/awesome-english-ebooks/'+catalog.source_sha+'/'+item.assets.pdf.path)
  }
  await visit(link)
  await DB.exec("CREATE TRIGGER fail_visit BEFORE INSERT ON daily_totals BEGIN SELECT RAISE(ABORT,'failed insert'); END")
  await visit(link,{method:'HEAD'})
  await visit(channel,{headers:{'User-Agent':'TelegramBot'}})
  const gaps=()=>DB.prepare('SELECT day FROM analytics_gaps ORDER BY day').all().results
  assert.deepEqual(gaps(),[])
  await visit(channel)
  await visit(channel)
  const yesterday={day:boundary/1000-86400}
  assert.deepEqual(gaps(),[yesterday])
  t.mock.timers.setTime(boundary)
  await visit(link)
  assert.deepEqual(gaps(),[yesterday,{day:boundary/1000}])
  assert.deepEqual(DB.prepare('SELECT * FROM daily_totals').all().results,
    [{day:'2026-12-13',event_name:'reader_link_pdf',total:1}])
})

test('a synchronous prepare error or unsuccessful D1 result cannot block downloads',async t=>{
  const {epub:{link}}=await assets()
  for(const failure of [()=>{throw Error('prepare failed')},
    ()=>({bind:()=>({run:async()=>({success:false})})})]){
    const db=database()
    t.after(()=>db.close())
    const DB={prepare:sql=>sql.includes('daily_totals')?failure():db.prepare(sql)}
    assert.equal((await worker.fetch(new Request(link),{...settings,DB})).status,302)
    assert.equal(await db.prepare('SELECT count(*) n FROM analytics_gaps').first('n'),1)
  }
})

test('if both writes fail the reader still redirects and warnings contain no private details',async t=>{
  const {pdf:{link}}=await assets()
  const warn=t.mock.method(console,'warn',()=>{})
  const prepare=t.mock.fn(()=>{throw Error('private diagnostic '+link)})
  const response=await worker.fetch(new Request(link),{...settings,DB:{prepare}})
  assert.equal(response.status,302)
  assert.equal(prepare.mock.callCount(),2)
  assert.equal(warn.mock.callCount(),1)
  assert.doesNotMatch(JSON.stringify(warn.mock.calls[0].arguments),/private diagnostic|workers.dev|\/r\//)
})
