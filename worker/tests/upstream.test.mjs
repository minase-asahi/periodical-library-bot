import test, {mock} from 'node:test'
import assert from 'node:assert/strict'
import {scan,scanWithStatus} from '../src/upstream.mjs'
import snapshot from '../../data/index.json' with {type:'json'}

const root = 'https://github.com/hehonghui/awesome-english-ebooks/tree/master/'
const folder = path => ({path,type:'tree',mode:'040000'})
const file = (path,size=4000) => ({path,type:'blob',mode:'100644',size})
const economist = '01_economist/2025/te_2025.12.27'
const wired = '05_wired/2026.03.02'
const fixture = (...extra) => ({
  sha:'a'.repeat(40),truncated:false,tree:[
    folder(economist), folder('02_new_yorker/2026.01.05'),
    folder('04_atlantic/2026.09'), folder(wired),
    file(economist+'/TheEconomist.2025.12.27.pdf'),
    file(economist+'/TheEconomist.2025.12.20.epub'),
    file(wired+'/wired_2026.03.02.epub'),
    ...extra,
  ],
})
const github = body => mock.fn(async () => Response.json(body))
test('a rejected token retries the same public directory once without sharing any credentials',async()=>{
  const token=crypto.randomUUID()
  const api=mock.fn(async (_url,{headers})=>headers.Authorization
    ? new Response(token,{status:401}) : Response.json(fixture()))
  const env=Object.freeze({github:api,GITHUB_READ_TOKEN:token,DISPATCH_TOKEN:crypto.randomUUID()})
  const {index,authRejected}=await scanWithStatus(env)
  assert.equal(authRejected,true)
  assert.equal(index.issues.length,4)
  assert.equal(JSON.stringify(index).includes(token),false)
  assert.equal(api.mock.callCount(),2)
  const [[url,first],[retry,second]]=api.mock.calls.map(call=>call.arguments)
  assert.equal(first.headers.Authorization,'Bearer '+token)
  assert.equal(retry,url)
  assert.equal(second.method??'GET','GET')
  assert.equal(second.redirect,'manual')
  assert.deepEqual(second.headers,{Accept:'application/vnd.github+json','User-Agent':'PeriodicalLibrary'})
  assert.deepEqual(await scan(env,index),index)
})
test('an anonymous failure preserves retry policy, tree safeguards and sanitized diagnostics',async()=>{
  const token=crypto.randomUUID()
  const reset=Math.ceil(Date.now()/1000)+300
  const previous=await scan({github:github(fixture(folder('02_new_yorker/2026.02.02')))})
  for(const [response,reason,retryAt] of [
    [new Response(token,{status:403,headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':String(reset)}}),/限流/,reset*1000],
    [new Response(token,{status:503}),/503/,undefined],
    [new Response(token,{status:401}),/401/,null],
    [new Response(token),/格式/,undefined],
    [Response.json(fixture()),/校验/,null],
    [Response.json({...fixture(),truncated:true}),/校验/,null],
  ]){
    const api=mock.fn(async (_url,{headers})=>headers.Authorization?new Response(token,{status:401}):response)
    await assert.rejects(scan({github:api,GITHUB_READ_TOKEN:token},previous),error=>{
      assert.match(error.safeReason,/令牌.*公开查新失败/)
      assert.match(error.safeReason,reason)
      assert.equal(error.retryAt,retryAt)
      assert.equal(JSON.stringify(error).includes(token),false)
      return true
    })
    assert.equal(api.mock.callCount(),2)
  }
})
test('only an authenticated 401 can trigger an anonymous retry',async()=>{
  for(const [status,token] of [[401,undefined],[302,crypto.randomUUID()],[403,crypto.randomUUID()],
    [429,crypto.randomUUID()],[500,crypto.randomUUID()]]){
    const api=mock.fn(async()=>new Response(null,{status}))
    await assert.rejects(scan({github:api,GITHUB_READ_TOKEN:token}))
    assert.equal(api.mock.callCount(),1)
  }
  for(const token of [undefined,crypto.randomUUID()]){
    const api=github(fixture())
    const result=await scanWithStatus({github:api,GITHUB_READ_TOKEN:token})
    assert.equal(result.authRejected,false)
    assert.equal(api.mock.callCount(),1)
  }
})
test('dedicated GitHub secret stays on the fixed endpoint and cannot redirect',async()=>{
  const api=github(fixture())
  await scan({github:api,GITHUB_READ_TOKEN:'example-secret'})
  const [,opts]=api.mock.calls[0].arguments
  assert.equal(opts.headers.Authorization,'Bearer example-secret')
  assert.equal(opts.redirect,'manual')
})
test('rate limits honor reset and retry-after without leaking response details',async()=>{
  const reset=Math.ceil(Date.now()/1000)+300
  const api=async()=>new Response('sensitive',{status:403,headers:{
    'x-ratelimit-remaining':'0','x-ratelimit-reset':String(reset),'retry-after':'60'}})
  await assert.rejects(scan({github:api}),e=>e.retryAt>=reset*1000 && e.safeReason.includes('403') && !e.safeReason.includes('sensitive'))
  for(const status of [401,403,404,429,503]){
    await assert.rejects(scan({github:async()=>new Response(null,{status})}),
      e=>e.safeReason.includes(String(status)) && (status===429?e.retryAt>Date.now():status===503?e.retryAt===undefined:e.retryAt===null))
  }
  await assert.rejects(scan({github:async()=>{throw Error('secret')}}),e=>e.safeReason==='GitHub 网络异常')
  await assert.rejects(scan({github:async()=>new Response('bad')}),e=>e.safeReason==='GitHub 响应格式异常')
})
const run = (body,previous) => scan({github:github(body)},previous)
test('explicit denials survive a metadata refresh',async()=>{
  const old=await run(fixture())
  const current=await run(fixture(),{...old,issues:old.issues.map(i=>({...i,rights_status:'denied'}))})
  assert.ok(current.issues.every(i=>i.rights_status==='denied'))
})

test('only one read-only recursive GitHub tree request with redirects off', async () => {
  const api = github(fixture())
  const index = await scan({github:api,DISPATCH_TOKEN:'never-forward'},null)
  assert.equal(api.mock.callCount(),1)
  const [url,opts] = api.mock.calls[0].arguments
  assert.equal(url,'https://api.github.com/repos/hehonghui/awesome-english-ebooks/git/trees/master?recursive=1')
  assert.equal(opts.method ?? 'GET','GET')
  assert.equal(opts.redirect,'manual')
  assert.equal(JSON.stringify(opts).includes('never-forward'),false)
  assert.equal(index.source_sha,'a'.repeat(40))
  assert.deepEqual(index.issues.map(i=>i.issue_id),
    ['atlantic_2026-09','wired_2026-03','new_yorker_2026-01-05','economist_2025-12-27'])
  assert.deepEqual(index.issues[3].assets,{pdf:{path:economist+'/TheEconomist.2025.12.27.pdf',size:4000}})
  assert.equal(index.issues[1].date_precision,'month')
  assert.ok(index.issues.every(i=>i.rights_status==='unknown' && !i.cover_url))
})

test('rebuilding the packaged Python index preserves identical metadata and timestamps', async () => {
  const tree = snapshot.issues.flatMap(i=>[
    folder(i.source_url.slice(root.length)),
    ...Object.values(i.assets).map(a=>file(a.path,a.size)),
  ])
  const actual = await run({sha:snapshot.source_sha,truncated:false,tree},snapshot)
  assert.deepEqual(actual,snapshot)
})

test('live folders supersede archives, symlinks and malformed assets are ignored', async () => {
  const live = '01_economist/te_2025.12.27'
  const bad = live+'/TheEconomist.2025.12.27.'
  const entries = [
    folder(live), folder('01_economist/fonts'), folder('unrelated'),
    {...file(bad+'epub'),mode:'120000'}, file(bad+'pdf',0),
    file(bad+'mobi','123'), file(bad+'azw3',0.5),
    file('https://example.invalid/'+bad+'pdf'),
  ]
  const i = (await run(fixture(...entries))).issues.at(-1)
  assert.equal(i.source_url,root+live)
  assert.deepEqual(i.assets,{})
  assert.deepEqual(i.formats,[])
})

test('new and updated records preserve the original discovery date without mutating the old snapshot', async () => {
  const old = '2025-01-01T00:00:00Z'
  const data = await run(fixture())
  const previous = {...data,generated_at:old,issues:data.issues.map(i=>({...i,updated_at:old,discovered_at:old}))}
  const doc = fixture(file(wired+'/wired_2026.03.02.pdf'),folder('02_new_yorker/2026.02.02'))
  const next = await run({...doc,sha:'b'.repeat(40)},previous)
  assert.notEqual(next.generated_at,old)
  assert.equal(next.issues[1].discovered_at,old)
  assert.equal(next.issues[1].updated_at,next.generated_at)
  assert.deepEqual(next.issues[1].formats,['epub','pdf'])
  assert.equal(next.issues[2].discovered_at,next.generated_at)
  assert.deepEqual(next.issues[0],previous.issues[0])
  assert.deepEqual(previous.issues[1].formats,['epub'])
})

test('malformed responses, missing titles and invalid dates never produce a replacement', async () => {
  const doc = fixture()
  for (const bad of [
    null, {}, {...doc,truncated:true}, {...doc,sha:'unsafe'}, {...doc,tree:[]},
    {...doc,tree:doc.tree.slice(1)}, fixture(null), fixture({path:'bad',type:'other'}),
    fixture(folder('01_economist/2024/te_2025.02.01')), fixture(folder('01_economist/te_2025.01')),
    fixture(folder('02_new_yorker/2026.02.29')), fixture(folder('04_atlantic/2026.13')),
    fixture(folder('05_wired/2026.03.18')),
  ]) await assert.rejects(run(bad))
  for (const status of [302,403,429,500]) {
    await assert.rejects(scan({github:async()=>new Response(null,{status})}))
  }
  await assert.rejects(scan({github:async()=>new Response('bad JSON')}))
})

test('a missing or duplicate historical issue fails closed', async () => {
  const previous = await run(fixture(folder('02_new_yorker/2026.02.02')))
  await assert.rejects(run(fixture(),previous))
  await assert.rejects(run(fixture(),{}))
  await assert.rejects(run(fixture(),{issues:[previous.issues[1],previous.issues[1]]}))
})
