import {scanWithStatus} from './upstream.mjs'
import {digest,monday} from './digest.mjs'
import {allowed,isProduction} from './environment.mjs'
import initial from '../../config/test-baseline.json' with {type:'json'}
import production from '../../config/production-baseline.json' with {type:'json'}
const historical=env=>({issues:(isProduction(env)?production:initial).map(issue_id=>({issue_id}))})

const weekly='0 10 * * SUN'
const daily='11 2 * * *'
const unified='0-20,30,40,50 10,11 * * SUN'
const follow='1-9,11-19 10,11 * * SUN'
const legacyFollow='1-9 10 * * SUN'
const backoff='10,20,30,40,50 10,11 * * SUN'
const slots=[3,8,10,20,30,40,50,70]
export const direct=env=>env.DIRECT_SCAN==='enabled' && allowed(env)

async function log(env,task,result){
  await env.DB.prepare('INSERT OR REPLACE INTO task_status VALUES(?,unixepoch(),?)')
    .bind(task,result).run()
}
export async function check(env,baseline){
  if(!direct(env)) throw Error('scanner disabled')
  try {
    const row=await env.DB.prepare('SELECT payload FROM catalog_snapshot WHERE id=1').first()
    const previous=row?JSON.parse(row.payload):baseline
    const {index,authRejected}=await scanWithStatus(env,previous)
    const payload=JSON.stringify(index)
    if(row?.payload!==payload){
      const saved=row?
        await env.DB.prepare('UPDATE catalog_snapshot SET payload=? WHERE id=1 AND payload=?')
          .bind(payload,row.payload).run():
        await env.DB.prepare('INSERT OR IGNORE INTO catalog_snapshot VALUES(1,?)').bind(payload).run()
      if(saved.meta.changes!==1) throw Error('concurrent scan')
    }
    const warning=authRejected?' GitHub 令牌被拒绝，已通过公开接口查新。请更新只读令牌。':''
    const summary='检查完成，共 '+index.issues.length+' 期，本次新增 '+(index.issues.length-previous.issues.length)+' 期。'+warning
    await log(env,'scan',summary)
    return {index,summary}
  } catch(error) {
    const reason=typeof error?.safeReason==='string'?error.safeReason.slice(0,100):''
    await log(env,'scan','检查失败，保留原索引。'+reason)
    throw Object.assign(Error('catalog scan failed'),{retryAt:error?.retryAt})
  }
}

// These short-lived timer markers share the existing three-day deduplication store.
const mark=(db,id)=>db.prepare('INSERT OR IGNORE INTO processed VALUES(?,unixepoch()) RETURNING id')
  .bind(id).first()
const retryKey=(week,minute)=>'retry:'+week+':'+String(minute).padStart(2,'0')
async function retryLater(env,week,minute,time,retryAt){
  const start=time-minute*60000
  const next=slots.find(n=>n>minute && (retryAt===undefined ||
    (Number.isFinite(retryAt) && start+n*60000>=retryAt)))
  if(next) await mark(env.DB,retryKey(week,next))
  const label=next?new Date(start+next*60000+28800000).toISOString().slice(11,16):null
  return label?'预计 '+label+' 重试。':'本周不再重试。'
}
async function resume(env,week,time,slot){
  const row=await env.DB.prepare(`SELECT payload FROM week_plan, catalog_snapshot WHERE week=? AND
    json_array_length(ids)>(SELECT count(*) FROM test_digest WHERE substr(week,1,10)=?)
    AND NOT EXISTS (SELECT 1 FROM test_digest WHERE message_id IS NULL)
    AND EXISTS (SELECT 1 FROM processed WHERE id=? || json_extract(payload,'$.source_sha'))`)
    .bind(week,week,'fresh:'+week+':').first()
  if(!row || !await mark(env.DB,slot)) return
  const result=await digest(env,JSON.parse(row.payload),historical(env),time)
  return log(env,'weekly',result)
}
async function publish(env,baseline,week,minute,time){
  const current=await check(env,baseline).catch(async error=>{
    const notice=await retryLater(env,week,minute,time,error.retryAt)
    await log(env,'weekly','查新失败，本次未推送。'+notice)
    throw error
  })
  try {
    await mark(env.DB,'fresh:'+week+':'+current.index.source_sha)
    const result=await digest(env,current.index,historical(env),time,{
      onVerifyFailure:retryAt=>retryLater(env,week,minute,time,retryAt)
    })
    await log(env,'weekly',result)
  } catch {
    await log(env,'weekly','汇总异常，请核对频道和发送记录。')
    throw Error('weekly digest failed')
  }
}
function weeklySlot(minute){
  if(minute===0) return weekly
  if(minute>=10 && slots.includes(minute)) return backoff
  // 18:01–09, 18:11–19, 19:01–09 and 19:11–19 in Shanghai.
  if(minute>=1 && minute<=79 && minute%60<=19 && minute%10!==0) return follow
  return null
}

export async function tasks(env,{cron:trigger,scheduledTime:time},baseline){
  if(!direct(env)) return
  if(trigger===daily){
    await check(env,baseline)
    return
  }
  if(!Number.isSafeInteger(time)) return
  const date=new Date(time)
  if(date.getUTCDay()!==0) return
  const minute=(date.getUTCHours()-10)*60+date.getUTCMinutes()
  const cron=weeklySlot(minute)
  const legacy=trigger===legacyFollow && minute>=1 && minute<=9
  if(!cron || (trigger!==unified && trigger!==cron && !legacy)) return
  if(env.CHANNEL_WEEKLY!=='enabled'){
    if(cron===weekly) await check(env,baseline)
    return
  }
  const week=monday(time)
  const slot='timer:'+week+':'+minute
  if(cron===weekly){
    if(!await mark(env.DB,'initial:'+week)) return
    return publish(env,baseline,week,minute,time)
  }
  if(slots.includes(minute)){
    // Only the unified Sunday trigger can claim a missed first run. A prior
    // scan (including a rate-limited one) already owns the weekly marker.
    const first=trigger===unified && await mark(env.DB,'initial:'+week)
    // Consume the due ticket atomically. A missed slot can be picked up later this Sunday.
    const due=first || await env.DB.prepare('DELETE FROM processed WHERE id BETWEEN ? AND ? RETURNING id')
      .bind(retryKey(week,0),retryKey(week,minute)).first()
    if(due && await mark(env.DB,slot)) return publish(env,baseline,week,minute,time)
  }
  if(cron===follow) return resume(env,week,time,slot)
}
export async function taskStatus(env){
  const {results}=await env.DB.prepare('SELECT * FROM task_status ORDER BY task').all()
  const time=sec=>new Date((sec+28800)*1000).toISOString().slice(0,16).replace('T',' ')
  return ['北京时间 · 每日 10:11 查新 · '+(env.CHANNEL_WEEKLY==='enabled'?'周日 18:00 频道汇总':'频道汇总已关闭'),
    ...results.map(r=>(r.task==='scan'?'查新':'汇总')+' '+time(r.checked)+' · '+r.result)].join('\n')
}
