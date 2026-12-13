import {eligible} from './links.mjs'
import {allowed,isProduction} from './environment.mjs'
import {rangeReader} from './personal.mjs'
import {previewEpub} from './epub.mjs'
import {telegram,access} from './telegram.mjs'

export async function cover(env,issue,sha){
  if((env.DEPLOYMENT || env.BOT_USERNAME) && !allowed(env)) return null
  if(issue.rights_status==='denied') return null
  if(env.coverLoader) return env.coverLoader(issue)
  const saved=access(env,issue).cover_url
  if(saved) return saved
  if(!/^[a-f0-9]{40}$/.test(sha) || !eligible(issue,'epub')) return null
  const asset=issue.assets.epub
  const url='https://raw.githubusercontent.com/hehonghui/awesome-english-ebooks/'+sha+'/'+asset.path
  const deadline=AbortSignal.timeout(40000)
  let retried=false
  const read=async(start,end)=>{
    if(deadline.aborted) throw Error('cover timeout')
    const part=()=>rangeReader(env,{...asset,url},AbortSignal.timeout(15000))(start,end)
    try {return await part()}
    catch(e){
      if(retried || deadline.aborted || !(e instanceof TypeError || e.name==='TimeoutError')) throw e
      retried=true
      return part()
    }
  }
  return (await previewEpub(read,asset.size,{coverOnly:true})).cover
}

async function sendImage(env,photo,{text,...params}){
  if(typeof photo==='string') return telegram(env,'sendPhoto',{...params,caption:text,photo},false)
  const body=new FormData()
  body.set('chat_id',String(params.chat_id))
  body.set('caption',text)
  body.set('disable_notification','true')
  body.set('reply_markup',JSON.stringify(params.reply_markup))
  body.set('photo',new Blob([photo.bytes],{type:photo.type}),photo.type==='image/png'?'cover.png':'cover.jpg')
  const res=await (env.transport??fetch)('https://api.telegram.org/bot'+env.BOT_TOKEN+'/sendPhoto',{
    method:'POST',body,redirect:'manual',signal:AbortSignal.timeout(20000)
  })
  if(res.status>=300 && res.status<400) throw Error('redirect refused')
  const reply=await res.json()
  if(reply.ok===false) throw Object.assign(Error('photo rejected'),{code:reply.error_code})
  if(!res.ok || reply.ok!==true) throw Error('missing receipt')
  return reply.result
}

export async function publish(env,photo,params){
  if(!allowed(env) || (isProduction(env) && String(params.chat_id)!==env.CHANNEL_ID))
    throw Error('invalid channel deployment')
  if(photo){
    try {return await sendImage(env,photo,params)}
    catch(error){if(error.code!==400) throw error}
  }
  return telegram(env,'sendMessage',params,false)
}
