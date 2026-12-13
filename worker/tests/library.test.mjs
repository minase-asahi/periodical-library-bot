import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { library } from '../src/library.mjs'
import { parseQuery } from '../src/search.mjs'
import liveMagazines from '../../config/magazines.json' with { type: 'json' }
import index from '../../data/index.json' with { type: 'json' }

const magazines = [
  ['economist', 'The Economist', '经济学人', ['Economist', 'TE']],
  ['new_yorker', 'The New Yorker', '纽约客', ['New Yorker']],
  ['atlantic', 'The Atlantic', '大西洋月刊', ['大西洋']],
  ['wired', 'WIRED', '连线', []],
].map(([id, name, zh, aliases]) => ({
  id, name, zh, aliases, slogan: 'Read on.', official_url: 'https://example.org/' + id,
}))

const issue = (magazine_id, publication_date) => ({
  issue_id: magazine_id + '_' + publication_date, magazine_id, publication_date,
  date_precision: publication_date.length === 7 ? 'month' : 'day',
  formats: ['epub', 'pdf'], rights_status: 'unknown',
  source_url: 'https://unapproved.invalid', cover_url: 'https://unapproved.invalid',
})
const dates = Array.from({ length: 12 }, (_, i) => '2026-' + String(i + 1).padStart(2, '0') + '-05')
const issues = Object.freeze([
  issue('economist', '2025-03-01'), ...dates.map(d => issue('economist', d)),
  issue('economist', '2026-12-12'), issue('economist', '2025-03-04'),
  issue('wired', '2026-10'), issue('new_yorker', '2026-12-11'),
])
const granted = () => ({formats: ['epub'], cover_url: 'https://example.org/cover'})
const restricted = () => ({formats: [], cover_url: null})
const fail = async () => { throw new Error('delivery error') }
const input = text => ({text})
const tap = data => ({data})
test('approved channel shortcuts deliver directly and record their source',async()=>{
  const action=input('/start ch_dl_epub_new_yorker_2026-12-11')
  const result=await run(action,{rights:granted})
  assert.equal(result.deliver.mock.callCount(),1)
  assert.equal(result.deliver.mock.calls[0].arguments[1],'epub')
  assert.deepEqual(result.events,['bot_start','channel_referral','download_request'])
  assert.equal(result.track.mock.calls.at(-1).arguments[1].referral_source,'channel')
  for(const expired of [action,input('/start ch_dl_exe_wired_2026-10'),input('/start ch_dl_epub_fake_2026-10')]){
    const rejected=await run(expired)
    assert.equal(rejected.deliver.mock.callCount(),0)
    assert.ok(!rejected.events.includes('download_request'))
  }
})

async function run(action, custom = {}) {
  const send = mock.fn(async () => true)
  const track = mock.fn(async () => true)
  const deliver = mock.fn(async () => true)
  const handled = await library({
    text: '', data: '', issues, magazines, send, track, deliver, rights: restricted, ...action, ...custom,
  })
  const [text, rows = [], options = {}] = send.mock.calls.at(-1)?.arguments ?? []
  const events = track.mock.calls.map(call => call.arguments[0])
  const buttons = rows.flat()
  buttons.forEach(b => assert.ok(b.url || Buffer.byteLength(b.callback_data) <= 64))
  return {
    handled, text, rows, options, events, buttons, deliver, track,
    click: label => tap(buttons.find(b => b.text === label).callback_data),
  }
}

test('home and command menus are navigable', async () => {
  const home = await run(input('/start'))
  assert.ok(home.handled)
  assert.deepEqual(home.events, ['bot_start'])
  assert.deepEqual(home.rows.map(row => row.length), [2, 2, 2, 2])
  assert.deepEqual(home.buttons.slice(0, 4).map(b => b.text), magazines.map(m => m.name))
  assert.equal(home.click('意见反馈').data, 'feedback')
  assert.equal((await run(input('/browse'))).text, home.text)
  const help = await run(home.click('使用帮助'))
  assert.match(help.text, /2026-12/)
  assert.equal((await run(help.click('返回首页'))).text, home.text)
  assert.match((await run(input('/privacy'))).text, /90/)
  assert.equal((await run(input('/help'))).click('意见反馈').data,'feedback')
})

