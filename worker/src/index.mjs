import bundled from '../../data/index.json' with {type:'json'}
import magazines from '../../config/magazines.json' with {type:'json'}
import {admin} from './admin.mjs'
import {redirect} from './links.mjs'
import {allowed,isProduction} from './environment.mjs'
import {check,direct,tasks,taskStatus} from './schedule.mjs'
import {decorate,isAdmin,shortcut,showKeys,syncCommands} from './menu.mjs'
import {feedback,cleanupFeedback} from './feedback.mjs'
import {library} from './library.mjs'
import {sendPersonal,personalAssets} from './personal.mjs'
import {record,report,cleanup} from './analytics.mjs'
import {authorize,readUpdate,parseUpdate,claim} from './security.mjs'
import {telegram,access,messenger,deliver} from './telegram.mjs'

const repo='zixiangshen15-spec/economist-telegram-bot'
const response = status => new Response(null,{status})
async function snapshot(env,strict=false) {
  if (!env.INDEX_REF && !direct(env)) return bundled
  try {
    const row=await env.DB.prepare('SELECT payload FROM catalog_snapshot WHERE id=1').first()
    if(!row && !isProduction(env)) return bundled
    const index=row && JSON.parse(row.payload)
    if(!Array.isArray(index?.issues)) throw Error('missing catalog snapshot')
    return index
  } catch (error) {
    if(strict) throw error
    console.warn('using packaged index')
    // A stale local copy cannot restore access to withdrawn assets.
    if(isProduction(env)) return {...bundled,issues:bundled.issues.map(i=>({...i,rights_status:'denied'}))}
    return bundled
  }
}

async function sync(env) {
  if (!env.INDEX_REF) return
  if (!/^[a-zA-Z0-9_/-]+$/.test(env.INDEX_REF)) throw Error('invalid branch')
  const result=await (env.github ?? fetch)('https://raw.githubusercontent.com/'+repo+'/'+env.INDEX_REF+'/data/index.json',
    {redirect:'manual',signal:AbortSignal.timeout(8000)})
  if (!result.ok) throw Error('index fetch failed')
  const index=await result.json()
  const ids=new Set(index.issues.map(i=>i.issue_id))
  const previous=await snapshot(env)
  if (!Number.isFinite(Date.parse(index.generated_at)) || ids.size!==index.issues.length ||
     previous.issues.some(i=>!ids.has(i.issue_id)) || index.issues.some(i=>
       !magazines.some(m=>m.id===i.magazine_id) || i.issue_id!==i.magazine_id+'_'+i.publication_date ||
       !/^\d{4}-\d\d(-\d\d)?$/.test(i.publication_date) || !Array.isArray(i.formats) ||
       i.formats.some(f=>!['pdf','epub','mobi','azw3'].includes(f)))) throw Error('unsafe catalog')
  await env.DB.prepare('INSERT OR REPLACE INTO catalog_snapshot VALUES(1,?)').bind(JSON.stringify(index)).run()
}

async function refresh(env) {
  if (direct(env)) return check(env,bundled).then(r=>r.summary).catch(()=>'检查失败，保留原索引。')
  if (!env.DISPATCH_TOKEN || !env.INDEX_REF) return '尚未启用远程索引更新。'
  const res=await (env.github ?? fetch)('https://api.github.com/repos/'+repo+'/actions/workflows/v2-index.yml/dispatches',{
    method:'POST',redirect:'manual',signal:AbortSignal.timeout(8000),
    headers:{Authorization:'Bearer '+env.DISPATCH_TOKEN,'User-Agent':'PeriodicalLibrary','Content-Type':'application/json'},
    body:JSON.stringify({ref:env.INDEX_REF})})
  return res.ok?'已请求更新，下次同步后生效。':'请求失败，请检查索引工作流和权限。'
}

async function status(env,index) {
  const db = await env.DB?.prepare('SELECT 1 AS ok').first().catch(()=>null)
  return ['Worker 正常 · D1 '+(db?.ok?'正常':'不可用'),'索引生成 '+index.generated_at,
    ...magazines.map(m=>m.name+' · '+index.issues.filter(i=>i.magazine_id===m.id).length),
    direct(env)?await taskStatus(env):'上游及最近广播状态请查看 Actions 运行记录。'].join('\n')
}

async function greetingResult(env,outcome) {
  if (!env.DB) return
  try {
    await env.DB.prepare('INSERT OR REPLACE INTO greeting_status VALUES(1,?,unixepoch())')
      .bind(outcome).run()
  } catch { console.warn('greeting status unavailable') }
}

export async function sendGreeting(env,send,...args) {
  try {
    const result=await send(...args)
    const accepted=Number.isSafeInteger(result?.message_id) && result.message_id>0
    await greetingResult(env,accepted?'accepted':'unconfirmed')
    return result
  } catch (e) {
    const outcome=Number.isInteger(e?.code)?'rejected_'+e.code:'transport_failure'
    await greetingResult(env,outcome)
    throw e
  }
}

