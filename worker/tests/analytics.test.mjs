import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, record, report } from '../src/analytics.mjs';
import { database } from './db.mjs';

const day = 86400000;
const now = Date.parse('2026-12-13T11:37:00Z'); // Sunday 19:37 CST.
const issue = { magazine_id: 'economist', issue_id: 'economist_2026-12-12' };
const env = () => ({ DB: database(), ANALYTICS_HMAC_SECRET: crypto.randomUUID() });
const clock = t => t.mock.timers.enable({ apis: ['Date'], now });

test('a retry preserves a single pseudonymous event; other events for that update survive', async () => {
  const e = env();
  const props = { ...issue, username: 'removed', query: 'removed', referral_source: 'removed' };
  for (const name of ['search', 'search', 'search_success']) {
    assert.equal(await record(e, 7, 987654321, name, props), true);
  }
  const { results } = await e.DB.prepare('SELECT * FROM events').all();
  assert.equal(results.length, 2);
  assert.match(results[0].anonymous_user_id, /^[0-9a-f]{64}$/);
  assert.equal(results[0].anonymous_user_id, results[1].anonymous_user_id);
  assert.doesNotMatch(JSON.stringify(results), /987654321|removed/);
  assert.equal(results[0].event_version, 1);
  const other = env();
  await record(other, 7, 987654321, 'search');
  const row = await other.DB.prepare('SELECT anonymous_user_id FROM events').first();
  assert.notEqual(row.anonymous_user_id, results[0].anonymous_user_id);
});

test('invalid input, absent binding, dropped events and empty reports', async () => {
  const e = env();
  assert.match(await report(e), /暂无数据/);
  assert.match(await report(e,'week','magazines'), /暂无数据/);
  assert.equal(await record(e, 8, 1, 'invalid'), false);
  assert.equal(await record(e, 9, -1, 'bot_start'), false);
  assert.equal(await record({}, 9, 1, 'bot_start'), false);
  assert.equal(await record({ DB: e.DB }, 9, 1, 'bot_start'), false);
  assert.match(await report(e), /数据不完整/);
  assert.match(await report({}), /数据不完整/);
  assert.match(await report(e, 'bad'), /无效/);
});

test('weekly figures, attribution and conversion respect unique user/issue pairs', async t => {
  clock(t);
  const e = env();
  await record(e, 1, 1, 'bot_start');
  await record(e, 1, 1, 'channel_referral', { referral_source: 'channel' });
  await record(e, 2, 1, 'channel_referral', { referral_source: 'channel' });
  await record(e, 3, 1, 'search', issue);
  await record(e, 3, 1, 'search_success', issue);
  await record(e, 4, 1, 'search', issue);
  await record(e, 4, 1, 'search_empty', issue);
  await record(e, 5, 1, 'issue_view', issue);
  await record(e, 6, 2, 'issue_view', issue);
  for (const id of [7,8]) {
    await record(e, id, 1, 'download_request', { ...issue, file_format: 'epub' });
    await record(e, id, 1, id === 7 ? 'delivery_success' : 'delivery_failure', issue);
  }
  const weekly = await report(e, 'week', 'weekly');
  assert.match(weekly, /运营周报/);
  assert.match(weekly, /暂无环比数据/);
  assert.match(weekly, /新增 2 人/);
  assert.match(weekly, /引流 1 人.+2 次/);
  assert.match(weekly, /下载请求 2 次.+交付成功率 50.0%/);
  assert.match(weekly, /转化率 50.0%/);
  assert.match(weekly, /精确命中率 50.0%/);
  const mags = await report(e, 'month','magazines');
  assert.match(mags, /The Economist.+2 次/);
  assert.match(mags, /EPUB 2/);
  assert.match(mags, /2026-12-12/);
  assert.match(mags, /2026-12/);
  assert.match(mags, /WIRED/);
});

test('first observation, complete retention cohorts and comparable windows use Beijing dates', async t => {
  clock(t);
  const e = env();
  t.mock.timers.setTime(now - 8*day);
  await record(e, 1, 1, 'bot_start');
  t.mock.timers.setTime(now - 7*day);
  await record(e, 2, 1, 'search',issue);
  t.mock.timers.setTime(now - day);
  await record(e, 3, 1, 'issue_view', issue);
  await record(e, 4, 2, 'bot_start');
  t.mock.timers.setTime(Date.parse('2026-12-12T16:01Z'));
  await record(e, 5, 3, 'bot_start');
  t.mock.timers.setTime(now);
  const monthly = await report(e, 'month');
  assert.match(monthly, /D1 100.0%/);
  assert.match(monthly, /D7 100.0%/);
  assert.match(monthly, /DAU 1.+WAU 3.+MAU 3/);
  const weekly = await report(e, 'week', 'weekly');
  assert.match(weekly, /环比 \+100.0%/);
  assert.match(weekly, /D1 —/);
  assert.match(await report(e, 'today'), /新增 1 人/);
});

