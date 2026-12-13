import {telegram} from './telegram.mjs'
import {allowed,isProduction} from './environment.mjs'

const actions = {
  browse:'📚 期刊首页', latest:'🆕 最新期刊', feedback:'💬 意见反馈', help:'❓ 使用帮助',
  admin:'⚙️ 管理面板', shortcuts:'⌨️ 快捷菜单', privacy:'🔒 隐私说明', cancel:'取消操作', hide:'收起键盘'
}
const icons = {
  最新期刊:'🆕', 意见反馈:'💬', 使用帮助:'❓', 返回首页:'🏠', 隐私说明:'🔒', 返回月份:'📅',
  返回本月:'↩️', 上一页:'◀️', 下一页:'▶️', 管理面板:'⚙️', 运营概览:'📊', 用户反馈:'📥',
  期刊分析:'📈', 服务状态:'🩺', 更新索引:'🔄', 运营周报:'📋', 报告本期问题:'🚩', 前往期刊官网:'🌐'
}
export function decorate(rows){
  return rows.map(row=>row.map(b=>Object.hasOwn(icons,b.text)?{...b,text:icons[b.text]+' '+b.text}:b))
}

export function shortcut(event){
  if (event.data || event.replyToMessageId) return event
  const name=Object.keys(actions).find(key=>actions[key]===event.text ||
    actions[key].split(' ').at(-1)===event.text)
  if (name) return {...event,text:'/'+name}
  return event.text==='首页'?{...event,text:'/browse'}:event
}

export const isAdmin=ctx=>Number.isSafeInteger(ctx.userId) && ctx.userId>0 &&
  String(ctx.userId)===String(ctx.env?.ADMIN_USER_ID)

export async function showKeys(ctx){
  const hide=ctx.text==='/hide'
  const names=[['browse','latest'],['feedback','help'],isAdmin(ctx)?['admin','hide']:['hide']]
  const reply_markup=hide?{remove_keyboard:true}:{
    keyboard:names.map(row=>row.map(key=>({text:actions[key]}))),
    is_persistent:true,resize_keyboard:true,input_field_placeholder:'输入刊名或日期，例如 WIRED 2026-10'
  }
  return telegram(ctx.env,'sendMessage',{chat_id:ctx.userId,reply_markup,
    text:hide?'已收起。点击菜单中的「快捷菜单」可重新打开。':'点下方按钮浏览，也可以直接输入刊名和日期。'})
}

async function install(env,scope,admin){
  const keys=['browse','latest',...(admin?['admin']:[]),'shortcuts','feedback','help','privacy','cancel']
  const commands=keys.map(command=>({command,description:actions[command]}))
  await telegram(env,'setMyCommands',{scope,commands})
  const actual=await telegram(env,'getMyCommands',{scope})
  if (actual.length!==commands.length || commands.some((c,i)=>actual[i]?.command!==c.command ||
      actual[i]?.description!==c.description)) throw Error('command verification failed')
}

// Install once on the first authenticated admin interaction after an upgrade.
export async function syncCommands(env){
  if(!allowed(env)) return
  const id=Number(env.ADMIN_USER_ID)
  if (!Number.isSafeInteger(id) || id<=0 || !env.DB) return
  const key=isProduction(env)?'menu_production_v1':'menu_v1'
  const acquired=await env.DB.prepare(
    'INSERT INTO admin_limits(action,next_at) VALUES(?,unixepoch()+90) '+
    'ON CONFLICT(action) DO UPDATE SET next_at=excluded.next_at WHERE next_at<=unixepoch() RETURNING action'
  ).bind(key).first()
  if (!acquired) return
  const bot=await telegram(env,'getMe',{})
  if (bot?.is_bot===false || typeof bot?.username!=='string' ||
      bot.username.toLowerCase()!==env.BOT_USERNAME.toLowerCase()) return
  await install(env,{type:'all_private_chats'},false)
  await install(env,{type:'chat',chat_id:id},true)
  await telegram(env,'setChatMenuButton',{menu_button:{type:'commands'}})
  await env.DB.prepare('UPDATE admin_limits SET next_at=? WHERE action=?').bind(9999999999,key).run()
}
