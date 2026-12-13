import test from 'node:test'
import assert from 'node:assert/strict'
import { personalAssets, retrieve, sendPersonal, rangeReader } from '../src/personal.mjs'
import {database} from './db.mjs'
import {library} from '../src/library.mjs'
import magazines from '../../config/magazines.json' with {type:'json'}
import catalog from '../../data/index.json' with {type:'json'}

const issue=catalog.issues.find(x=>x.issue_id==='economist_2026-12-12')
const env={ADMIN_USER_ID:'17',BOT_USERNAME:'PeriodicalLibraryTest_bot',
  PERSONAL_READING:'enabled',BOT_TOKEN:crypto.randomUUID()}
const base={env,userId:17,magazines,issues:[issue],sourceSha:catalog.source_sha}
const none={}
test('private archive is restricted by identity, environment and exact path',()=>{
  assert.deepEqual(personalAssets({...base,userId:16},issue),none)
  for(const overrides of [{PERSONAL_READING:''},{BOT_USERNAME:'other_bot'}])
    assert.deepEqual(personalAssets({...base,env:{...env,...overrides}},issue),none)
  assert.deepEqual(personalAssets(base,{...issue,rights_status:'denied'}),none)
  assert.deepEqual(personalAssets({...base,sourceSha:'../evil'},issue),none)
  const assets=personalAssets(base,issue)
  assert.deepEqual(Object.keys(assets).sort(),['epub','mobi','pdf'])
  for(const path of ['https://example.com','../a','01_economist/te_2026.12.05/TheEconomist.2026.12.05.pdf']){
    assert.deepEqual(personalAssets(base,{...issue,assets:{pdf:{path,size:20}}}),none)
  }
  for(const item of catalog.issues){
    const enabled=personalAssets(base,item)
    assert.ok(enabled.epub,item.issue_id)
    for(const [format,file] of Object.entries(enabled)){
      assert.ok(item.formats.includes(format))
      assert.ok(file.url.startsWith('https://raw.githubusercontent.com/hehonghui/awesome-english-ebooks/'+catalog.source_sha+'/'))
    }
  }
})
test('exact byte range and length required',async()=>{
  const asset=personalAssets(base,issue).epub
  const read=rangeReader({...env,sourceFetch:async(url,o)=>{
    assert.equal(url,asset.url)
    assert.equal(o.headers.Range,'bytes=0-2')
    return new Response('abc',{status:206,headers:{'content-range':'bytes 0-2/'+asset.size}})
  }},asset)
  assert.equal((await read(0,3)).length,3)
  await assert.rejects(read(-1,1))
  await assert.rejects(rangeReader({...env,sourceFetch:async()=>new Response('abc')},asset)(0,3))
  for (const status of [302,404,200]){
    await assert.rejects(retrieve({...env,sourceFetch:async()=>new Response('wrong',{
      status,headers:{'content-length':'5'}})},asset))
  }
})
test('multipart upload sends one selected document, caches handle and rejects wrong audience',async()=>{
  const calls=[]
  const bytes=new TextEncoder().encode('%PDF-1.4 test')
  const small={...issue,assets:{pdf:{...issue.assets.pdf,size:bytes.length}}}
  const ctx={...base,env:{...env,DB:database(),sourceFetch:async()=>new Response(bytes,{headers:{'content-length':String(bytes.length)}}),
    transport:async(url,opts)=>{
      assert.ok(url.endsWith('/sendDocument'))
      if(typeof opts.body==='string') {
        const request=JSON.parse(opts.body)
        assert.notEqual(request.protect_content,true)
        calls.push(request.document)
      }
      else {
        const form=await new Response(opts.body,{headers:opts.headers}).formData()
        assert.equal(form.get('chat_id'),'17')
        assert.notEqual(form.get('protect_content'),'true')
        assert.equal(await form.get('document').text(),'%PDF-1.4 test')
        calls.push(form.get('document').name)
      }
      return Response.json({ok:true,result:{message_id:77,document:{file_id:'sample_handle'}}})
    }}}
  await sendPersonal(ctx,small,'pdf')
  await sendPersonal(ctx,small,'pdf')
  await assert.rejects(sendPersonal({...ctx,userId:99},small,'pdf'))
  await assert.rejects(sendPersonal(ctx,small,'epub'))
  assert.deepEqual(calls,['TheEconomist.2026.12.12.pdf','sample_handle'])
})
test('missing cover leaves direct downloads without a preview step; guests get neither',async()=>{
  const sent=[]
  const ctx={...base,env:{...env,sourceFetch:async()=>new Response('missing',{status:404})},
    text:'',data:'issue:'+issue.issue_id,track:async()=>{},send:async(text,rows)=>sent.push({text,rows}),
    rights:()=>({formats:[],cover_url:null})}
  await library(ctx)
  assert.doesNotMatch(JSON.stringify(sent.at(-1)),/preview:|本期预览/)
  assert.match(JSON.stringify(sent.at(-1)),/file:economist_2026-12-12:epub/)
  await library({...ctx,userId:99})
  assert.doesNotMatch(JSON.stringify(sent.at(-1)),/file:|preview:/)
  await library({...ctx,userId:99,data:'preview:'+issue.issue_id})
  assert.doesNotMatch(JSON.stringify(sent.at(-1)),/file:|preview:/)
})
