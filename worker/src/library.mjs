import { editions, monthsOf, nearest, parseQuery } from './search.mjs'
import {isAdmin} from './menu.mjs'
import {personalAssets,issueCover,rememberCover} from './personal.mjs'
import {readerAssets} from './links.mjs'

const PAGE_SIZE = 12
const button = (text, callback_data) => ({text, callback_data})
const home = button('返回首页', 'home')
const back = [[home]]
const stale = ctx => ctx.send('这个入口已失效，请返回首页重新选择。', back)
const noIssues = ctx => ctx.send('暂无可用期刊，请稍后再试。', [[button('意见反馈', 'feedback')], [home]])
const details = ({issue_id, magazine_id}) => ({issue_id, magazine_id})
const magazineOf = (ctx, id) => ctx.magazines.find(m => m.id === id)
const issueOf = (ctx, id) => ctx.issues.find(issue => issue.issue_id === id)
const monthPage = (id, page) => 'page:' + id + ':' + page
const monthKey = (id, month) => 'month:' + id + ':' + month
const issueButton = (issue, label = issue.publication_date) => button(label, 'issue:' + issue.issue_id)

function group(items, width) {
  return Array.from({length: Math.ceil(items.length / width)},
    (_, i) => items.slice(i * width, (i + 1) * width))
}

function browse(ctx) {
  const buttons = ctx.magazines.map(m => button(m.name, 'mag:' + m.id))
  return ctx.send('外刊图书馆\nPeriodical Library\n\n阅读世界，不止一面。\n\n请选择你感兴趣的期刊。', [
    ...group(buttons, 2),
    [button('最新期刊', 'latest'),button('⌨️ 快捷菜单','shortcuts')],
    [button('意见反馈', 'feedback'), button('使用帮助', 'help')],
    ...(isAdmin(ctx)?[[button('管理面板','admin:home')]]:[]),
  ])
}

function help(ctx) {
  return ctx.send([
    '使用帮助',
    '点击刊名，按月份浏览。也可以直接输入刊名，或加上月份、日期。',
    '检索示例\n经济学人\nWIRED 2026-10\n经济学人 2026年12月\nEconomist 2026-12-05',
    '点「快捷菜单」打开常用按钮。点「收起键盘」可隐藏。反馈时请直接回复提示消息。',
  ].join('\n\n'), [[button('⌨️ 快捷菜单','shortcuts'),button('意见反馈','feedback')],[button('隐私说明', 'privacy'), home]])
}

function privacy(ctx) {
  return ctx.send([
    '隐私说明',
    '为分析使用情况和改进检索，我们使用化名标识记录启动、来源、浏览、检索结果和文件请求等操作。统计中不保存原始搜索词和聊天内容。',
    '打开 GitHub 下载链接会跳转到外部网站。访问按天和格式汇总，私聊链接的首次访问记在原卡片下，转发后也一样。无法确认文件是否下载完成。',
    '反馈内容与回复所需的会话标识单独保存。管理员通过机器人回复，请勿在反馈中填写个人敏感信息。',
    '数据库中的原始事件、反馈及回复标识保留 90 天，过期后仅保留汇总统计。已送达的 Telegram 消息不会随数据库清理而删除。',
  ].join('\n\n'), back)
}

function latest(ctx) {
  const rows = ctx.magazines.flatMap(m => {
    const [issue] = editions(ctx.issues, m.id)
    return issue ? [[issueButton(issue, m.name + ' · ' + issue.publication_date)]] : []
  })
  return rows.length ? ctx.send('最新期刊\n\n请选择一期。', [...rows, [home]]) : noIssues(ctx)
}

function months(ctx, magazine, page = 0) {
  const dates = monthsOf(editions(ctx.issues, magazine.id))
  if (!dates.length) return noIssues(ctx)
  const total = Math.ceil(dates.length / PAGE_SIZE)
  if (!Number.isSafeInteger(page) || page < 0 || page >= total) return stale(ctx)
  const options = dates.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
    .map(date => button(date, monthKey(magazine.id, date)))
  const controls = [
    ...(page > 0 ? [button('上一页', monthPage(magazine.id, page - 1))] : []),
    ...(page + 1 < total ? [button('下一页', monthPage(magazine.id, page + 1))] : []),
  ]
  const label = total > 1 ? ' · ' + (page + 1) + '/' + total : ''
  return ctx.send(magazine.name + '\n\n请选择期刊月份' + label, [
    ...group(options, 3), ...(controls.length ? [controls] : []), [home],
  ])
}

