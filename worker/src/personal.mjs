import {isAdmin} from './menu.mjs'
import {allowed} from './environment.mjs'
import {telegram} from './telegram.mjs'
import {previewEpub} from './epub.mjs'

const raw='https://raw.githubusercontent.com/hehonghui/awesome-english-ebooks/'
const maxBytes=50*1024*1024
const encoder=new TextEncoder()

export function matches(m,issue,path,ext) {
  if (typeof path!=='string' || !/^[a-zA-Z0-9_./]+$/.test(path)) return false
  const parts=path.split('/')
  const [folder,name]=parts.slice(-2)
  if (![3,4].includes(parts.length) || parts[0]!==m.directory) return false
  if (parts.length===4 && parts[1]!==issue.publication_date.slice(0,4)) return false
  const date=folder.slice(m.folder_prefix.length)
  if (!/^\d{4}\.\d\d(?:\.\d\d)?$/.test(date) || folder!==m.folder_prefix+date) return false
  const precision=m.frequency==='monthly'?7:10
  return date.slice(0,precision).replaceAll('.','-')===issue.publication_date &&
    name===m.file_prefix+date+'.'+ext && issue.issue_id===m.id+'_'+issue.publication_date
}

export function personalAssets(ctx,issue){
  const {env,sourceSha}=ctx
  if (!isAdmin(ctx) || env.PERSONAL_READING!=='enabled' ||
      !allowed(env) || issue.rights_status==='denied' ||
      !/^[a-f0-9]{40}$/.test(sourceSha)) return {}
  const m=ctx.magazines.find(item=>item.id===issue.magazine_id)
  if (!m?.directory) return {}
  return Object.fromEntries(['epub','pdf','mobi'].flatMap(ext=>{
    const asset=issue.assets?.[ext]
    if (!asset || !issue.formats.includes(ext) || !Number.isSafeInteger(asset.size) ||
        asset.size<=0 || asset.size>maxBytes || !matches(m,issue,asset.path,ext)) return []
    return [[ext,{...asset,url:raw+sourceSha+'/'+asset.path}]]
  }))
}

export async function retrieve(env,asset,range=null,signal=null){
  const headers={'Accept-Encoding':'identity',...(range?{Range:range}:{})}
  const response=await (env.sourceFetch??fetch)(asset.url,{
    headers,redirect:'manual',signal:signal??AbortSignal.timeout(range?25000:60000)
  })
  const length=response.headers.get('content-length')
  if (response.status!==(range?206:200) || !response.body ||
      (!range && length!==null && Number(length)!==asset.size)) {
    await response.body?.cancel()
    throw Error('source unavailable')
  }
  return response
}

export function rangeReader(env,asset,signal=null){
  return async(start,end)=>{
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start<0 ||
        end>asset.size || end<=start || end-start>3*1024*1024) throw Error('invalid range')
    const part=start+'-'+(end-1)
    const res=await retrieve(env,asset,'bytes='+part,signal)
    if (res.headers.get('content-range')!=='bytes '+part+'/'+asset.size) {
      await res.body.cancel()
      throw Error('unexpected range')
    }
    const bytes=new Uint8Array(end-start)
    const reader=res.body.getReader()
    let position=0
    while(true){
      const {done,value}=await reader.read()
      if(done) break
      if(position+value.byteLength>bytes.length){
        await reader.cancel()
        throw Error('oversize range')
      }
      bytes.set(value,position)
      position+=value.byteLength
    }
    if (position!==bytes.length) throw Error('incomplete range')
    return bytes
  }
}

// Stream the upstream body between multipart boundaries. Do not buffer a full magazine.
function multipart(asset,stream,chatId){
  const boundary='library-'+crypto.randomUUID()
  const prefix='--'+boundary+'\r\nContent-Disposition: form-data; name="'
  const field=(k,v)=>prefix+k+'"\r\n\r\n'+v+'\r\n'
  const before=encoder.encode(field('chat_id',chatId)+
    prefix+'document"; filename="'+asset.path.split('/').at(-1)+'"\r\nContent-Type: application/octet-stream\r\n\r\n')
  const after=encoder.encode('\r\n--'+boundary+'--\r\n')
  const length=before.length+asset.size+after.length
  const pipe=typeof FixedLengthStream==='function'?new FixedLengthStream(length):new TransformStream()
  const write=async()=>{
    const writer=pipe.writable.getWriter()
    try {
      await writer.write(before)
      const reader=stream.getReader()
      let count=0
      while(true){
        const {value,done}=await reader.read()
        if(done) break
        count+=value.byteLength
        if(count>asset.size) throw Error('oversize file')
        await writer.write(value)
      }
      if(count!==asset.size) throw Error('truncated file')
      await writer.write(after)
      await writer.close()
    } catch(e) {await writer.abort(e);throw e}
  }
  return {write,body:pipe.readable,headers:{'Content-Type':'multipart/form-data; boundary='+boundary}}
}

async function upload(env,asset,userId){
  const source=await retrieve(env,asset)
  const {body,headers,write}=multipart(asset,source.body,userId)
  const request=(env.transport??fetch)('https://api.telegram.org/bot'+env.BOT_TOKEN+'/sendDocument',{
    method:'POST',body,headers,redirect:'manual',signal:AbortSignal.timeout(65000)
  })
  const [res]=await Promise.all([request,write()])
  if(!res.ok) throw Error('upload rejected')
  const data=await res.json()
  if(!data.ok || !data.result?.document?.file_id) throw Error('upload unconfirmed')
  return data.result
}

export async function sendPersonal(ctx,issue,format){
  const files=personalAssets(ctx,issue)
  if (!Object.hasOwn(files,format) || !ctx.env.BOT_TOKEN) throw Error('private only')
  const asset=files[format]
  const {env,userId}=ctx
  const ref=ctx.sourceSha+'/'+asset.path
  const cached=await env.DB.prepare('SELECT file_id FROM document_cache WHERE ref=?')
    .bind(ref).first('file_id')
  if (cached) {
    try {
      return await telegram(env,'sendDocument',{chat_id:userId,document:cached})
    } catch(e) { if(e.code!==400) throw e }
  }
  const result=await upload(env,asset,userId)
  await env.DB.prepare('INSERT OR REPLACE INTO document_cache(ref,file_id) VALUES(?,?)')
    .bind(ref,result.document.file_id).run().catch(()=>console.warn('document cache unavailable'))
  return result
}

export async function issueCover(ctx,asset){
  const ref='cover/'+ctx.sourceSha+'/'+asset.path
  try {
    const cached=await ctx.env.DB?.prepare('SELECT file_id FROM document_cache WHERE ref=?')
      .bind(ref).first('file_id')
    if (cached) return {photo:cached,ref}
  } catch {console.warn('cover cache lookup unavailable')}
  try {
    const signal=AbortSignal.timeout(10000)
    const read=rangeReader(ctx.env,asset,signal)
    const {cover}=await previewEpub(read,asset.size,{coverOnly:true})
    return cover?{photo:cover,ref}:{}
  } catch {return {}}
}

export async function rememberCover(ctx,options,result){
  if (!options.ref || !ctx.env.DB) return
  const handle=result?.photo?.at(-1)?.file_id
  try {
    if (handle && handle!==options.photo) {
      await ctx.env.DB.prepare('INSERT OR REPLACE INTO document_cache(ref,file_id) VALUES(?,?)')
        .bind(options.ref,handle).run()
    } else if (!handle && typeof options.photo==='string') {
      await ctx.env.DB.prepare('DELETE FROM document_cache WHERE ref=?').bind(options.ref).run()
    }
  } catch {console.warn('cover cache update unavailable')}
}
