const valid = value => typeof value === 'string' && /^[\w-]{8,512}$/.test(value)
export function access(env, issue) {
  const empty = {formats:[],cover_url:null,files:{}}
  if (!env.GRANTS) return empty
  try {
    const grant = JSON.parse(env.GRANTS)?.[issue.issue_id]
    if (grant?.approved !== true || issue.rights_status === 'denied') return empty
    const formats = issue.formats.filter(f => valid(grant.files?.[f]))
    return {formats,cover_url:valid(grant.cover) ? grant.cover : null,
      files:Object.fromEntries(formats.map(f => [f,grant.files[f]]))}
  } catch {
    console.warn('invalid file grant configuration')
    return empty
  }
}

export async function telegram(env,method,params,retry=true) {
  if (!env.BOT_TOKEN) throw Error('Telegram not configured')
  const body = await (async () => {
    try {
      const resp = await (env.transport ?? fetch)('https://api.telegram.org/bot'+env.BOT_TOKEN+'/'+method,{
        method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(params),
        signal:AbortSignal.timeout(10000),redirect:'manual'
      })
      if (resp.status >= 300 && resp.status < 400) throw Error('redirect refused')
      if (resp.status === 408 || resp.status >= 500) throw Error('uncertain response')
      const result = await resp.json()
      if (resp.ok === false && result?.ok === true) throw Error('conflicting response')
      return result
    } catch { throw Error('Telegram connection failed') }
  })()
  if (body?.ok === true) return body.result
  if (body?.ok !== false) throw Error('Invalid Telegram response')
  const seconds = body?.parameters?.retry_after
  if (retry && body?.error_code === 429 && Number.isInteger(seconds) && seconds >= 0 && seconds <= 4) {
    await new Promise(resolve=>setTimeout(resolve,seconds*1000))
    return telegram(env,method,params,false)
  }
  if (method.startsWith('edit') && body?.description?.includes('message is not modified')) return true
  const retryAt=body?.error_code===429 && Number.isSafeInteger(seconds) && seconds>0
    ? Date.now()+seconds*1000 : undefined
  throw Object.assign(Error('Telegram rejected request'),{code:body?.error_code,retryAt})
}

async function sendPhoto(env,userId,{photo,ref},caption,reply_markup){
  if (typeof photo==='string') return telegram(env,'sendPhoto',{
    chat_id:userId,photo,caption,reply_markup,protect_content:!!ref})
  const form=new FormData()
  form.set('chat_id',String(userId))
  form.set('caption',caption)
  if (ref) form.set('protect_content','true')
  form.set('reply_markup',JSON.stringify(reply_markup))
  form.set('photo',new Blob([photo.bytes],{type:photo.type}),photo.type==='image/png'?'cover.png':'cover.jpg')
  const res=await (env.transport??fetch)('https://api.telegram.org/bot'+env.BOT_TOKEN+'/sendPhoto',{
    method:'POST',body:form,redirect:'manual',signal:AbortSignal.timeout(15000)
  })
  if(!res.ok) throw Error('cover rejected')
  const data=await res.json()
  if(!data.ok) throw Error('cover rejected')
  return data.result
}

export function messenger(env, event) {
  const notify = (chat_id,text,inline_keyboard=[],retry=true) => telegram(env,'sendMessage',{
    chat_id,text,reply_markup:{inline_keyboard},link_preview_options:{is_disabled:true}
  },retry)
  async function send(text,keyboard=[],options={}) {
    const {userId,callback,messageId,photo} = event
    const item={chat_id:userId,message_id:messageId}
    if (options.forceReply) return telegram(env,'sendMessage',{chat_id:userId,text,
      reply_markup:{force_reply:true,selective:true},link_preview_options:{is_disabled:true}})
    const reply_markup={inline_keyboard:keyboard}
    if (callback && !options.fresh && !photo && !options.photo) {
      try {
        return await telegram(env,'editMessageText',{...item,text,reply_markup,
          link_preview_options:{is_disabled:true}})
      } catch(e) {
        if (e.code !== 400) throw e
      }
    }
    const result = options.photo
      ? await sendPhoto(env,userId,options,text,reply_markup)
        .catch(()=>notify(userId,text,keyboard))
      : await notify(userId,text,keyboard)
    if (callback) await telegram(env,'editMessageReplyMarkup',{...item,reply_markup:{inline_keyboard:[]}})
      .catch(()=>console.warn('stale keyboard'))
    return result
  }
  return {send,notify}
}

export async function deliver(ctx,issue,format) {
  const file = access(ctx.env,issue).files[format]
  if (!file) return ctx.send('本期文件暂不可用。')
  const fields = {issue_id:issue.issue_id,magazine_id:issue.magazine_id,file_format:format}
  try {
    const result=await telegram(ctx.env,'sendDocument',{chat_id:ctx.userId,document:file})
    if(!result?.document?.file_id || !Number.isSafeInteger(result.message_id) || result.message_id<=0)
      throw Error('missing delivery receipt')
  } catch (error) {
    if(!Number.isInteger(error.code) || error.code>=500)
      return ctx.send('未能确认文件发送结果，请先查看聊天记录。',[],{fresh:true})
    await ctx.track('delivery_failure',fields)
    const url = ctx.magazines.find(m=>m.id===issue.magazine_id).official_url
    return ctx.send('文件发送失败，请稍后重试或访问期刊官网。',[[{text:'访问官网',url}]],{fresh:true})
  }
  await ctx.track('delivery_success',fields)
}
