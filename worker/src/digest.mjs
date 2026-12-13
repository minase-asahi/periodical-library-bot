import magazines from '../../config/magazines.json' with {type:'json'}
import {verify} from './channel.mjs'
import {access} from './telegram.mjs'
import {cover,publish} from './issue-post.mjs'
import {eligible} from './links.mjs'
import {allowed,isProduction} from './environment.mjs'

const names = new Map(magazines.map(m=>[m.id,m.name]))
const blocked = '周报发送结果待核对，已暂停推送。'
const day = 86400000
export function monday(ms) {
  const local = new Date(ms+8*3600000)
  return new Date(local.getTime()-(local.getUTCDay()+6)%7*day).toISOString().slice(0,10)
}
function valid({magazine_id,publication_date,issue_id}) {
  if (!names.has(magazine_id) || issue_id!==magazine_id+'_'+publication_date ||
      !/^\d{4}-\d{2}(-\d{2})?$/.test(publication_date)) return false
  const full = publication_date.length===7 ? publication_date+'-01' : publication_date
  const parsed = new Date(full)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(full)
}
const dotted = value=>value.replaceAll('-','.')
function candidates(env,index,seen){
  const source=env.CHANNEL_LINK_ORIGIN && typeof index.source_sha==='string' &&
    /^[a-f0-9]{40}$/.test(index.source_sha)
  return new Map(index.issues.flatMap(issue=>{
    if(seen.has(issue.issue_id) || issue.rights_status==='denied') return []
    const granted=access(env,issue).formats
    const downloads=['pdf','epub','mobi','azw3'].flatMap(format=>{
      const external=source && eligible(issue,format)
      return external || granted.includes(format)?[{format,external}]:[]
    })
    // The legacy test bot can still exercise navigation without a link origin.
    if(!downloads.length && env.CHANNEL_LINK_ORIGIN) return []
    return [[issue.issue_id,{issue,downloads}]]
  }))
}
function message(env,chat_id,{issue,downloads},n,total,key) {
  const link=(text,payload)=>({text,url:'https://t.me/'+env.BOT_USERNAME+'?start=ch_'+payload})
  const buttons=downloads.map(({format:f,external})=>{
    const text='↓ '+f.toUpperCase()
    return external?{text,url:env.CHANNEL_LINK_ORIGIN+'/d/'+key+'/'+issue.issue_id+'.'+f}
      :link(text,'dl_'+f+'_'+issue.issue_id)
  })
  const text=names.get(issue.magazine_id)+'  ·  '+dotted(issue.publication_date)+
    '\n📚 外刊图书馆   /   本周更新  '+(n+1)+' / '+total
  const navigation=[link('📖 本期详情',issue.issue_id),link('📚 浏览全部','home')]
  const inline_keyboard=buttons.length?[buttons,navigation]:[navigation]
  return {chat_id,text,reply_markup:{inline_keyboard},disable_notification:true}
}

async function post(env,chat,week,item,n,total,sha) {
  const {issue}=item
  const key=crypto.randomUUID().replaceAll('-','')
  const slot=week+'#'+String(n+1).padStart(2,'0')
  const photo=await cover(env,issue,sha).catch(()=>null)
  const params=message(env,chat,item,n,total,key)
  const lock=await env.DB.prepare(`INSERT OR IGNORE INTO test_digest(week,issues,link_key)
    SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM test_channel WHERE id=1 AND chat_id=? AND state='pinned')
    AND NOT EXISTS (SELECT 1 FROM test_digest WHERE message_id IS NULL OR substr(week,1,10)>?)
    AND NOT EXISTS (SELECT 1 FROM test_digest d,json_each(d.issues) i WHERE i.value=?) RETURNING week`)
    .bind(slot,JSON.stringify([issue.issue_id]),key,chat,week,issue.issue_id).first()
  if(!lock) return '其他任务已处理或正在发送。'
  let receipt
  try {
    receipt=await publish(env,photo,params)
  } catch(error) {
    if (![400,403,429].includes(error.code)) return blocked
    await env.DB.prepare('DELETE FROM test_digest WHERE week=? AND message_id IS NULL').bind(slot).run()
    return 'Telegram 已拒绝发送，本期未发出。'
  }
  if (!Number.isSafeInteger(receipt?.message_id) || receipt.message_id<1) return blocked
  const saved=await env.DB.prepare('UPDATE test_digest SET message_id=? WHERE week=? AND message_id IS NULL RETURNING week')
    .bind(receipt.message_id,slot).first().catch(()=>null)
  return saved ? null : blocked
}

