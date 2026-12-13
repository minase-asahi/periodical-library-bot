import {telegram} from './telegram.mjs'
import {allowed,isProduction} from './environment.mjs'
const publicName='the_econimist_weekly'
const label=env=>isProduction(env)?'@'+publicName:'外刊test'
const back=[[{text:'管理面板',callback_data:'admin:home'}]]
const button=(text,action,id)=>[[{text,callback_data:'admin:channel:'+action+':'+id}],...back]
function navigation(env){
  const link=(text,key)=>({text,url:'https://t.me/'+env.BOT_USERNAME+'?start=ch_'+key})
  const title=isProduction(env)?'📚 外刊图书馆':'📚 外刊图书馆｜外刊test'
  return {
    text:title+'\n\n点击下方按钮进入机器人，按刊名和月份找刊，或直接输入刊名和日期。\n\n需要帮助或想反馈问题？请在机器人私聊里操作。',
    reply_markup:{inline_keyboard:[[link('📚 浏览期刊','home')],[link('❓ 使用帮助','help'),link('💬 意见反馈','feedback')]]},
    disable_notification:true
  }
}
export async function verify(env,chat_id,user_id){
  if(!allowed(env) || !Number.isSafeInteger(user_id) || user_id<=0 ||
    String(user_id)!==String(env.ADMIN_USER_ID)) return '机器人或管理员身份不匹配。'
  if(!Number.isSafeInteger(chat_id) || !/^-100[1-9]\d{0,12}$/.test(String(chat_id)) ||
    (isProduction(env) && String(chat_id)!==env.CHANNEL_ID)) return '频道 ID 与配置不匹配。'
  const me=await telegram(env,'getMe',{})
  if(me.username!==env.BOT_USERNAME || !Number.isSafeInteger(me.id) || me.id<=0 ||
    me.id===user_id || me.is_bot===false) return '机器人身份不匹配。'
  const chat=await telegram(env,'getChat',{chat_id})
  if(chat.id!==chat_id || chat.type!=='channel') return '频道身份不匹配。'
  if(isProduction(env)){
    if(chat.username!==publicName) return '正式频道用户名不匹配。'
  } else if(chat.title!=='外刊test' || chat.username || chat.active_usernames?.length){
    return '只支持名为「外刊test」的私密频道。'
  }
  const member=await telegram(env,'getChatMember',{chat_id,user_id:me.id})
  if((member.user && member.user.id!==me.id) || member.status!=='administrator' ||
    member.can_post_messages!==true || member.can_edit_messages!==true)
    return '请给机器人「发布消息」和「编辑消息」权限后重试。'
  const owner=await telegram(env,'getChatMember',{chat_id,user_id})
  if(owner.user && (owner.user.id!==user_id || owner.user.is_bot)) return '管理员身份不匹配。'
  if(owner.status!=='creator' && !(owner.status==='administrator' && owner.can_post_messages===true && owner.can_edit_messages===true))
    return '请使用有发布和置顶权限的频道管理员账号。'
}
async function pin(ctx,row){
  const {env,send}=ctx
  const {chat_id}=row
  let message_id=row.message_id
  if(row.state==='bound'){
    const lock=await env.DB.prepare("UPDATE test_channel SET state='sending' WHERE id=1 AND chat_id=? AND state='bound' RETURNING id").bind(chat_id).first()
    if(!lock) return send('操作已受理，请稍后查看。',back)
    try {
      const result=await telegram(env,'sendMessage',{chat_id,...navigation(env)},false)
      message_id=result.message_id
      if(!Number.isSafeInteger(message_id)||message_id<1) throw Error('missing receipt')
      await env.DB.prepare("UPDATE test_channel SET state='sent',message_id=? WHERE id=1").bind(message_id).run()
    } catch(e){
      if([400,403,429].includes(e.code)){
        await env.DB.prepare("UPDATE test_channel SET state='bound' WHERE id=1").run()
        return send('Telegram 拒绝了发送请求，请检查权限后重试。',back)
      }
      return send('发送结果待核对，已暂停重发，请检查频道。',back)
    }
  }
  if(!message_id) return send('发送结果待核对，请检查频道。',back)
  try {
    await telegram(env,'pinChatMessage',{chat_id,message_id,disable_notification:true})
    await env.DB.prepare("UPDATE test_channel SET state='pinned' WHERE id=1").run()
  } catch {
    return send('导航已发出，置顶未确认。',button('📌 重试置顶','pin',chat_id))
  }
  return send('✅ '+label(env)+' · 导航已发布并置顶。',back)
}
export async function channel(ctx,action){
  const {env,send}=ctx
  if(!allowed(env) || String(ctx.userId)!==String(env.ADMIN_USER_ID)) return send('仅限管理员。',back)
  const match=/^channel:(preview|bind|pin):(-100[1-9]\d{0,12})$/.exec(action)
  const read=()=>env.DB.prepare('SELECT * FROM test_channel WHERE id=1').first()
  const row=await read()
  if(!match && action!=='channel') return send('频道按钮已失效。',back)
  const id=match?Number(match[2]):isProduction(env)?Number(env.CHANNEL_ID):row?.chat_id
  if(!Number.isSafeInteger(id)) return send('📣 接入外刊test\n将测试机器人设为该私密频道的管理员，开启发布和编辑消息。再从频道转发一条文字帖到这里，保留来源，或发送该帖的私密消息链接。',back)
  if(row && row.chat_id!==id) return send('已有其他绑定，无法覆盖。',back)
  const error=await verify(env,id,ctx.userId).catch(()=> '无法核实频道，请检查机器人是否为频道管理员。')
  if(error) return send(error,back)
  const mode=match?.[1]
  if(!row && mode==='bind'){
    await env.DB.prepare("INSERT OR IGNORE INTO test_channel(id,chat_id,state) VALUES(1,?,'bound')").bind(id).run()
    if((await read())?.chat_id!==id) return send('绑定未确认。',back)
  } else if(!row) {
    const target=isProduction(env)?label(env)+' · 正式频道':'外刊test · 私密频道'
    return send('📣 '+target+' · 尾号 '+String(id).slice(-4)+'\n发布和置顶权限已核实。确认接入不会发帖。',button('✅ 确认接入','bind',id))
  }
  if(row?.state==='pinned') return send('✅ '+label(env)+' · 已接入，导航已置顶。',back)
  if(row?.state==='sending') return send('发送结果待核对，请检查频道。',back)
  if(mode==='pin' && row) return pin(ctx,row)
  return send('✅ '+label(env)+' · 已接入\n\n'+navigation(env).text+'\n\n'+(env.CHANNEL_WEEKLY==='enabled'?'置顶后每周日 18:00 仅在本频道汇总新刊。':'仅发布一条导航，不开启周推送。'),
    button(row?.state==='sent'?'📌 重试置顶':'📌 发布并置顶导航','pin',id))
}
