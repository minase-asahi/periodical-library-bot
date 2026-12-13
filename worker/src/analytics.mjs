import magazines from '../../config/magazines.json' with { type: 'json' };

const DAY = 86400;
const OFFSET = 8 * 3600;
const seconds = () => Math.floor(Date.now() / 1000);
const midnight = n => Math.floor((n + OFFSET) / DAY) * DAY - OFFSET;
const labels = { today: '今日', week: '本周', month: '本月' };
const events = new Set([
  'bot_start', 'channel_referral', 'magazine_select', 'month_select', 'issue_select',
  'search', 'search_success', 'search_empty', 'issue_view', 'download_request',
  'delivery_success', 'delivery_failure', 'feedback_submit', 'feedback_reply', 'feedback_resolved',
]);

function dimensions(fields) {
  const mag = magazines.find(m => m.id === fields.magazine_id ||
    (!fields.magazine_id && typeof fields.issue_id === 'string' && fields.issue_id.startsWith(m.id + '_')));
  const date = mag && typeof fields.issue_id === 'string' && fields.issue_id.startsWith(mag.id + '_')
    ? fields.issue_id.slice(mag.id.length + 1) : '';
  const fmt = String(fields.file_format || '').toLowerCase();
  return [
    mag?.id ?? null,
    /^\d{4}-\d{2}(-\d{2})?$/.test(date) ? fields.issue_id : null,
    ['pdf', 'epub', 'mobi', 'azw3'].includes(fmt) ? fmt : null,
    fields.referral_source === 'channel' ? 'channel' : null,
  ];
}