async function sendBatch(env,chat,week,sha,plan,seen,ready){
  const pending=plan.filter(id=>!seen.has(id))
  if(!pending.length) return '本周已经推送。'
  // Keep the original slot IDs when files disappear between batches.
  const batch=pending.filter(id=>ready.has(id)).slice(0,3)
  if(!batch.length) return '待推送期次暂无可用下载。'
  for(const [i,id] of batch.entries()){
    if(i && !env.transport) await new Promise(resolve=>setTimeout(resolve,1100))
    const failed=await post(env,chat,week,ready.get(id),plan.indexOf(id),plan.length,sha)
    if(failed) return failed
  }
  const label=isProduction(env)?'正式频道':'外刊test'
  return label+' 已推送 '+(plan.length-pending.length+batch.length)+' / '+plan.length+' 期。'
}
async function verifyForPlan(env,chat,admin,week,onVerifyFailure){
  try {
    return await verify(env,chat,admin)
  } catch(error) {
    const code=error?.code
    const temporary=code==null || code===408 || code===429 || (code>=500 && code<600)
    const failure='未能核实 Telegram 频道权限，本次未推送。'
    if(temporary && onVerifyFailure){
      const existing=await env.DB.prepare('SELECT week FROM week_plan WHERE week=?').bind(week).first()
      if(!existing){
        const notice=await onVerifyFailure(error?.retryAt)
        if(typeof notice==='string') return failure+notice
      }
    }
    return failure
  }
}
export async function digest(env,index,baseline,scheduledTime,{onVerifyFailure}={}) {
  const admin=Number(env.ADMIN_USER_ID)
  if (!allowed(env) || !env.BOT_TOKEN || !Number.isSafeInteger(admin) || admin<=0 ||
      !Number.isSafeInteger(scheduledTime)) return '机器人或管理员配置无效。'
  try {
    const chat=await env.DB.prepare("SELECT chat_id FROM test_channel WHERE id=1 AND state='pinned'").first('chat_id')
    if (!Number.isSafeInteger(chat) || !/^-100[1-9]\d{0,12}$/.test(String(chat))) return '频道尚未置顶导航。'
    if (isProduction(env) && String(chat)!==env.CHANNEL_ID) return '正式频道 ID 与绑定不匹配。'
    const ids=new Set(index.issues.map(i=>i.issue_id))
    if (!baseline.issues.length || ids.size!==index.issues.length || !index.issues.every(valid) ||
        !baseline.issues.every(i=>ids.has(i.issue_id))) return '索引不完整，已暂停推送。'
    const week=monday(scheduledTime)
    const {results}=await env.DB.prepare('SELECT week,issues,message_id FROM test_digest').all()
    if (results.some(r=>r.message_id===null)) return blocked
    if (results.some(r=>r.week===week || r.week.slice(0,10)>week)) return '本周已经推送。'
    const seen=new Set([...baseline.issues.map(i=>i.issue_id),...results.flatMap(r=>JSON.parse(r.issues))])
    const ready=candidates(env,index,seen)
    if (!ready.size) return '暂无新增期刊。'
    const rows=Array.from(ready.values(),item=>item.issue)
      .sort((a,b)=>b.publication_date.localeCompare(a.publication_date)).slice(0,20)
    const error=await verifyForPlan(env,chat,admin,week,onVerifyFailure)
    if(error) return error
    await env.DB.prepare('INSERT OR IGNORE INTO week_plan(week,ids) VALUES(?,?)')
      .bind(week,JSON.stringify(rows.map(r=>r.issue_id))).run()
    const plan=await env.DB.prepare('SELECT ids FROM week_plan WHERE week=?').bind(week).first('ids')
    return await sendBatch(env,chat,week,index.source_sha,JSON.parse(plan),seen,ready)
  } catch {
    return '未能确认周报状态，请检查频道及数据库。'
  }
}