function selection(ctx, magazine, month) {
  const all = editions(ctx.issues, magazine.id)
  const index = monthsOf(all).indexOf(month)
  const page = Math.floor(index / PAGE_SIZE)
  const rows = all.filter(i => i.publication_date.slice(0, 7) === month)
  return {rows, backToMonths: button('返回月份', monthPage(magazine.id, page))}
}

function pick(ctx, magazine, month) {
  const {rows, backToMonths} = selection(ctx, magazine, month)
  if (!rows.length) return stale(ctx)
  if (rows.length === 1) return card(ctx, rows[0])
  return ctx.send(magazine.name + ' · ' + month + '\n\n请选择一期。', [
    ...rows.map(row => [issueButton(row)]), [backToMonths, home],
  ])
}

function available(ctx, issue) {
  const {formats, cover_url} = ctx.rights(issue)
  const assets=personalAssets(ctx,issue)
  const merged=Array.from(new Set([...formats,...Object.keys(assets)]))
  return {formats:merged.filter(format=>issue.formats.includes(format)),cover_url,assets}
}

async function card(ctx, issue, notice = '') {
  const magazine = magazineOf(ctx, issue.magazine_id)
  if (!magazine) return stale(ctx)
  const month = issue.publication_date.slice(0, 7)
  const {rows, backToMonths} = selection(ctx, magazine, month)
  const previous = rows.length > 1 ? button('返回本月', monthKey(magazine.id, month)) : backToMonths
  const {formats:direct,cover_url,assets} = available(ctx, issue)
  const links=await readerAssets(ctx.env,issue,ctx.sourceSha,ctx.updateId)
  const formats=Array.from(new Set([...direct,...Object.keys(links)]))
  const downloads=formats.map(format=>{
    const asset=assets[format]??links[format]
    const text='下载 '+format.toUpperCase()+(asset?' · '+(asset.size/1048576).toFixed(1)+' MB':'')
    return direct.includes(format)?button(text,'file:'+issue.issue_id+':'+format):{text,url:asset.link}
  })
  const access = downloads.length ? group(downloads, 2) : [[{text: '前往期刊官网', url: magazine.official_url}]]
  const note = downloads.length ? '可用格式　' + formats.join(' · ').toUpperCase()
    : '暂无可直接发送的授权文件，可前往期刊官网查看。'
  const text = [notice, magazine.name, issue.publication_date, magazine.slogan, note]
    .filter(Boolean).join('\n\n')
  const epub=assets.epub??links.epub
  const options=cover_url?{photo:cover_url}:epub?await issueCover(ctx,epub):{}
  const result=await ctx.send(text, [
    ...access, [button('报告本期问题', 'feedback:' + issue.issue_id)], [previous, home],
  ],options)
  if (options.ref) await rememberCover(ctx,options,result)
  const cardTag=Object.values(links)[0]?.cardTag
  await ctx.track('issue_view', cardTag?{...details(issue),cardTag}:details(issue))
}

async function search(ctx, text) {
  const query = parseQuery(text, ctx.magazines)
  if (!query) return help(ctx)
  const {magazine, date} = query
  const rows = editions(ctx.issues, magazine.id)
  const fields = {magazine_id: magazine.id}
  await ctx.track('search', fields)
  if (!rows.length) {
    await noIssues(ctx)
    return ctx.track('search_empty', fields)
  }
  const exact = date ? rows.find(i => i.publication_date.startsWith(date)) : null
  if (date && !exact) {
    await card(ctx, nearest(rows, date), '非精确匹配 · 未找到 ' + date + '，以下为最接近的一期。')
    return ctx.track('search_empty', fields)
  }
  if (!date) await months(ctx, magazine)
  else if (date.length === 7) await pick(ctx, magazine, date)
  else await card(ctx, exact)
  await ctx.track('search_success', fields)
}