test('only indexed months appear in pages of twelve, with preserved pagination on return', async () => {
  const first = await run((await run(input('/start'))).click('The Economist'))
  assert.equal(first.buttons.filter(b => b.text.startsWith('20')).length, 12)
  assert.equal(first.buttons[0].text, '2026-12')
  assert.deepEqual(first.events, ['magazine_select'])
  const older = await run(first.click('下一页'))
  assert.equal(older.buttons[0].text, '2025-03')
  assert.deepEqual(older.events, [])
  assert.deepEqual((await run(older.click('上一页'))).rows, first.rows)
  const pick = await run(older.click('2025-03'))
  assert.deepEqual(pick.events, ['month_select'])
  assert.deepEqual((await run(pick.click('返回月份'))).rows, older.rows)
  const card = await run(pick.click('2025-03-04'))
  assert.deepEqual(card.events, ['issue_select', 'issue_view'])
  assert.deepEqual((await run(card.click('返回本月'))).rows, pick.rows)
  assert.equal(card.click('报告本期问题').data, 'feedback:economist_2025-03-04')
})

test('a single issue skips selection, without fabricating a day or exposing unapproved files', async () => {
  const page = await run(input('连线'))
  const card = await run(page.click('2026-10'))
  assert.deepEqual(card.events, ['month_select', 'issue_view'])
  assert.match(card.text, /WIRED/)
  assert.match(card.text, /2026[.-]10(?![.-]\d)/)
  assert.match(card.text, /Read on\./)
  assert.match(card.text, /授权/)
  assert.equal(card.options.photo, undefined)
  assert.equal(card.buttons.some(b => /下载/.test(b.text)), false)
  assert.ok(card.buttons.some(b => b.url === magazines[3].official_url))
  assert.deepEqual((await run(card.click('返回月份'))).rows, page.rows)
})

test('case-insensitive aliases, calendar validation, and full-width Chinese dates', () => {
  for (const alias of ['经济学人', 'THE   economist', 'te', 'Economist']) {
    assert.equal(parseQuery(alias, magazines).magazine.id, 'economist')
  }
  assert.equal(parseQuery('经济学人２０２６年２月', magazines).date, '2026-02')
  assert.equal(parseQuery('The New Yorker 2024年2月29日', magazines).date, '2024-02-29')
  for (const query of ['Economist 2026-13', 'WIRED 2026-02-29', 'TE 2026-00-00',
    '连线 2026-12-12abc', 'TEst', 'TE 2026-2-32', '2026-01', 'x'.repeat(300)]) {
    assert.equal(parseQuery(query, magazines), null)
  }
})

test('exact search result and nearest recommendation are counted separately', async () => {
  const pick = await run(input('经济学人 2026年12月'))
  assert.deepEqual(pick.events, ['search', 'search_success'])
  assert.equal(pick.buttons[0].text, '2026-12-12')
  const exact = await run(input('Economist 2026-12-05'))
  assert.deepEqual(exact.events, ['search', 'issue_view', 'search_success'])
  const closest = await run(input('TE 2026-12-11'))
  assert.deepEqual(closest.events, ['search', 'issue_view', 'search_empty'])
  assert.match(closest.text, /非精确匹配/)
  assert.match(closest.text, /2026[.-]12[.-]12/)
  assert.match((await run(input('WIRED 2026-10-10'))).text, /非精确匹配/)
  assert.match((await run(input('WIRED 2026-02'))).text, /非精确匹配/)
  assert.match((await run(input('大西洋'))).text, /暂无/)
  assert.match((await run(input('大西洋 2026-02-01'))).text, /暂无/)
  const empty = await run(input('unsupported'))
  assert.match(empty.text, /示例/)
  assert.deepEqual(empty.events, [])
})