async function route(env,event) {
  const index=await snapshot(env)
  const track=(name,fields)=>record(env,event.updateId,event.userId,name,fields)
  const client=messenger(env,event)
  const home=/^\/(start|browse)(?:@\w+)?(?: ch_home)?$/i.test(event.text)
  const send=home?(...args)=>sendGreeting(env,client.send,...args):client.send
  const ctx={...event,env,magazines,issues:index.issues,sourceSha:index.source_sha,...client,track,
    send:(text,rows=[],opts)=>send(text,decorate(rows),opts),
    rights:issue=>access(env,issue),deliver:async(issue,format)=>{
      if(access(env,issue).files[format] || !Object.hasOwn(personalAssets(ctx,issue),format))
        return deliver(ctx,issue,format)
      const fields={magazine_id:issue.magazine_id,issue_id:issue.issue_id,file_format:format}
      try {await sendPersonal(ctx,issue,format)}
      catch {
        await track('delivery_failure',fields)
        return ctx.send('未能确认文件送达，请检查聊天记录或尝试其他格式。',
          [[{text:'返回本期',callback_data:'issue:'+issue.issue_id}]],{fresh:true})
      }
      await track('delivery_success',fields)
    },
    refresh:()=>refresh(env),status:()=>status(env,index),report:(period,mode)=>report(env,period,mode)}
  if (ctx.text==='/start ch_feedback') {
    await track('bot_start')
    await track('channel_referral',{referral_source:'channel'})
    return feedback({...ctx,text:'/feedback'})
  }
  if (await admin(ctx) || await feedback(ctx)) return
  if (ctx.data==='shortcuts' || ['/shortcuts','/hide'].includes(ctx.text)) return showKeys(ctx)
  if (await library(ctx)) return
  await ctx.send('这个操作已失效，请返回首页。',[[{text:'返回首页',callback_data:'home'}]])
}

async function webhook(request,env,execution) {
  const url=new URL(request.url)
  if ((env.DEPLOYMENT || env.BOT_USERNAME) && !allowed(env)) return response(404)
  if (isProduction(env) && url.origin!==env.CHANNEL_LINK_ORIGIN) return response(404)
  if (/^\/[dr]\//.test(url.pathname)) return redirect(request,env,snapshot).catch(()=>response(503))
  if (url.pathname!=='/webhook' || request.method!=='POST') return response(404)
  if (!await authorize(request,env)) return response(403)
  let update
  try { update=await readUpdate(request) } catch(e) { return response(e instanceof RangeError?413:400) }
  if (!Number.isSafeInteger(update?.update_id) || update.update_id<0) return response(400)
  const parsed=parseUpdate(update)
  const event=channelPreview(parsed,update.message,env)
  if (!event) return response(200)
  if (env.LIMITER && !(await env.LIMITER.limit({key:String(event.userId)})).success) return response(200)
  if (!env.BOT_TOKEN) return response(503)
  const accepted=await claim(env,'u'+event.updateId)
  if (accepted===false) return response(200)
  if (execution?.waitUntil && isAdmin({...event,env})) {
    execution.waitUntil(syncCommands(env).catch(()=>console.warn('menu setup incomplete')))
  }
  if (event.callback) await telegram(env,'answerCallbackQuery',{callback_query_id:event.callback,
    ...(event.data.startsWith('file:')?{text:'正在准备文件，请稍候…'}:{}),
    ...(event.data.startsWith('issue:')?{text:'正在加载本期…'}:{})})
    .catch(()=>console.warn('callback expired'))
  try {
    if (accepted===null && (/^(file:|admin:|fb:)/.test(event.data) || /^\/start(?:@\w+)?\s+ch_dl_/i.test(event.text))) {
      await messenger(env,event).send('服务暂时受限，请稍后重试或使用 /browse 检索。')
    } else await route(env,shortcut(event))
  } catch {
    console.warn('update handling failed')
    await messenger(env,event).notify(event.userId,'本次操作未能确认，请检查结果后重试。')
      .catch(()=>console.warn('fallback unavailable'))
  }
  return response(200)
}

function channelPreview(event,message,env){
  if(!event || event.callback || event.replyToMessageId || !isAdmin({...event,env}) ||
     !allowed(env)) return event
  const origin=message?.forward_origin
  const link=/^https:\/\/t\.me\/c\/([1-9]\d{0,12})\/\d+$/.exec(event.text)
  const id=origin?.type==='channel' && origin.chat?.type==='channel' ? origin.chat.id :
    !origin && link ? Number('-100'+link[1]) : null
  if (isProduction(env) && String(id)!==env.CHANNEL_ID) return event
  return Number.isSafeInteger(id)?{...event,text:'',data:'admin:channel:preview:'+id}:event
}

async function scheduled(controller,env) {
  if ((env.DEPLOYMENT || env.BOT_USERNAME) && !allowed(env)) throw Error('invalid deployment')
  if (!direct(env) && env.REPORT_CRON && controller.cron===env.REPORT_CRON) {
    if (!/^[1-9]\d{0,15}$/.test(env.ADMIN_USER_ID)) throw Error('missing admin')
    const key='report'+new Date(controller.scheduledTime).toISOString().slice(0,10)
    const text=await report(env,'week','weekly')+'\n'+await status(env,await snapshot(env))
    if (await claim(env,key)) await telegram(env,'sendMessage',{chat_id:env.ADMIN_USER_ID,text})
    return
  }
  if (controller.cron==='17 16 * * *') {
    const results=await Promise.allSettled([cleanup(env),cleanupFeedback(env),
      env.DB.prepare('DELETE FROM processed WHERE created < unixepoch()-259200').run()])
    if (results.some(r=>r.status==='rejected')) throw Error('maintenance incomplete')
    return
  }
  if (direct(env)) return tasks(env,controller,bundled)
  await sync(env)
}

export default {fetch:webhook,scheduled}
