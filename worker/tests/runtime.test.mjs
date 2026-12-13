import test from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.mjs'
import index from '../../data/index.json' with {type:'json'}
import {database} from './db.mjs'
import {deliver,messenger} from '../src/telegram.mjs'

test('scheduled sync rejects a truncated index, weekly report sent only once to admin',async()=>{
  const DB=database()
  const sent=[]
  const env={DB,ADMIN_USER_ID:'42',BOT_TOKEN:crypto.randomUUID(),REPORT_CRON:'weekly',
    github:async()=>Response.json(index),
    transport:async(url,opts)=>{sent.push(JSON.parse(opts.body));return Response.json({ok:true,result:true})}}
  await worker.scheduled({cron:'hourly'},{...env,INDEX_REF:'main'})
  await assert.rejects(worker.scheduled({cron:'hourly'},{...env,INDEX_REF:'main',
    github:async()=>Response.json({...index,issues:[]})}))
  for (const _ of [1,2]) await worker.scheduled({cron:'weekly',scheduledTime:Date.now()},env)
  assert.equal(sent.length,1)
  assert.equal(sent[0].chat_id,'42')
  await worker.scheduled({cron:'17 16 * * *'},env)
  await DB.prepare("INSERT INTO feedback(route,category,body,status,created_at) VALUES('1','bug','hi','open',1)").run()
  await DB.exec('DROP TABLE events')
  await assert.rejects(worker.scheduled({cron:'17 16 * * *'},env))
  assert.equal(await DB.prepare('SELECT count(*) n FROM feedback').first('n'),0)
})
test('delivery honours rechecked grant and records failures separately',async()=>{
  const calls=[]
  const issue=index.issues[0]
  const env={BOT_TOKEN:crypto.randomUUID(),GRANTS:JSON.stringify({[issue.issue_id]:{approved:true,files:{epub:'sample_handle'}}}),
    transport:async()=>Response.json({ok:true,result:{message_id:1,document:{file_id:'sample_handle'}}})}
  const ctx={env,magazines:[{id:issue.magazine_id,official_url:'https://example.org'}],userId:1,
    track:async event=>calls.push(event),send:async text=>calls.push(text)}
  await deliver(ctx,issue,'epub')
  await deliver({...ctx,env:{...env,transport:async()=>Response.json({ok:false,error_code:403})}},issue,'epub')
  assert.deepEqual(calls.slice(0,2),['delivery_success','delivery_failure'])
  await deliver(ctx,issue,'bad')
  assert.match(calls.at(-1),/暂不可用/)
  await messenger(env,{userId:1,callback:'id',messageId:1}).send('title',[],{photo:'sample_handle'})
})