test('only valid channel payloads count toward referrals', async () => {
  for (const payload of ['ch_home', 'ch_help', 'ch_m_wired', 'ch_new_yorker_2026-12-11']) {
    const page = await run(input('/start ' + payload))
    assert.deepEqual(page.events.slice(0, 2), ['bot_start', 'channel_referral'])
    assert.ok(page.track.mock.calls[1].arguments[1].referral_source)
    if (payload.includes('new_yorker')) assert.match(page.text, /The New Yorker/i)
  }
  for (const payload of ['ch_m_missing', 'ch_not_real', 'unknown']) {
    assert.deepEqual((await run(input('/start ' + payload))).events, ['bot_start'])
  }
})

test('authorized file requests check rights again even after the card was sent', async () => {
  const card = await run(input('WIRED 2026-10'), { rights: granted })
  assert.equal(card.options.photo, granted().cover_url)
  const action = card.click('下载 EPUB')
  const allowed = await run(action, {rights: granted})
  assert.deepEqual(allowed.events, ['download_request'])
  assert.deepEqual(allowed.deliver.mock.calls[0].arguments, [issue('wired', '2026-10'), 'epub'])
  const revoked = await run(action)
  assert.equal(revoked.deliver.mock.callCount(), 0)
  assert.deepEqual(revoked.events, [])
  assert.ok(revoked.buttons.some(b => b.url === magazines[3].official_url))
})

test('latest, empty library and stale or forged callbacks', async () => {
  const latest = await run(input('/latest'))
  assert.equal(latest.buttons.length, 4)
  assert.match((await run(tap(latest.buttons[0].callback_data))).text, /2026[.-]12[.-]12/)
  assert.match((await run(tap('latest'), { issues: [] })).text, /暂无/)
  for (const data of ['page:economist:700', 'mag:evil', 'month:wired:2026-12', 'issue:unknown',
    'file:wired_2026-10:epub:extra', 'file:abc:mobi', 'page:wired:NaN']) {
    const page = await run(tap(data), {rights: granted})
    assert.ok(page.handled)
    assert.ok(page.click('返回首页'))
    assert.equal(page.deliver.mock.callCount(), 0)
  }
})

test('other routers remain available and issue_view requires successful send', async () => {
  for (const action of [tap('feedback'), tap('admin:home'), input('/admin'), input('/cancel'),
    input('/feedback'), input('')]) assert.equal((await run(action)).handled, false)
  const track = mock.fn()
  await assert.rejects(run(tap('issue:wired_2026-10'), {send: fail, track}), /delivery error/)
  assert.equal(track.mock.calls.some(c => c.arguments[0] === 'issue_view'), false)
})

test('every indexed issue is reachable from the real four-magazine catalog and via deep link', async () => {
  const step = action => run(action, {issues: index.issues, magazines: liveMagazines})
  const home = await step(input('/start'))
  const cardId = card => card.click('报告本期问题').data.slice('feedback:'.length)
  async function traverse(page) {
    const dates = page.buttons.filter(b => b.callback_data?.startsWith('month:'))
    assert.ok(dates.length && dates.length <= 12)
    const batches = await Promise.all(dates.map(async b => {
      const destination = await step(tap(b.callback_data))
      if (destination.events.includes('issue_view')) return [cardId(destination)]
      const rows = destination.buttons.filter(b => b.callback_data?.startsWith('issue:'))
      return Promise.all(rows.map(async row => cardId(await step(tap(row.callback_data)))))
    }))
    const next = page.buttons.find(b => b.text === '下一页')
    return [...batches.flat(), ...(next ? await traverse(await step(tap(next.callback_data))) : [])]
  }
  const visited = await Promise.all(liveMagazines.map(async m => traverse(await step(home.click(m.name)))))
  assert.deepEqual(visited.flat().sort(), index.issues.map(i => i.issue_id).sort())
  for (const {issue_id} of index.issues) {
    assert.equal(cardId(await step(input('/start ch_' + issue_id))), issue_id)
  }
})