test('rolling expiry archives additive counts once without retaining pseudonyms', async t => {
  clock(t);
  const e = env();
  t.mock.timers.setTime(now - 91*day);
  await record(e, 1, 1, 'search', issue);
  t.mock.timers.setTime(now - 90*day);
  await record(e, 2, 2, 'search', issue);
  t.mock.timers.setTime(now);
  await cleanup(e);
  await cleanup(e);
  assert.equal((await e.DB.prepare('SELECT COUNT(*) n FROM events').first()).n, 1);
  const archived = await e.DB.prepare('SELECT * FROM daily_totals').first();
  assert.equal(archived.total, 1);
  assert.doesNotMatch(JSON.stringify(archived), /user|update|issue_id/);
  t.mock.timers.tick(day);
  await cleanup(e);
  assert.equal((await e.DB.prepare('SELECT SUM(total) n FROM daily_totals').first()).n, 2);
});

test('feedback metrics use first responses and omit admin-only events from the active audience', async t => {
  clock(t);
  const e = env();
  const time = now/1000;
  const insert = e.DB.prepare(`INSERT INTO feedback(route,category,body,status,created_at,replied_at)
    VALUES ('unrelated','missing','user submitted',?,?,?)`);
  await insert.bind('resolved', time-90, time-30).run();
  await insert.bind('open', time-60, null).run();
  await record(e, 30, 2, 'feedback_submit');
  await record(e, 31, 2, 'feedback_submit');
  await record(e, 32, 3, 'feedback_reply');
  const text = await report(e, 'today');
  assert.match(text, /活跃 1 人/);
  assert.match(text, /反馈 2 条 · 其中已解决 1 条 · 当前待处理 1 条/);
  assert.match(text, /首次响应 1.0 分钟/);
  assert.doesNotMatch(text, /unrelated|user submitted/);
});

test('outages redact errors, and unmatched deliveries do not count as confirmed', async t => {
  const e = env();
  const warn = t.mock.method(console, 'warn', () => {});
  const offline = { ...e, DB: { prepare() { throw new Error('internal details'); } } };
  assert.equal(await record(offline, 20, 17, 'bot_start'), false);
  assert.doesNotMatch(JSON.stringify(warn.mock.calls.map(c => c.arguments)), /internal details/);
  assert.match(await report(offline), /暂不可用/);
  await record(e, 20, 17, 'download_request', {issue_id: issue.issue_id, file_format:'PDF'});
  const text = await report(e);
  assert.match(text, /数据不完整/);
  assert.match(text, /交付成功率 —/);
});

test('downloads separate admin self-tests, count people and requests, and rank only readers', async t => {
  clock(t);
  const e = { ...env(), ADMIN_USER_ID: '9887766' };
  const shortcut = { ...issue, file_format: 'epub', referral_source: 'channel' };
  for (const [id, user, outcome, fields] of [
    [101, 1, 'delivery_success', shortcut],
    [102, 1, 'delivery_success', { ...issue, file_format: 'epub' }],
    [103, 2, 'delivery_failure', { ...issue, file_format: 'pdf' }],
    [104, 9887766, 'delivery_success', { issue_id: 'wired_2026-12', file_format:'mobi', referral_source:'channel' }],
  ]) {
    await record(e, id, user, 'download_request', fields);
    await record(e, id, user, 'download_request', fields);
    await record(e, id, user, outcome);
  }
  const text = await report(e, 'week', 'downloads');
  assert.match(text, /下载统计 · 本周/);
  assert.match(text, /下载请求 2 人 · 3 次/);
  assert.match(text, /Telegram 发送成功 1 人 · 2 次/);
  assert.match(text, /失败 1 次 · 未确认 0 次/);
  assert.match(text, /频道快捷下载请求 1 次/);
  assert.match(text, /管理员自测.+请求 1 次.+成功 1 次/);
  assert.match(text, /The Economist 2026-12-12 · EPUB 2 次/);
  assert.match(text, /无法判断.*本地/);
  assert.doesNotMatch(text, /数据不完整|WIRED|MOBI|9887766/);
});

test('historical requests match outcomes by update and visitor, only known referrals count', async t => {
  clock(t);
  const e = { ...env(), ADMIN_USER_ID: 8899 };
  t.mock.timers.setTime(now-day);
  await record(e, 32, 2, 'download_request', { issue_id:'wired_2026-10', file_format:'pdf' });
  await record(e, 32, 2, 'delivery_success');
  t.mock.timers.setTime(now);
  await record(e, 33, 1, 'download_request', issue);
  await record(e, 34, 1, 'delivery_success');
  await record(e, 33, 2, 'delivery_failure');
  const text = await report(e, 'today', 'downloads');
  assert.match(text, /数据不完整/);
  assert.match(text, /下载请求 1 人 · 1 次/);
  assert.match(text, /Telegram 发送成功 0 人 · 0 次/);
  assert.match(text, /失败 0 次 · 未确认 1 次/);
  const month = await report(e, 'month', 'downloads');
  assert.match(month, /Telegram 发送成功 1 人 · 1 次/);
  assert.match(month, /频道快捷下载请求 0 次/);
  assert.match(month, /WIRED 2026-10 · PDF 1 次/);
});

