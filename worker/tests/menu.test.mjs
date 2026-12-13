import test from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.mjs'
import {database} from './db.mjs'
import {syncCommands} from '../src/menu.mjs'

function fixture(){
  const calls=[]
  const secret=crypto.randomUUID()
  const env={DB:database(),ADMIN_USER_ID:'23',WEBHOOK_SECRET:secret,BOT_TOKEN:secret,
    BOT_USERNAME:'PeriodicalLibraryTest_bot',
    ANALYTICS_HMAC_SECRET:crypto.randomUUID(), transport:async(url,opts)=>{
      const method=url.split('/').at(-1)
      const body=JSON.parse(opts.body)
      calls.push({method,...body})
      if(method==='getMe') return Response.json({ok:true,result:{username:'PeriodicalLibraryTest_bot'}})
      const result=method==='getMyCommands'?calls.find(c=>c.method==='setMyCommands' &&
        c.scope.type===body.scope.type).commands:{message_id:8}
      return Response.json({ok:true,result})
    }}
  let seq=0
  async function run(id,text='',data=''){
    const from={id},message={from,message_id:1,chat:{id,type:'private'},text}
    const payload=data?{callback_query:{from,message,id:'4',data}}:{message}
    const request=new Request('https://example.test/webhook',{method:'POST',
      headers:{'X-Telegram-Bot-Api-Secret-Token':secret},body:JSON.stringify({update_id:++seq,...payload})})
    await worker.fetch(request,env)
    return calls.filter(c=>c.text).at(-1)
  }
  return {env,calls,run}
}
test('reader and admin keyboards are distinct, forged shortcuts are denied',async()=>{
  const {run}=fixture()
  const guest=await run(77,'/start')
  assert.doesNotMatch(JSON.stringify(guest),/管理面板/)
  const home=await run(23,'首页')
  const buttons=home.reply_markup.inline_keyboard.flat()
  assert.ok(buttons.find(b=>b.text==='⚙️ 管理面板' && b.callback_data==='admin:home'))
  assert.ok(buttons.find(b=>b.text==='🆕 最新期刊'))
  const keyboard=(await run(23,'','shortcuts')).reply_markup
  assert.equal(keyboard.is_persistent,true)
  assert.ok(keyboard.keyboard.flat().some(b=>b.text==='⚙️ 管理面板'))
  assert.doesNotMatch(JSON.stringify((await run(77,'','shortcuts')).reply_markup),/管理面板/)
  assert.match((await run(77,'⚙️ 管理面板')).text,/权限/)
  assert.match((await run(23,'⚙️ 管理面板')).text,/管理面板/)
  assert.match((await run(77,'🆕 最新期刊')).text,/最新期刊/)
  assert.match((await run(77,'📚 期刊首页')).text,/外刊图书馆/)
  assert.match((await run(77,'💬 意见反馈')).text,/反馈/)
  assert.equal((await run(77,'收起键盘')).reply_markup.remove_keyboard,true)
})
test('Telegram command list is scoped and verified, then cached',async()=>{
  const {env,calls}=fixture()
  await syncCommands(env)
  const all=calls.filter(c=>c.method==='setMyCommands')
  assert.equal(all.length,2)
  assert.equal(all[0].scope.type,'all_private_chats')
  assert.equal(all[0].commands.some(c=>c.command==='admin'),false)
  assert.deepEqual(all[1].scope,{type:'chat',chat_id:23})
  assert.equal(all[1].commands.some(c=>c.command==='admin'),true)
  await syncCommands(env)
  assert.equal(calls.filter(c=>c.method==='setMyCommands').length,2)
})
test('command setup refuses a production bot and mismatched token',async()=>{
  const {env,calls}=fixture()
  await syncCommands({...env,BOT_USERNAME:'Other_bot'})
  assert.equal(calls.length,0)
  const log=[]
  await syncCommands({...env,transport:async url=>{
    log.push(url.split('/').at(-1))
    return Response.json({ok:true,result:{username:'Other_bot'}})
  }})
  assert.deepEqual(log,['getMe'])
})
