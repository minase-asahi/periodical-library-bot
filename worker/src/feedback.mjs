const categories = Object.freeze({
  access: '资源无法获取', missing: '期刊缺失', bug: '功能故障', idea: '产品建议', other: '其他问题',
});
const statuses = Object.freeze({open:'待处理', replied:'已回复', resolved:'已解决'});
const button = (text, callback_data) => ({text, callback_data});
const home = [[button('返回首页', 'home')]];
const back = [[button('反馈列表', 'admin:feedback'), button('管理面板', 'admin:home')]];
const cancel = [[button('取消', 'fb:cancel')]];
const now = () => Math.floor(Date.now() / 1000);
const cutoff = () => now() - 90 * 86400;
const ticket = id => 'FB-' + String(id).padStart(6, '0');
const route = ctx => String(ctx.userId);
const isAdmin = ctx => Number.isSafeInteger(ctx.userId) && ctx.userId > 0 &&
  route(ctx) === String(ctx.env.ADMIN_USER_ID);
const issueById = (ctx, id) => ctx.issues.find(issue => issue.issue_id === id);
const stale = ctx => ctx.send('这个操作已失效，请重新选择。', isAdmin(ctx) ? back : home);
const unavailable = ctx => ctx.send('反馈服务暂时不可用，请稍后再试。', home);
const query = (ctx, sql, ...args) => ctx.env.DB.prepare(sql).bind(...args);

export async function cleanupFeedback(env) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM feedback WHERE created_at <= ?').bind(cutoff()),
    env.DB.prepare('DELETE FROM feedback_drafts WHERE expires_at <= ?').bind(now()),
  ]);
}

export async function clearDraft(ctx) {
  await query(ctx, 'DELETE FROM feedback_drafts WHERE route=? AND generation<?',
    route(ctx),ctx.updateId).run();
}

async function prompt(ctx, category, issueId, replyTo, text) {
  // A pending draft has no message_id. It can never match a Telegram reply.
  const key = crypto.randomUUID();
  const reservation = await query(ctx, 'INSERT INTO feedback_drafts ' +
    '(route,prompt,generation,category,issue_id,reply_to,expires_at) VALUES (?,?,?,?,?,?,?) ' +
    'ON CONFLICT(route) DO UPDATE SET prompt=excluded.prompt, generation=excluded.generation, ' +
    'category=excluded.category, issue_id=excluded.issue_id, reply_to=excluded.reply_to, ' +
    'expires_at=excluded.expires_at, message_id=NULL ' +
    'WHERE generation<excluded.generation OR expires_at<=? RETURNING prompt',
    route(ctx), key, ctx.updateId, category, issueId, replyTo, now()+600, now()).first();
  if (!reservation) return stale(ctx);
  const result = await ctx.send(text + '\n回复这条消息即可提交。发送 /cancel 取消。', [],
    {fresh:true, forceReply:true});
  if (!Number.isSafeInteger(result?.message_id) || result.message_id < 1) return unavailable(ctx);
  // A cancellation or newer selection while Telegram was processing wins.
  await query(ctx, 'UPDATE feedback_drafts SET message_id=? WHERE route=? AND prompt=?',
    result.message_id,route(ctx),key).run();
}

async function choose(ctx, issueId) {
  await clearDraft(ctx);
  if (issueId !== undefined && !issueById(ctx, issueId)) return stale(ctx);
  const suffix = issueId ? ':' + issueId : '';
  const options = Object.entries(categories).map(([key, label]) =>
    [button(label, 'fb:category:' + key + suffix)]);
  return ctx.send('意见反馈\n\n请选择问题类型。', [...options, ...cancel]);
}

async function begin(ctx) {
  const match = /^fb:category:([a-z]+)(?::([a-z0-9_-]{1,36}))?$/.exec(ctx.data);
  if (!match || !Object.hasOwn(categories, match[1])) return stale(ctx);
  const [,category,issueId] = match;
  if (issueId && !issueById(ctx, issueId)) return stale(ctx);
  return prompt(ctx, category, issueId ?? null, null, categories[category] +
    '\n\n请在 10 分钟内输入问题（最多 2000 字）。请勿提供个人信息、密码或密钥。\n' +
    '管理员会通过机器人回复你。反馈和回复所需的账号标识将保留 90 天。');
}