async function start(ctx, payload) {
  await ctx.track('bot_start')
  if (!payload) return browse(ctx)
  if (!payload.startsWith('ch_')) return stale(ctx)
  const target = payload.slice(3)
  const shortcut=/^dl_(epub|pdf|mobi|azw3)_([a-z_]+_\d{4}-\d{2}(?:-\d{2})?)$/.exec(target)
  if(shortcut){
    const [,format,id]=shortcut
    const item=issueOf(ctx,id)
    if(!item) return stale(ctx)
    const fields={...details(item),file_format:format,referral_source:'channel'}
    await ctx.track('channel_referral',fields)
    if(!item.formats.includes(format) || !ctx.rights(item).formats.includes(format))
      return ctx.send('此格式的下载链接已失效，请查看本期可用方式。',[[issueButton(item,'查看本期'),home]])
    await ctx.track('download_request',fields)
    return ctx.deliver(item,format)
  }
  const magazine = target.startsWith('m_') ? magazineOf(ctx, target.slice(2)) : null
  const issue = issueOf(ctx, target)
  if (!magazine && !issue && !['home', 'help'].includes(target)) return stale(ctx)
  const fields = issue ? details(issue) : magazine ? {magazine_id: magazine.id} : {}
  await ctx.track('channel_referral', {...fields, referral_source: 'channel'})
  if (issue) return card(ctx, issue)
  if (magazine) return months(ctx, magazine)
  return target === 'help' ? help(ctx) : browse(ctx)
}

async function file(ctx, issue, format) {
  if (!available(ctx, issue).formats.includes(format)) {
    const magazine = magazineOf(ctx, issue.magazine_id)
    if (!magazine) return stale(ctx)
    return ctx.send('这个下载选项已失效，请查看当前获取方式。', [
      [{text: '前往期刊官网', url: magazine.official_url}],
      [issueButton(issue, '返回本期'), home],
    ])
  }
  await ctx.track('download_request', {...details(issue), file_format: format})
  return ctx.deliver(issue, format)
}

async function action(ctx, data) {
  const [kind, id, value, extra] = data.split(':')
  if (extra !== undefined || !id) return stale(ctx)
  if (kind === 'preview') {
    const issue=issueOf(ctx,id)
    return issue && value===undefined?card(ctx,issue):stale(ctx)
  }
  if (kind === 'issue' || kind === 'file') {
    const issue = issueOf(ctx, id)
    if (!issue || (kind === 'issue' && value !== undefined)) return stale(ctx)
    if (kind === 'file') return file(ctx, issue, value)
    await ctx.track('issue_select', details(issue))
    return card(ctx, issue)
  }
  const magazine = magazineOf(ctx, id)
  if (!magazine) return stale(ctx)
  if (kind === 'page' && /^\d+$/.test(value)) return months(ctx, magazine, Number(value))
  if (kind === 'mag' && value === undefined) {
    await ctx.track('magazine_select', {magazine_id: id})
    return months(ctx, magazine)
  }
  if (kind === 'month' && selection(ctx, magazine, value).rows.length) {
    await ctx.track('month_select', {magazine_id: id})
    return pick(ctx, magazine, value)
  }
  return stale(ctx)
}

export async function library(ctx) {
  const {data, text} = ctx
  const menus = new Map([['home', browse], ['browse', browse], ['latest', latest],
    ['help', help], ['privacy', privacy]])
  const command = /^\/([a-z]+)(?:@\w+)?(?:\s+(.+))?$/i.exec(text.trim())
  const key = data || command?.[1].toLowerCase()
  if (menus.has(key)) await menus.get(key)(ctx)
  else if (/^(mag|page|month|issue|file|preview):/.test(data)) await action(ctx, data)
  else if (data) return false
  else if (key === 'start') await start(ctx, command[2])
  else if (text.trim() && !text.trim().startsWith('/')) await search(ctx, text)
  else return false
  return true
}
