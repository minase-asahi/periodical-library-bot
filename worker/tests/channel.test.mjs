import test from 'node:test'
import assert from 'node:assert/strict'
import worker from '../src/index.mjs'
import {database} from './db.mjs'
import {channel,verify} from '../src/channel.mjs'
const chat={type:'channel',title:'外刊test',id:-1001234567890}
function fixture(overrides={}){
  const calls=[], secret=crypto.randomUUID()
  const env={DB:database(),ADMIN_USER_ID:'42',BOT_USERNAME:'PeriodicalLibraryTest_bot',BOT_TOKEN:secret,WEBHOOK_SECRET:secret,
    transport:async(url,opt)=>{
      const method=url.split('/').at(-1), p=JSON.parse(opt.body)
      calls.push({method,...p})
      const result={getMe:{id:55,username:env.BOT_USERNAME},getChat:chat,
        getChatMember:p.user_id===42?{status:'creator'}:{status:'administrator',can_post_messages:true,can_edit_messages:true},
        sendMessage:{message_id:89},pinChatMessage:true,...overrides}[method]
      return Response.json(result===false?{ok:false,error_code:403}:{ok:true,result:result??true})
    }}
  async function act(data='',id=42){
    const message={message_id:1,chat:{type:'private',id},from:{id},text:'入口',
      forward_origin:{type:'channel',chat}}
    const body=data?{callback_query:{id:'c',from:{id},data,message}}:{message}
    await worker.fetch(new Request('https://example.org/webhook',{method:'POST',
      headers:{'X-Telegram-Bot-Api-Secret-Token':secret},body:JSON.stringify({...body,update_id:calls.length+1})}),env)
    return calls.at(-1)
  }
  return {act,calls,env}
}
test('forward previews only, admin confirms binding and optionally pins once',async()=>{
  const {act,calls,env}=fixture()
  const preview=await act()
  assert.match(preview.text,/外刊test/)
  assert.equal(calls.some(c=>c.chat_id===chat.id && c.method==='sendMessage'),false)
  const bind=preview.reply_markup.inline_keyboard[0][0].callback_data
  const bound=await act(bind)
  assert.match(bound.text,/已接入/)
  assert.equal(calls.some(c=>c.method==='pinChatMessage'),false)
  const pin=bound.reply_markup.inline_keyboard[0][0].callback_data
  await act(pin)
  await act(pin)
  assert.equal(calls.filter(c=>c.method==='sendMessage' && c.chat_id===chat.id).length,1)
  assert.equal(calls.filter(c=>c.method==='pinChatMessage').length,1)
  assert.equal((await env.DB.prepare('SELECT state FROM test_channel').first()).state,'pinned')
})
test('no side effects for outsiders, public channels or missing permissions',async()=>{
  const {act,calls}=fixture()
  await act('',77)
  await act('admin:channel:bind:'+chat.id,77)
  assert.ok(!calls.some(c=>c.method==='getChat'))
  for(const config of [{getChat:{...chat,username:'public'}},{getChat:{...chat,title:'other'}},{getChatMember:{status:'member'}},{getMe:{username:'other'}}]){
    const f=fixture(config)
    await f.act('admin:channel:bind:'+chat.id)
    assert.equal(await f.env.DB.prepare('SELECT state FROM test_channel').first(),null)
  }
})
test('failed pin retries without sending another post',async()=>{
  const {act,calls}=fixture({pinChatMessage:false})
  await act('admin:channel:bind:'+chat.id)
  await act('admin:channel:pin:'+chat.id)
  await act('admin:channel:pin:'+chat.id)
  assert.equal(calls.filter(c=>c.method==='pinChatMessage').length,2)
  assert.equal(calls.filter(c=>c.method==='sendMessage' && c.chat_id===chat.id).length,1)
})

const production={DEPLOYMENT:'production',BOT_USERNAME:'Economist_push_bot',CHANNEL_ID:String(chat.id),
  PRODUCTION_LINK_ORIGIN:'https://production.example.test',CHANNEL_LINK_ORIGIN:'https://production.example.test'}
function configured(t,overrides={}){
  const {env:base,calls}=fixture({getMe:{id:55,username:production.BOT_USERNAME},
    getChat:{...chat,title:'经济学人每周更新',username:'the_econimist_weekly'},...overrides})
  t.after(()=>base.DB.close())
  const env={...base,...production}
  const act=(action,userId=42)=>channel({env,userId,send:(text,buttons)=>({text,buttons})},action)
  return {env,calls,act}
}
test('production uses the configured channel and needs explicit confirmation and pinning',async t=>{
  const {act,calls}=configured(t)
  const preview=await act('channel')
  assert.match(preview.text,/the_econimist_weekly/)
  const bind=preview.buttons[0][0].callback_data.slice('admin:'.length)
  assert.equal(bind,'channel:bind:'+chat.id)
  const bound=await act(bind)
  assert.equal(calls.some(c=>c.method==='sendMessage'),false)
  const pin=bound.buttons[0][0].callback_data.slice('admin:'.length)
  await act(pin)
  await act(pin)
  const posts=calls.filter(c=>c.method==='sendMessage')
  assert.equal(posts.length,1)
  assert.equal(posts[0].chat_id,chat.id)
  assert.equal(posts[0].text.split('\n')[0],'📚 外刊图书馆')
  assert.deepEqual(posts[0].reply_markup.inline_keyboard.flat().map(b=>b.url),
    ['home','help','feedback'].map(p=>'https://t.me/Economist_push_bot?start=ch_'+p))
  assert.equal(calls.filter(c=>c.method==='pinChatMessage').length,1)
})
test('production rejects mismatched destinations, bot identities and administrator permissions',async t=>{
  const {act,calls,env}=configured(t)
  await act('channel:bind:-1009999999999')
  await act('channel:bind:'+chat.id,99)
  assert.ok(await verify(env,chat.id,99))
  assert.ok(await verify({...env,CHANNEL_ID:chat.id},chat.id,42))
  assert.ok(await verify({...env,BOT_USERNAME:'PeriodicalLibraryTest_bot'},chat.id,42))
  assert.equal(calls.length,0)
  for(const config of [{getChat:chat},{getChat:{...chat,username:'the_economist_weekly'}},
    {getChat:{...chat,id:chat.id-1,username:'the_econimist_weekly'}},
    {getMe:{id:55,username:'PeriodicalLibraryTest_bot'}},{getChatMember:{status:'member'}}]){
    const session=configured(t,config)
    await session.act('channel:bind:'+chat.id)
    assert.equal(await session.env.DB.prepare('SELECT state FROM test_channel').first(),null)
    assert.ok(!session.calls.some(c=>c.method==='sendMessage'))
  }
})
test('an uncertain production navigation never retries blindly, definite rejections release the lock',async t=>{
  for(const reply of [{},false]){
    const {env,act,calls}=configured(t,{sendMessage:reply})
    await act('channel:bind:'+chat.id)
    await act('channel:pin:'+chat.id)
    const state=await env.DB.prepare('SELECT state FROM test_channel').first('state')
    assert.equal(state,reply===false?'bound':'sending')
    await act('channel:pin:'+chat.id)
    assert.equal(calls.filter(c=>c.method==='sendMessage').length,reply===false?2:1)
    assert.ok(!calls.some(c=>c.method==='pinChatMessage'))
  }
})