test('empty download panel, known gaps and missing configuration never imply a complete zero', async () => {
  const e = { ...env(), ADMIN_USER_ID: '99' };
  assert.match(await report(e, 'today', 'downloads'), /暂无下载请求/);
  await record({DB:e.DB}, 35, 1, 'download_request');
  assert.match(await report(e, 'today', 'downloads'), /数据不完整/);
  assert.match(await report({ ...e, ADMIN_USER_ID: '' }, 'today', 'downloads'), /数据不完整/);
  assert.match(await report({ ...e, ANALYTICS_HMAC_SECRET: '' }, 'today', 'downloads'), /数据不完整/);
});

test('private and channel GitHub visits stay separate by format and Beijing reporting window', async t => {
  clock(t);
  const e = { ...env(), ADMIN_USER_ID: '999' };
  await e.DB.exec(`INSERT INTO daily_totals(day,event_name,total) VALUES
    ('2026-12-06','reader_link_pdf',21),
    ('2026-12-12','reader_link_pdf',4),
    ('2026-12-13','reader_link_pdf',3),
    ('2026-12-13','reader_link_epub',2),
    ('2026-12-13','github_link_pdf',8),
    ('2026-12-13','github_link_mobi',1),
    ('2026-12-13','download_request',9),
    ('2026-12-14','reader_link_epub',9)`);
  const today = await report(e, 'today', 'downloads');
  assert.match(today, /频道 · GitHub 链接访问 9 次\nPDF 8 次 · MOBI 1 次/);
  assert.match(today, /Bot 私聊 · GitHub 链接访问 5 次\nPDF 3 次 · EPUB 2 次/);
  assert.match(today, /不代表下载完成/);
  assert.doesNotMatch(today, /暂无下载|Telegram 发送成功|下载请求 \d+ 人/);
  assert.match(await report(e, 'week', 'downloads'), /Bot 私聊 · GitHub 链接访问 9 次\nPDF 7 次 · EPUB 2 次/);
  assert.match(await report(e, 'month', 'downloads'), /Bot 私聊 · GitHub 链接访问 30 次/);
});

test('private visits never increase Telegram delivery counts', async t => {
  clock(t);
  const e = { ...env(), ADMIN_USER_ID: '99' };
  await e.DB.exec("INSERT INTO daily_totals VALUES ('2026-12-13','reader_link_azw3',7)");
  await record(e, 105, 2, 'download_request', { ...issue, file_format:'pdf' });
  await record(e, 105, 2, 'delivery_success', { ...issue, file_format:'pdf' });
  const panel = await report(e, 'today', 'downloads');
  assert.match(panel, /Bot 私聊 · GitHub 链接访问 7 次\nAZW3 7 次/);
  assert.match(panel, /频道 · GitHub 链接访问 0 次/);
  assert.match(panel, /下载请求 1 人 · 1 次/);
  assert.match(panel, /Telegram 发送成功 1 人 · 1 次/);
});

test('older link counts alone appear in overview without suggesting individual conversions', async t => {
  clock(t);
  const e = env();
  await e.DB.exec("INSERT INTO daily_totals VALUES ('2026-12-12','reader_link_pdf',7),('2026-12-13','github_link_pdf',2)");
  assert.match(await report(e,'today'),/频道 · GitHub 链接访问 2 次/);
  await record(e, 2, 1, 'issue_view', issue);
  const week = await report(e,'week','weekly');
  assert.match(week,/Bot 私聊 · GitHub 链接访问 7 次/);
  assert.match(week,/转化率 —/);
  assert.match(week,/旧链接/);
});

test('failed D1 results register a gap and no counter is presented as a known zero',async t=>{
  clock(t);
  const e = {...env(),ADMIN_USER_ID:'42'};
  const DB={prepare:sql=>sql.includes('INSERT INTO events')?
    {bind:()=>({run:async()=>({success:false})})}:e.DB.prepare(sql)};
  assert.equal(await record({...e,DB},5,1,'issue_view',issue),false);
  for(const mode of ['downloads','overview','weekly']){
    const text=await report(e,'today',mode);
    assert.match(text,/数据不完整/);
    assert.doesNotMatch(text,/暂无下载请求|暂无数据|链接访问 0 次/);
  }
});