function details(ctx, row) {
  const issue = issueById(ctx, row.issue_id);
  const magazine = ctx.magazines.find(m => m.id === issue?.magazine_id);
  const source = issue ? (magazine?.name ?? issue.title) + ' · ' + issue.publication_date : row.issue_id;
  const body = [
    ticket(row.id) + ' · ' + statuses[row.status], categories[row.category], source,
    '\n用户反馈\n' + row.body,
  ].filter(Boolean).join('\n');
  const actions = row.status === 'resolved' ? [] : [[
    button('回复用户', 'admin:reply:' + row.id), button('标记已处理', 'admin:resolve:' + row.id),
  ]];
  return [body, [...actions, ...back]];
}

async function submit(ctx, draft, text) {
  const args = [route(ctx), draft.prompt, now()];
  const [added] = await ctx.env.DB.batch([
    query(ctx, 'INSERT INTO feedback (route,category,issue_id,body,created_at) ' +
      'SELECT route,category,issue_id,?,? FROM feedback_drafts ' +
      'WHERE route=? AND prompt=? AND expires_at>? AND category IS NOT NULL RETURNING *',
      text, now(), ...args),
    query(ctx, 'DELETE FROM feedback_drafts WHERE route=? AND prompt=?', route(ctx), draft.prompt),
  ]);
  const row = added.results[0];
  if (!row) return stale(ctx);
  const issue = issueById(ctx, row.issue_id);
  await ctx.track('feedback_submit', issue ? {issue_id: issue.issue_id, magazine_id: issue.magazine_id} : {});
  const notified = await ctx.notify(ctx.env.ADMIN_USER_ID, ...details(ctx, row))
    .then(() => true, () => false);
  const message = notified ? '已通知管理员。' : '即时通知失败，管理员可在反馈列表中查看。';
  return ctx.send(ticket(row.id) + ' · 反馈已保存\n' + message, home);
}

async function loadTicket(ctx, id) {
  return query(ctx, 'SELECT * FROM feedback WHERE id=? AND created_at>?', id, cutoff()).first();
}

async function recordReply(ctx, id) {
  const uncertain = '回复已发送，但未能确认工单状态已保存。请勿重复发送。';
  try {
    const saved = await query(ctx, "UPDATE feedback SET replied_at=COALESCE(replied_at,?), " +
      "status=CASE WHEN status='resolved' THEN status ELSE 'replied' END WHERE id=?", now(), id).run();
    if (saved?.meta?.changes !== 1) return uncertain;
  } catch {
    return uncertain;
  }
  const tracked = await ctx.track('feedback_reply').catch(() => false);
  return tracked === false ? '回复已发送，但统计可能不完整。请勿重复发送。' : '回复已发送。';
}

async function sendReply(ctx, row, text) {
  const uncertain = '未能确认回复是否已送达。读者可能已收到，请勿重复发送。';
  try {
    const receipt = await ctx.notify(row.route, ticket(row.id) + ' · 管理员回复\n\n' + text, [], false);
    if (!Number.isSafeInteger(receipt?.message_id) || receipt.message_id < 1 ||
        (receipt.chat && String(receipt.chat.id) !== row.route)) return uncertain;
  } catch (error) {
    const code = error?.code;
    if (!Number.isInteger(code) || code < 400 || code >= 500 || code === 408) return uncertain;
    return code === 429 ? '回复发送失败，Telegram 要求限速。请稍后再试。'
      : '回复发送失败，Telegram 已拒绝本次请求。请核实后再试。';
  }
  return recordReply(ctx, row.id);
}

async function reply(ctx, draft, text) {
  if (!isAdmin(ctx)) return stale(ctx);
  // Only one concurrent admin message may consume the reply prompt.
  const claimed = await query(ctx, 'DELETE FROM feedback_drafts ' +
    'WHERE route=? AND prompt=? AND expires_at>? RETURNING reply_to',
    route(ctx), draft.prompt, now()).first();
  if (!claimed) return stale(ctx);
  const row = await loadTicket(ctx, claimed.reply_to);
  if (!row || row.status === 'resolved') return stale(ctx);
  const notice = await sendReply(ctx, row, text);
  // A lost confirmation to the operator must never become a request to resend.
  await ctx.send(ticket(row.id) + ' · ' + notice, back)
    .catch(() => console.warn('Feedback reply status notification unavailable'));
}

