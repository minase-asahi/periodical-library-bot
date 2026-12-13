// Keep in sync with sources/github_tree.py. No blob contents are requested.
import magazines from '../../config/magazines.json' with {type:'json'}

const repository = 'hehonghui/awesome-english-ebooks'
const endpoint = 'https://api.github.com/repos/'+repository+'/git/trees/master?recursive=1'
const root = 'https://github.com/'+repository+'/tree/master/'
const formats = ['epub','mobi','pdf','azw3']
const byDirectory = new Map(magazines.map(m=>[m.directory,m]))

function dateLabel(magazine,relative) {
  const match = /^(?:(\d{4})\/)?([a-z_]*)(\d{4}\.\d{2}(?:\.\d{2})?)$/.exec(relative)
  if (!match || match[2] !== magazine.folder_prefix) return null
  const [,year,,label] = match
  const monthly = magazine.frequency === 'monthly'
  if ((year && !label.startsWith(year)) || (!monthly && label.length!==10)) {
    throw Error('inconsistent issue date')
  }
  const iso = label.replaceAll('.','-')
  const full = iso.length===7 ? iso+'-01' : iso
  const date = new Date(full+'T00:00:00Z')
  if (full.startsWith('0000') || !Number.isFinite(+date) || date.toISOString().slice(0,10)!==full) {
    throw Error('invalid issue date')
  }
  return {label,published:monthly?iso.slice(0,7):iso}
}

function collect(doc) {
  if (doc?.truncated!==false || typeof doc.sha!=='string' || !/^[0-9a-f]{40}$/.test(doc.sha) ||
      !Array.isArray(doc.tree) || !doc.tree.length) throw Error('incomplete upstream tree')
  const blobs = new Map()
  const issues = new Map()
  const found = new Set()
  for (const item of doc.tree) {
    if (typeof item?.path!=='string' || !['tree','blob','commit'].includes(item.type)) {
      throw Error('malformed tree entry')
    }
    const {path,type,mode,size} = item
    if (type==='blob' && ['100644','100755'].includes(mode) && Number.isSafeInteger(size) && size>0) {
      blobs.set(path,size)
    }
    if (type!=='tree') continue
    const slash = path.indexOf('/')
    const mag = byDirectory.get(path.slice(0,slash))
    if (!mag || slash<0) continue
    const dates = dateLabel(mag,path.slice(slash+1))
    if (!dates) continue
    const id = mag.id+'_'+dates.published
    const existing = issues.get(id)
    if (existing && existing.label!==dates.label) throw Error('ambiguous monthly labels')
    // An issue might appear both directly and under a year archive.
    if (!existing || path.length<existing.path.length) issues.set(id,{id,mag,path,...dates})
    found.add(mag.id)
  }
  if (found.size!==magazines.length) throw Error('missing magazine')
  return {issues,blobs}
}

function record({id,mag,path,label,published},blobs,old,now) {
  const stem = path+'/'+mag.file_prefix+label+'.'
  const present = formats.filter(ext=>blobs.has(stem+ext))
  const assets = Object.fromEntries(present.map(ext=>[ext,{path:stem+ext,size:blobs.get(stem+ext)}]))
  const metadata = {
    issue_id:id, magazine_id:mag.id, title:mag.name, publication_date:published,
    date_precision:published.length===7?'month':'day', date_source:'upstream_directory',
    cover_url:null, formats:present, assets, source_url:root+path, rights_status:old?.rights_status==='denied'?'denied':'unknown',
  }
  const same = old && Object.keys(metadata).every(key=>key==='assets' || key==='formats' || old[key]===metadata[key])
    && old.formats?.length===present.length && Object.keys(old.assets??{}).length===present.length
    && present.every((ext,i)=>old.formats[i]===ext && old.assets?.[ext]?.path===assets[ext].path
      && old.assets[ext].size===assets[ext].size)
  return {...metadata,discovered_at:old?.discovered_at??now,updated_at:same?old.updated_at:now}
}

function descending(a,b) {
  const left = a.publication_date===b.publication_date?a.issue_id:a.publication_date
  const right = a.publication_date===b.publication_date?b.issue_id:b.publication_date
  return left===right?0:left>right?-1:1
}

function failure(safeReason,retryAt) {
  return Object.assign(Error('upstream tree unavailable'),{safeReason,retryAt})
}

function httpFailure({status,headers}) {
  const reason='GitHub HTTP '+status
  const delay=Number(headers.get('retry-after'))*1000
  const reset=Number(headers.get('x-ratelimit-reset'))*1000
  const empty=headers.get('x-ratelimit-remaining')==='0'
  if (status===429 || (status===403 && (empty || delay>0))) {
    const retryAt=Math.max(Date.now()+60000,delay>0?Date.now()+delay:0,empty && reset>0?reset:0)
    return failure(reason+' · 请求限流',retryAt)
  }
  return failure(reason,status>=500 || status===408?undefined:null)
}

async function requestTree(env,token) {
  const auth=token?{Authorization:'Bearer '+token}:{}
  try {
    return await (env.github??fetch)(endpoint,{
      redirect:'manual',signal:AbortSignal.timeout(10000),
      headers:{Accept:'application/vnd.github+json','User-Agent':'PeriodicalLibrary',...auth},
    })
  } catch(error) {
    throw failure(error?.name==='TimeoutError'?'GitHub 请求超时':'GitHub 网络异常')
  }
}

async function validatedTree(response,previous) {
  if(response.status!==200) throw httpFailure(response)
  let doc
  try {doc=await response.json()}
  catch {throw failure('GitHub 响应格式异常')}
  try {return buildIndex(doc,previous)}
  catch {throw failure('目录或历史索引校验失败',null)}
}

export async function scanWithStatus(env,previous) {
  const response=await requestTree(env,env.GITHUB_READ_TOKEN)
  if(!env.GITHUB_READ_TOKEN || response.status!==401) {
    return {index:await validatedTree(response,previous),authRejected:false}
  }
  // Retry this public tree only on rejected credentials. Never bypass a rate limit.
  await response.body?.cancel().catch(()=>console.warn('GitHub response cleanup failed'))
  try {
    const anonymous=await requestTree(env)
    return {index:await validatedTree(anonymous,previous),authRejected:true}
  } catch(error) {
    throw failure('GitHub 令牌被拒绝，公开查新失败。'+(error.safeReason??'请稍后重试。'),error.retryAt)
  }
}

export async function scan(env,previous) {
  return (await scanWithStatus(env,previous)).index
}

function buildIndex(doc,previous) {
  const {issues,blobs} = collect(doc)
  if (previous!=null && !Array.isArray(previous.issues)) throw Error('invalid previous index')
  const history = new Map()
  for (const old of previous?.issues??[]) {
    if (!issues.has(old.issue_id) || history.has(old.issue_id) ||
        !Number.isFinite(Date.parse(old.discovered_at)) || !Number.isFinite(Date.parse(old.updated_at))) {
      throw Error('missing or invalid historical issue')
    }
    history.set(old.issue_id,old)
  }
  const now = new Date().toISOString().slice(0,19)+'Z'
  const rows = Array.from(issues.values(),item=>record(item,blobs,history.get(item.id),now)).sort(descending)
  const unchanged = previous?.source_sha===doc.sha && history.size===rows.length
    && rows.every((row,i)=>row.issue_id===previous.issues[i].issue_id && row.updated_at===previous.issues[i].updated_at)
  return {generated_at:unchanged?previous.generated_at:now,source_sha:doc.sha,issues:rows}
}
