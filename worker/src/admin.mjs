import { clearDraft, manageFeedback } from './feedback.mjs';

import {channel} from './channel.mjs'
const button = (text, action) => ({ text, callback_data: 'admin:' + action });
const back = [[button('管理面板', 'home')]];
const menu = [
  [button('运营概览','overview:week'), button('用户反馈','feedback')],
  [button('期刊分析','magazines:week'), button('服务状态','status')],
  [button('更新索引','refresh'), button('运营周报','weekly')],
  [button('📥 下载统计','downloads:week'),button('📣 频道接入','channel')],
  [{text:'返回首页', callback_data:'home'}],
];

async function refresh(ctx) {
  const now = Math.floor(Date.now()/1000);
  const slot = await ctx.env.DB.prepare(
    "INSERT INTO admin_limits(action,next_at) VALUES('refresh',?) " +
    "ON CONFLICT(action) DO UPDATE SET next_at=excluded.next_at " +
    "WHERE admin_limits.next_at<=? RETURNING next_at"
  ).bind(now + 300, now).first();
  if (!slot) return ctx.send('每 5 分钟可以更新一次索引，请稍后再试。', back);
  return ctx.send(await ctx.refresh(), back);
}

async function panel(ctx) {
  const action = ctx.data.slice('admin:'.length);
  if (ctx.text === '/admin' || action === 'home') return ctx.send('外刊图书馆 · 管理面板', menu);
  if (action.startsWith('channel')) return channel(ctx,action);
  if (action === 'status') return ctx.send(await ctx.status(), back);
  if (action === 'weekly') return ctx.send(await ctx.report('week', 'weekly'), back);
  if (action === 'refresh') return refresh(ctx);
  if (/^(feedback|reply|resolve|view)(:|$)/.test(action)) return manageFeedback(ctx);
  const match = /^(overview|magazines|downloads):(today|week|month)$/.exec(action);
  if (!match) return ctx.send('按钮已失效，请返回管理面板。', back);
  const [,mode,period] = match;
  const periods = ['today','week','month'].map((key,i) =>
    button(['今日','本周','本月'][i], mode + ':' + key));
  return ctx.send(await ctx.report(period, mode), [periods, ...back]);
}

export async function admin(ctx) {
  if (ctx.text !== '/admin' && !ctx.data.startsWith('admin:')) return false;
  if (!Number.isSafeInteger(ctx.userId) || ctx.userId <= 0 ||
      String(ctx.userId) !== String(ctx.env.ADMIN_USER_ID)) {
    await ctx.send('没有管理员权限。', [[{text:'返回首页', callback_data:'home'}]]);
    return true;
  }
  try {
    if (ctx.env.DB) await clearDraft(ctx).catch(() => console.warn('Admin draft cleanup unavailable'));
    await panel(ctx);
  } catch {
    await ctx.send('管理服务暂时不可用，请稍后重试。', back);
  }
  return true;
}