async function inbox(ctx, offset) {
  const {results} = await query(ctx, "SELECT id,category,status FROM feedback WHERE created_at>? " +
    "ORDER BY (status='resolved'),id DESC LIMIT 9 OFFSET ?", cutoff(), offset).all();
  const items = results.slice(0,8).map(row => [
    button(ticket(row.id) + ' · ' + categories[row.category] + ' · ' + statuses[row.status], 'admin:view:' + row.id),
  ]);
  const pages = [
    ...(offset ? [button('上一页','admin:feedback:' + Math.max(0,offset-8))] : []),
    ...(results.length > 8 ? [button('下一页','admin:feedback:' + (offset+8))] : []),
  ];
  return ctx.send(items.length ? '用户反馈 · 未解决优先' : '暂无反馈',
    [...items, ...(pages.length ? [pages] : []), [button('管理面板','admin:home')]]);
}

export async function manageFeedback(ctx) {
  if (!isAdmin(ctx)) return ctx.send('没有管理员权限。', home);
  const page = /^admin:feedback(?::(\d{1,7}))?$/.exec(ctx.data);
  if (page) return inbox(ctx, Number(page[1] ?? 0));
  const action = /^admin:(reply|resolve|view):([1-9]\d{0,13})$/.exec(ctx.data);
  if (!action) return stale(ctx);
  const row = await loadTicket(ctx, Number(action[2]));
  if (!row) return stale(ctx);
  if (action[1] === 'view') return ctx.send(...details(ctx, row));
  if (row.status === 'resolved') return stale(ctx);
  if (action[1] === 'reply') {
    return prompt(ctx, null, null, row.id,
      '请在 10 分钟内输入给 ' + ticket(row.id) + ' 的回复（最多 2000 字）。');
  }
  const changed = await query(ctx, "UPDATE feedback SET status='resolved' " +
    "WHERE id=? AND status!='resolved' RETURNING id", row.id).first();
  if (changed) await ctx.track('feedback_resolved');
  return ctx.send(ticket(row.id) + ' · 已解决', back);
}

async function handleAction(ctx) {
  if (ctx.data === 'fb:cancel' || ctx.text === '/cancel') {
    await clearDraft(ctx);
    return ctx.send('已取消。', isAdmin(ctx) ? back : home);
  }
  if (ctx.data.startsWith('fb:')) return begin(ctx);
  return choose(ctx, ctx.data.startsWith('feedback:') ? ctx.data.slice(9) : undefined);
}

export async function feedback(ctx) {
  const direct = ['/feedback','/cancel'].includes(ctx.text) ||
    /^(feedback$|feedback:|fb:)/.test(ctx.data);
  const configured = ctx.env.DB && /^[1-9]\d{0,15}$/.test(String(ctx.env.ADMIN_USER_ID));
  if (!configured) {
    if (direct) await unavailable(ctx);
    return direct;
  }
  if (direct) {
    await handleAction(ctx).catch(() => unavailable(ctx));
    return true;
  }
  if (ctx.data || ctx.text.startsWith('/')) {
    // A quota failure must not take down catalog navigation.
    await clearDraft(ctx).catch(() => console.warn('Feedback draft cleanup unavailable'));
    return false;
  }
  // Even if clearing a draft failed, ordinary search text cannot reach a private route.
  if (!Number.isSafeInteger(ctx.replyToMessageId) || ctx.replyToMessageId < 1) return false;
  let draft;
  try {
    draft = await query(ctx, 'SELECT * FROM feedback_drafts WHERE route=? AND message_id=? ' +
      'AND generation<? AND expires_at>?',route(ctx),ctx.replyToMessageId,ctx.updateId,now()).first();
  } catch {
    await unavailable(ctx);
    return true;
  }
  if (!draft) {
    await stale(ctx);
    return true;
  }
  const text = ctx.text.trim();
  if (!text.length || text.length > 2000) {
    await ctx.send('请回复原来的提示消息，输入 1 到 2000 字。', cancel);
    return true;
  }
  const process = draft.reply_to ? reply : submit;
  await process(ctx, draft, text).catch(() => unavailable(ctx));
  return true;
}
