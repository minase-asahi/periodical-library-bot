import magazines from '../../config/magazines.json' with {type:'json'}
import {matches} from './personal.mjs'
import {allowed,isProduction} from './environment.mjs'

const formats=['epub','pdf','mobi','azw3']
const validSha=sha=>typeof sha==='string' && /^[a-f0-9]{40}$/.test(sha)
const rawUrl=(sha,file)=>'https://raw.githubusercontent.com/hehonghui/awesome-english-ebooks/'+sha+'/'+file.path
const readerEnabled=env=>env?.READER_LINKS==='enabled' && isProduction(env) &&
  typeof env.ANALYTICS_HMAC_SECRET==='string' && env.ANALYTICS_HMAC_SECRET.length>=32
const encoder=new TextEncoder()

// Separate this namespace from analytics user IDs. A shared URL contains no reader identity.
const message=(env,id,format,tag)=>encoder.encode((tag?'reader-link:v2:'+tag+':':'reader-link:v1:')+
  env.BOT_USERNAME+':'+id+'.'+format)
const sign=async(key,data)=>Array.from(new Uint8Array(await crypto.subtle.sign('HMAC',key,data)),
  b=>b.toString(16).padStart(2,'0')).join('')
const readerKey=env=>crypto.subtle.importKey('raw',encoder.encode(env.ANALYTICS_HMAC_SECRET),
  {name:'HMAC',hash:'SHA-256'},false,['sign','verify'])

export function eligible(issue,format){
  const mag=magazines.find(m=>m.id===issue?.magazine_id)
  const file=issue?.assets?.[format]
  return !!mag && issue.rights_status!=='denied' && Array.isArray(issue.formats) && issue.formats.includes(format) &&
    formats.includes(format) && Number.isSafeInteger(file?.size) && file.size>0 &&
    matches(mag,issue,file.path,format)
}

export async function readerAssets(env,issue,sha,updateId){
  if(!readerEnabled(env) || !validSha(sha)) return {}
  const available=formats.filter(f=>eligible(issue,f))
  if(!available.length) return {}
  const key=await readerKey(env)
  // A card can be forwarded. Attribute a visit to that card, never to the visitor's IP.
  const cardTag=Number.isSafeInteger(updateId) && updateId>=0
    ? (await sign(key,encoder.encode('reader-card:v1:'+env.BOT_USERNAME+':'+updateId))).slice(0,32) : ''
  const files=await Promise.all(available.map(async format=>{
    const token=await sign(key,message(env,issue.issue_id,format,cardTag))
    const link=env.CHANNEL_LINK_ORIGIN+'/r/'+token+'/'+(cardTag?cardTag+'/':'')+issue.issue_id+'.'+format
    const file=issue.assets[format]
    return [format,{...file,url:rawUrl(sha,file),link,cardTag}]
  }))
  return Object.fromEntries(files)
}

async function authorized(env,reader,key,id,format,tag){
  if(reader){
    if(!readerEnabled(env) || key.length!==64) return false
    const signature=Uint8Array.from(key.match(/../g),v=>parseInt(v,16))
    return crypto.subtle.verify('HMAC',await readerKey(env),signature,message(env,id,format,tag))
  }
  if(tag || key.length!==32) return false
  const sent=await env.DB.prepare('SELECT issues FROM test_digest WHERE link_key=? AND message_id IS NOT NULL').bind(key).first()
  return sent && JSON.parse(sent.issues).includes(id)
}

async function countVisit(db,event,tag,id){
  // Use the same Beijing day even if the first write fails across midnight.
  const seconds=Math.floor(Date.now()/1000)
  try {
    const result=await db.prepare(`INSERT INTO daily_totals(day,event_name,total)
      VALUES(date(?,'unixepoch','+8 hours'),?,1)
      ON CONFLICT(day,event_name) DO UPDATE SET total=total+1`).bind(seconds,event).run()
    if(!result?.success || result.meta?.changes===0) throw Error('count not saved')
    if(!tag) return
    // The reader may click before the bot gets its send receipt. Join by card at report time.
    // A GET has neither a Telegram identity nor an update number.
    const click=await db.prepare(`INSERT INTO events(event_id,event_name,anonymous_user_id,timestamp,issue_id,update_id)
      VALUES (?, 'card_link_open','',?,?,0) ON CONFLICT(event_id) DO NOTHING`)
      .bind(tag+':card_link_open',seconds,id).run()
    if(!click?.success) throw Error('card attribution unavailable')
  } catch {
    try {
      const gap=await db.prepare(`INSERT OR IGNORE INTO analytics_gaps(day)
        VALUES(unixepoch(?,'unixepoch','+8 hours','start of day','-8 hours'))`).bind(seconds).run()
      if(!gap?.success) throw Error('gap not saved')
    } catch {
      console.warn('Link analytics unavailable; gap marker could not be saved')
    }
  }
}

export async function redirect(request,env,load){
  const url=new URL(request.url)
  const miss=()=>new Response(null,{status:404})
  if(!['GET','HEAD'].includes(request.method) || !allowed(env) ||
    !env.CHANNEL_LINK_ORIGIN || url.origin!==env.CHANNEL_LINK_ORIGIN) return miss()
  const parts=/^\/([dr])\/([a-f0-9]{32}|[a-f0-9]{64})\/(?:([a-f0-9]{32})\/)?([a-z_]+_\d{4}-\d{2}(?:-\d{2})?)\.(pdf|epub|mobi|azw3)$/.exec(url.pathname)
  if(!parts) return miss()
  const [,route,key,tag,id,format]=parts
  const reader=route==='r'
  const bucket=reader?'reader:'+ (request.headers.get('CF-Connecting-IP')??'unknown'):'link:'+key+':'+id+':'+format
  if(env.LIMITER && !(await env.LIMITER.limit({key:bucket})).success)
    return new Response(null,{status:429})
  if(!await authorized(env,reader,key,id,format,tag)) return miss()
  const index=await load(env,isProduction(env))
  const issue=index.issues.find(i=>i.issue_id===id)
  if(!eligible(issue,format) || !validSha(index.source_sha)) return miss()
  const target=rawUrl(index.source_sha,issue.assets[format])
  if(request.method==='GET' && !/bot|crawler|spider|preview/i.test(request.headers.get('user-agent')??'') &&
     !['sec-purpose','purpose'].some(h=>/prefetch/i.test(request.headers.get(h)??''))){
    await countVisit(env.DB,(reader?'reader_link_':'github_link_')+format,tag,id)
  }
  return new Response(null,{status:302,headers:{Location:target,'Cache-Control':'no-store','Referrer-Policy':'no-referrer'}})
}