async function pseudonym(secret, user) {
  if (typeof secret !== 'string' || !secret.trim()) throw new Error('Missing analytics key');
  const encode = value => new TextEncoder().encode(value);
  const key = await crypto.subtle.importKey('raw', encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signed = await crypto.subtle.sign('HMAC', key, encode(String(user)));
  return Array.from(new Uint8Array(signed), b => b.toString(16).padStart(2, '0')).join('');
}

export async function record(env, updateId, userId, eventName, fields = {}) {
  if (!env?.DB || !events.has(eventName) || !Number.isSafeInteger(updateId) || updateId < 0 ||
      !Number.isSafeInteger(userId) || userId <= 0) return false;
  const time = seconds();
  try {
    const identity = await pseudonym(env.ANALYTICS_HMAC_SECRET, userId);
    const key = eventName === 'issue_view' && /^[0-9a-f]{32}$/.test(fields.cardTag) ? fields.cardTag : updateId;
    const saved = await env.DB.prepare(`INSERT INTO events
      (event_id,event_name,anonymous_user_id,timestamp,magazine_id,issue_id,file_format,referral_source,update_id)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(event_id) DO NOTHING`)
      .bind(`${key}:${eventName}`, eventName, identity, time, ...dimensions(fields), updateId).run();
    if (!saved?.success) throw Error('Analytics not saved');
    return true;
  } catch {
    try {
      const gap = await env.DB.prepare('INSERT OR IGNORE INTO analytics_gaps(day) VALUES (?)')
        .bind(midnight(time)).run();
      if (!gap?.success) throw Error('Gap not saved');
    } catch {
      console.warn('Analytics unavailable; gap marker could not be saved');
    }
    return false;
  }
}

export async function cleanup(env) {
  const cutoff = seconds() - 90 * DAY;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO daily_totals(day,event_name,total)
      SELECT date(timestamp,'unixepoch','+8 hours'),event_name,count(*)
      FROM events WHERE timestamp < ? GROUP BY 1,2
      ON CONFLICT(day,event_name) DO UPDATE SET total = daily_totals.total + excluded.total`).bind(cutoff),
    env.DB.prepare('DELETE FROM events WHERE timestamp < ?').bind(cutoff),
    env.DB.prepare('DELETE FROM analytics_gaps WHERE day < ?').bind(midnight(cutoff)),
  ]);
}

function windowFor(period) {
  const now = seconds();
  const today = midnight(now);
  const date = new Date((today + OFFSET) * 1000);
  const days = { today: 0, week: (date.getUTCDay() + 6) % 7, month: date.getUTCDate() - 1 };
  return { now, today, start: today - days[period] * DAY };
}

const peopleSql = `
WITH activity AS (
  SELECT DISTINCT anonymous_user_id uid, timestamp ts,
    CAST((timestamp + 28800)/86400 AS INTEGER) * 86400 - 28800 d
  FROM events WHERE timestamp BETWEEN ? AND ?
    AND event_name NOT IN ('feedback_reply','feedback_resolved','card_link_open')
), users AS (
  SELECT uid,min(d) first_day, max(d) last_day,
         max(ts BETWEEN ? AND ?) prior_active FROM activity GROUP BY uid
), cohorts AS (
  SELECT u.*,max(d=first_day+86400) d1, max(d=first_day+604800) d7
  FROM users u JOIN activity a USING(uid) GROUP BY uid
)
SELECT count(*) users90,
  count(*) FILTER(WHERE last_day>=?) dau, count(*) FILTER(WHERE last_day>=?) wau,
  count(*) FILTER(WHERE last_day>=?) mau, count(*) FILTER(WHERE last_day>=?) active,
  count(*) FILTER(WHERE first_day>=?) fresh,
  count(*) FILTER(WHERE first_day>=? AND prior_active) prev,
  avg(d1) FILTER(WHERE first_day>=? AND first_day+86400<?) ret1,
  avg(d7) FILTER(WHERE first_day>=? AND first_day+604800<?) ret7
FROM cohorts`;

const funnelSql = `
WITH recent AS (SELECT * FROM events WHERE timestamp BETWEEN ? AND ?),
  by_issue AS (
    SELECT r.anonymous_user_id,r.issue_id,
      min(r.timestamp) FILTER(WHERE r.event_name='issue_view') viewed,
      max(r.timestamp) FILTER(WHERE r.event_name='download_request') requested,
      max(c.event_id IS NOT NULL) opened
    FROM recent r LEFT JOIN events c ON r.event_name='issue_view'
      AND c.event_id=substr(r.event_id,1,32)||':card_link_open'
      AND c.event_name='card_link_open' AND c.issue_id=r.issue_id AND c.timestamp BETWEEN ? AND ?
    WHERE r.issue_id IS NOT NULL AND r.event_name IN ('issue_view','download_request')
    GROUP BY r.anonymous_user_id,r.issue_id
  )
SELECT count(DISTINCT anonymous_user_id) referrals, count(*) starts,
  (SELECT avg(CASE WHEN opened OR requested>=viewed THEN 1 ELSE 0 END)
    FROM by_issue WHERE viewed IS NOT NULL) conversion
FROM recent WHERE event_name='channel_referral' AND referral_source='channel'`;

const feedbackSql = `
SELECT count(*) FILTER(WHERE created_at>=?) submitted, count(*) FILTER(WHERE status='open') pending,
  count(*) FILTER(WHERE created_at>=? AND status='resolved') solved,
  avg(replied_at-created_at) FILTER(WHERE created_at>=?) latency FROM feedback`;

async function summarize(db, { now, start, today }) {
  const prior = start - 7 * DAY;
  const bind = (sql, ...args) => db.prepare(sql).bind(...args);
  const [people, funnel, feedback, events, gaps, links] = await db.batch([
    bind(peopleSql, now - 90*DAY, now, prior, now - 7*DAY, today, today - 6*DAY,
      today - 29*DAY, start, start, prior, start, today, start, today),
    bind(funnelSql, start, now, start, now),
    bind(feedbackSql, start, start, start),
    bind(`SELECT event_name,magazine_id,issue_id,file_format,count(*) n FROM events
      WHERE timestamp BETWEEN ? AND ? GROUP BY 1,2,3,4`, start, now),
    bind('SELECT day FROM analytics_gaps WHERE day BETWEEN ? AND ? ORDER BY day DESC LIMIT 1',
      midnight(now - 90*DAY), now),
    bind(visitsSql, start, now),
  ]);
  return { p: people.results[0], f: funnel.results[0], fb: feedback.results[0],
    rows: events.results, gap: gaps.results.length > 0, periodGap: gaps.results[0]?.day >= start,
    visits: links.results };
}

const percent = n => Number.isFinite(n) ? (100*n).toFixed(1) + '%' : '—';
const total = rows => rows.reduce((n, row) => n + row.n, 0);

function metrics(rows) {
  const count = key => total(rows.filter(row => row.event_name === key));
  const requests = count('download_request');
  const searches = count('search');
  const exact = count('search_success');
  const empty = count('search_empty');
  const success = count('delivery_success');
  const incompleteSearch = searches !== exact + empty;
  const incompleteDelivery = requests !== success + count('delivery_failure');
  return {
    views: count('issue_view'), missing: incompleteSearch || incompleteDelivery,
    search: `检索 ${searches} 次 · 精确命中率 ${incompleteSearch ? '—' : percent(exact / searches)} · 未命中 ${empty} 次`,
    downloads: `Telegram 下载请求 ${requests} 次 · 交付成功率 ${incompleteDelivery ? '—' : percent(success / requests)}`,
  };
}

function rankings(rows) {
  return magazines.map(m => {
    const data = rows.filter(r => r.magazine_id === m.id);
    const viewed = data.filter(r => r.event_name === 'issue_view' && r.issue_id);
    const date = row => row.issue_id.slice(m.id.length + 1);
    const best = length => {
      const groups = Object.entries(Object.groupBy(viewed, row => date(row).slice(0,length)));
      return groups.toSorted((a,b) => total(b[1])-total(a[1]))[0]?.[0] || '—';
    };
    return { name: m.name, ...metrics(data), month: best(7), issue: best(10) };
  }).toSorted((a,b) => b.views - a.views);
}

function content(rows, ranking) {
  const requests = rows.filter(r => r.event_name === 'download_request' && r.file_format);
  const formats = Object.entries(Object.groupBy(requests, r => r.file_format))
    .map(([fmt, list]) => `${fmt.toUpperCase()} ${total(list)}`);
  const lines = ranking.map((m,i) => [
    `${i+1}. ${m.name} · 浏览 ${m.views} 次`,
    `热门月份 ${m.month} · 热门期次 ${m.issue}`, m.search, m.downloads,
  ].join('\n'));
  return [...lines, '格式请求量  ' + (formats.join(' · ') || '暂无数据')].join('\n\n');
}

function overview({ rows, p, f, fb, visits, periodGap }, ranking, weekly) {
  const stats = metrics(rows);
  const unmatched = visits.some(row => row.event_name.startsWith('reader_link_') && row.n > 0) &&
    !rows.some(row => row.event_name === 'card_link_open');
  const conversion = periodGap || (unmatched && !f.conversion) ? '—' : percent(f.conversion);
  const comparison = p.prev
    ? `环比 ${p.fresh>=p.prev ? '+' : ''}${percent((p.fresh-p.prev)/p.prev)}` : '暂无环比数据';
  const latency = fb.latency == null ? '—' : (fb.latency/60).toFixed(1) + ' 分钟';
  return [
    `新增 ${p.fresh} 人${weekly ? ' · ' + comparison : ''} · 活跃 ${p.active} 人`,
    `DAU ${p.dau} · WAU ${p.wau} · MAU ${p.mau} · 90 天独立用户 ${p.users90}`,
    `留存 D1 ${percent(p.ret1)} · D7 ${percent(p.ret7)}`,
    `频道引流 ${f.referrals} 人 · 启动 ${f.starts} 次`,
    `期刊浏览 ${stats.views} 次 · 热门 ${ranking[0].views ? ranking[0].name : '—'}`,
    stats.search, stats.downloads,
    visitLines(visits, 'github_link_', '频道', periodGap)[0],
    visitLines(visits, 'reader_link_', 'Bot 私聊', periodGap)[0],
    `私聊卡片到下载入口转化率 ${conversion}（GitHub 或直发）`,
    '按读者和期次去重，旧链接只计访问。点击不代表下载完成。',
    `反馈 ${fb.submitted} 条 · 其中已解决 ${fb.solved} 条 · 当前待处理 ${fb.pending} 条`,
    `平均首次响应 ${latency}`,
  ].join('\n');
}

// Pair by Telegram update and pseudonym. An unrelated success cannot fill a missing receipt.
const downloadSql = `
WITH attempts AS (
  SELECT anonymous_user_id uid, update_id,
    max(event_name='download_request') requested,
    max(event_name='delivery_success') sent,
    max(event_name='delivery_failure') failed,
    max(CASE WHEN event_name='download_request' AND referral_source='channel' THEN 1 ELSE 0 END) channel
  FROM events WHERE timestamp BETWEEN ? AND ?
    AND event_name IN ('download_request','delivery_success','delivery_failure')
  GROUP BY anonymous_user_id,update_id
)
SELECT uid=? self, count(DISTINCT uid) FILTER(WHERE requested) readers,
  count(DISTINCT uid) FILTER(WHERE requested AND sent AND NOT failed) recipients,
  sum(requested) requests, sum(requested AND sent AND NOT failed) successes,
  sum(requested AND failed AND NOT sent) failures,
  sum(requested AND sent=failed) pending, sum(channel) channel,
  max(NOT requested OR sent=failed) incomplete
FROM attempts GROUP BY self`;

const popularSql = `
SELECT magazine_id,issue_id,file_format,count(*) requests FROM events
WHERE timestamp BETWEEN ? AND ? AND anonymous_user_id<>? AND event_name='download_request'
  AND issue_id IS NOT NULL AND file_format IS NOT NULL
GROUP BY magazine_id,issue_id,file_format
ORDER BY requests DESC, issue_id DESC, file_format LIMIT 3`;

function popularEntry(row) {
  const mag = magazines.find(m => m.id === row.magazine_id);
  if (!mag) return null;
  const date = row.issue_id.slice(mag.id.length + 1);
  return `${mag.name} ${date} · ${row.file_format.toUpperCase()} ${row.requests} 次`;
}

const visitsSql = `
SELECT event_name, sum(total) n FROM daily_totals
WHERE day BETWEEN date(?,'unixepoch','+8 hours') AND date(?,'unixepoch','+8 hours')
  AND (event_name GLOB 'github_link_*' OR event_name GLOB 'reader_link_*')
GROUP BY event_name ORDER BY n DESC, event_name`;

function visitLines(rows, prefix, label, gap=false) {
  const visits = rows.filter(row => row.event_name.startsWith(prefix));
  const formats = visits.map(row => `${row.event_name.slice(prefix.length).toUpperCase()} ${row.n} 次`);
  const count = gap && !visits.length ? '—' : total(visits) + ' 次';
  return [`${label} · GitHub 链接访问 ${count}`, formats.join(' · ')].filter(Boolean);
}

async function downloads(env, { start, now }, header) {
  if (!/^[1-9]\d{0,15}$/.test(String(env.ADMIN_USER_ID))) {
    return header + '\n无法区分管理员自测，数据不完整。';
  }
  const admin = await pseudonym(env.ANALYTICS_HMAC_SECRET, env.ADMIN_USER_ID);
  const [stats, top, gaps, links] = await env.DB.batch([
    env.DB.prepare(downloadSql).bind(start, now, admin),
    env.DB.prepare(popularSql).bind(start, now, admin),
    env.DB.prepare('SELECT day FROM analytics_gaps WHERE day BETWEEN ? AND ? LIMIT 1').bind(start, now),
    env.DB.prepare(visitsSql).bind(start, now),
  ]);
  const reader = stats.results.find(row => !row.self);
  const self = stats.results.find(row => row.self);
  const incomplete = gaps.results.length || stats.results.some(row => row.incomplete);
  const audience = reader?.requests ? [
    `下载请求 ${reader.readers} 人 · ${reader.requests} 次`,
    `Telegram 发送成功 ${reader.recipients} 人 · ${reader.successes} 次`,
    `失败 ${reader.failures} 次 · 未确认 ${reader.pending} 次`,
    `频道快捷下载请求 ${reader.channel} 次（仅已标记来源）`,
  ] : [incomplete || total(links.results) ? '未记录到 Telegram 文件直发请求' : '暂无下载请求记录'];
  const popular = top.results.map(popularEntry).filter(Boolean);
  return [
    header,
    ...(incomplete ? ['⚠ 数据不完整，仅展示已记录的访问、请求和回执。'] : []),
    '', ...visitLines(links.results, 'github_link_', '频道', gaps.results.length),
    '', ...visitLines(links.results, 'reader_link_', 'Bot 私聊', gaps.results.length),
    '访问次数可能包含自测、重复访问和预加载，不代表下载完成。',
    '', 'Bot 文件请求 · 读者（已排除管理员）', ...audience,
    ...(popular.length ? ['', '热门期次与格式 · 按请求量', ...popular] : []),
    '', self?.requests
      ? `管理员自测 · 请求 ${self.requests} 次 · 成功 ${self.successes} 次 · 失败 ${self.failures} 次 · 未确认 ${self.pending} 次`
      : '管理员自测 · 暂无请求记录',
    'Telegram 仅确认文件发送，无法判断用户是否保存到本地。',
  ].join('\n');
}

export async function report(env, period='week', mode='overview') {
  if (!Object.hasOwn(labels, period) || !['overview','magazines','weekly','downloads'].includes(mode)) {
    return '无效的统计区间或报表类型。';
  }
  const weekly = mode === 'weekly';
  const interval = weekly ? 'week' : period;
  const title = { overview: '运营概览', magazines: '期刊分析', weekly: '运营周报', downloads:'下载统计' }[mode];
  const header = `${title} · ${labels[interval]}（北京时间）`;
  try {
    if (mode === 'downloads') return await downloads(env, windowFor(interval), header);
    const data = await summarize(env.DB, windowFor(interval));
    const { rows, fb, gap } = data;
    const ranking = rankings(rows);
    const partial = gap || metrics(rows).missing || !env.ANALYTICS_HMAC_SECRET;
    const warning = partial ? '\n⚠ 数据不完整，以下仅列已记录结果。' : '';
    const empty = !rows.length && (mode === 'magazines' || !(fb.submitted || fb.pending || data.visits.length));
    const body = mode === 'magazines' ? content(rows, ranking) : overview(data, ranking, weekly);
    const missing = data.periodGap ? '本期统计记录缺失，无法确认实际数量。' : '暂无数据';
    return [header + warning, empty ? missing : body].join('\n\n');
  } catch {
    return header + '\n统计暂不可用，数据不完整。';
  }
}
