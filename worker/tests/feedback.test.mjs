import { test } from 'node:test';
import assert from 'node:assert/strict';
import { feedback, cleanupFeedback } from '../src/feedback.mjs';
import { admin } from '../src/admin.mjs';
import { messenger } from '../src/telegram.mjs';
import { database } from './db.mjs';

const issue = { issue_id: 'wired_2026-02', magazine_id: 'wired', publication_date: '2026-02', title: 'WIRED' };
const sender = 534567908;
const operator = 1001;
function harness() {
  const env = { DB: database(), ADMIN_USER_ID: String(operator) };
  const sent = [], notifications = [], events = [];
  let sequence = 0;
  const input = async (value, userId = sender, extra = {}) => {
    const ctx = {
      env, userId, updateId: ++sequence, issues: [issue],
      magazines: [{id: 'wired', name: 'WIRED'}], data: '', text: '',
      send: async (...args) => ({message_id: sent.push(args)}),
      notify: async (...args) => ({message_id:notifications.push(args)}),
      track: async (...args) => events.push(args),
      ...value, ...extra,
    };
    return await admin(ctx) || feedback(ctx);
  };
  const button = (pattern) => sent.at(-1)[1].flat().find(b => pattern.test(b.text)).callback_data;
  async function draft() {
    await input({ data: 'feedback:' + issue.issue_id });
    await input({ data: button(/资源无法获取/) });
  }
  const row = () => env.DB.prepare('SELECT * FROM feedback').first();
  const answer = (text, actor = sender, extra = {}) =>
    input({text, replyToMessageId:sent.length}, actor, extra);
  return { env, input, sent, notifications, events, draft, row, button, answer };
}

test('issue feedback, private reply, resolution and expiry', async () => {
  const { env, input, sent, notifications, events, draft, row, button, answer } = harness();
  await draft();
  assert.ok(sent.at(-1)[2].forceReply);
  await answer('PDF 无法打开');
  assert.match(sent.at(-1)[0], /FB-000001/);
  assert.equal(notifications.length, 1);
  const [to, body, keyboard] = notifications[0];
  assert.equal(String(to), String(operator));
  assert.match(body, /WIRED.*2026-02/s);
  assert.match(body, /PDF 无法打开/);
  assert.ok(!JSON.stringify(notifications).includes(String(sender)));
  assert.equal((await row()).status, 'open');
  assert.ok(!Object.hasOwn(await row(), 'update_id'), 'reply routing must not share a join key with events');
  const action = (pattern) => keyboard.flat().find(b => pattern.test(b.text)).callback_data;
  await input({ data: action(/回复用户/) });
  assert.match(sent.at(-1)[0], /权限/);
  await input({ data: action(/标记已处理/) });
  assert.equal((await row()).status, 'open');
  await input({ data: action(/回复用户/) }, operator);
  await answer('已恢复', operator);
  assert.equal(String(notifications.at(-1)[0]), String(sender));
  assert.match(notifications.at(-1)[1], /已恢复/);
  assert.equal((await row()).status, 'replied');
  assert.ok((await row()).replied_at > 0);
  await input({ data: action(/标记已处理/) }, operator);
  assert.equal((await row()).status, 'resolved');
  await input({ data: action(/标记已处理/) }, operator);
  await input({ data: action(/回复用户/) }, operator);
  assert.equal(await input({ text: 'never sent' }, operator), false);
  assert.equal(notifications.length, 2);
  assert.deepEqual(events.map(e => e[0]), ['feedback_submit','feedback_reply','feedback_resolved']);
  assert.ok(!JSON.stringify(events).includes(String(sender)));
  assert.ok(!JSON.stringify(events).includes('PDF'));
  await input({ data:'admin:feedback' }, operator);
  await input({ data:button(/FB-000001/) }, operator);
  assert.match(sent.at(-1)[0], /已解决/);
  assert.ok(!sent.at(-1)[0].includes(String(sender)));
  await env.DB.prepare('UPDATE feedback SET created_at=1').run();
  await cleanupFeedback(env);
  assert.equal(await row(), null);
});

test('no unintended collection after cancel, timeout, navigation or invalid issue', async () => {
  const { env, input, sent, draft, row, button, answer } = harness();
  await input({ text: '/feedback' });
  assert.equal(sent.at(-1)[1].flat().length, 6);
  await input({ data:button(/产品建议/) });
  await answer('x'.repeat(2100));
  assert.match(sent.at(-1)[0], /2000/);
  await input({ text:'/cancel' });
  assert.equal(await input({ text:'find a journal' }), false);
  await draft();
  assert.equal(await input({ data:'home' }), false);
  assert.equal(await input({ text:'WIRED' }), false);
  await draft();
  await env.DB.prepare('UPDATE feedback_drafts SET expires_at=0').run();
  await answer('library');
  assert.match(sent.at(-1)[0],/失效/);
  await input({ data:'feedback:nope' });
  assert.match(sent.at(-1)[0], /失效/);
  assert.equal(await row(), null);
});

test('notification failure retains inbox, failed replies do not mark success', async () => {
  const { input, sent, draft, row, events, button, answer } = harness();
  const fail = { notify: async () => { throw new Error('confidential'); } };
  await draft();
  await answer('failed file', sender, fail);
  assert.equal((await row()).status, 'open');
  await input({ data:'admin:feedback' }, operator);
  await input({ data:button(/FB-000001/) }, operator);
  await input({ data:button(/回复用户/) }, operator);
  await answer('hello', operator, {notify: async () => {
    throw Object.assign(new Error('confidential'), {code:403});
  }});
  assert.match(sent.at(-1)[0], /失败/);
  assert.ok(!JSON.stringify(sent).includes('confidential'));
  assert.equal((await row()).status, 'open');
  assert.equal(events.length, 1);
});

async function replyFixture(t) {
  const h = harness();
  t.after(() => h.env.DB.close());
  await h.draft();
  await h.answer('reader question');
  await h.input({data:'admin:reply:1'}, operator);
  const promptId = h.sent.length;
  const respond = extra => h.input({text:'operator answer', replyToMessageId:promptId}, operator, extra);
  return {...h, respond};
}

test('ambiguous replies never prompt a resend or imply blocking, even after a replay', async t => {
  for (const outcome of [new Error('network'), {code:408}, {code:500}, {code:503}, null, {},
    {message_id:0}, {message_id:'5'}, {message_id:1,chat:{id:999}}]) {
    const {respond, sent, row, events} = await replyFixture(t);
    const notify = t.mock.fn(async () => {
      if (outcome instanceof Error || outcome?.code) throw outcome;
      return outcome;
    });
    await respond({notify});
    const notice = sent.at(-1)[0];
    assert.match(notice, /FB-000001.*未能确认.*请勿重复发送/s);
    assert.doesNotMatch(notice, /屏蔽|重试|再试|回复已发送|network|operator answer/);
    await respond({notify});
    assert.equal(notify.mock.callCount(), 1);
    assert.equal((await row()).status, 'open');
    assert.equal((await row()).replied_at, null);
    assert.deepEqual(events.map(e => e[0]), ['feedback_submit']);
  }
});

test('Telegram 429 on an admin reply is not automatically retried, unlike routine notifications', async t => {
  const {respond, sent, row} = await replyFixture(t);
  const transport = t.mock.fn(async () => Response.json({
    ok:false, error_code:429, parameters:{retry_after:0}
  }, {status:429}));
  const {notify} = messenger({BOT_TOKEN:crypto.randomUUID(), transport}, {userId:operator});
  await respond({notify});
  assert.equal(transport.mock.callCount(), 1);
  assert.match(sent.at(-1)[0], /失败.*稍后.*再试/);
  assert.equal((await row()).status, 'open');
  await assert.rejects(notify(operator, 'other notification'), {code:429});
  assert.equal(transport.mock.callCount(), 3);
});

test('contradictory HTTP errors and invalid rejection bodies cannot authorize resending a reply', async t => {
  for (const [status, body] of [[503,{ok:false,error_code:403}], [408,{ok:false,error_code:400}],
    [200,{error_code:429}], [403,{ok:true,result:{message_id:12}}], [500,{ok:true,result:{message_id:12}}]]) {
    const {respond, sent} = await replyFixture(t);
    const transport = t.mock.fn(async () => Response.json(body,{status}));
    const {notify} = messenger({BOT_TOKEN:crypto.randomUUID(),transport},{userId:operator});
    await respond({notify});
    assert.equal(transport.mock.callCount(),1);
    assert.match(sent.at(-1)[0], /未能确认.*请勿重复发送/);
  }
});

test('a confirmed reply with a failed status write never invites a second send', async t => {
  for (const sql of ["RAISE(ABORT,'confidential')", 'RAISE(IGNORE)']) {
    const {env, respond, sent, notifications, row, events} = await replyFixture(t);
    await env.DB.exec('CREATE TRIGGER reject_status BEFORE UPDATE ON feedback BEGIN SELECT '+sql+'; END');
    await respond();
    assert.match(sent.at(-1)[0], /回复已发送.*状态.*请勿重复发送/);
    assert.doesNotMatch(sent.at(-1)[0], /confidential|稍后再试/);
    await respond();
    assert.equal(notifications.length, 2);
    assert.equal((await row()).status, 'open');
    assert.equal(events.length, 1);
  }
});

test('a confirmed reply preserves concurrent resolution and survives analytics failure', async t => {
  for (const track of [async () => false, async () => {throw Error('internal');}]) {
    const {env, respond, sent, row} = await replyFixture(t);
    await respond({track, notify:async () => {
      await env.DB.exec("UPDATE feedback SET status='resolved' WHERE id=1");
      return {message_id:20,chat:{id:sender}};
    }});
    assert.equal((await row()).status, 'resolved');
    assert.ok((await row()).replied_at > 0);
    assert.match(sent.at(-1)[0], /回复已发送.*统计/);
    assert.doesNotMatch(sent.at(-1)[0], /internal|再试|重试/);
  }
});

test('a lost status notice cannot turn into a retry instruction', async t => {
  const {respond, notifications} = await replyFixture(t);
  const send = t.mock.fn(async () => {throw Error('operator unavailable');});
  await respond({send});
  assert.equal(notifications.length, 2);
  assert.equal(send.mock.callCount(), 1);
  assert.match(send.mock.calls[0].arguments[0], /回复已发送/);
});

test('D1 outage does not block search or home', async () => {
  const {input, sent} = harness();
  const extra = {env:{ADMIN_USER_ID:String(operator)}};
  assert.equal(await input({text:'WIRED'}, sender, extra),false);
  assert.equal(await input({data:'home'}, sender, extra),false);
  await input({text:'/feedback'}, sender, extra);
  assert.match(sent.at(-1)[0], /暂时/);
});

test('database errors do not block normal search or leak error details', async () => {
  const { input, sent } = harness();
  const env = {ADMIN_USER_ID:'1234', DB:{prepare(){ throw new Error('internal') }}};
  assert.equal(await input({text:'WIRED'},sender,{env}),false);
  assert.equal(await input({text:'private reply',replyToMessageId:33},sender,{env}),true);
  assert.match(sent.at(-1)[0], /暂时/);
  await input({data:'feedback'},sender,{env});
  assert.match(sent.at(-1)[0], /暂时/);
  assert.doesNotMatch(JSON.stringify(sent), /internal/);
});

test('general feedback is submitted once and without an issue', async () => {
  const { input, sent, button, row, notifications, events, answer } = harness();
  await input({data:'feedback'});
  await input({data:button(/其他问题/)});
  await answer('hello');
  assert.match(sent.at(-1)[0], /FB-000001/);
  assert.equal(await input({text:'hello'}),false);
  assert.equal((await row()).issue_id,null);
  assert.equal(notifications.length,1);
  assert.deepEqual(events,[['feedback_submit',{}]]);
});

test('failed prompts cannot route ordinary messages or stale replies', async () => {
  const { input, draft, answer, notifications, row } = harness();
  const fail = {send:async text => {
    if (text.includes('10 分钟')) throw new Error('unavailable');
    return {message_id:1};
  }};
  await input({data:'fb:category:idea'}, sender, fail);
  assert.equal(await input({text:'WIRED'}), false);
  await input({text:'stale', replyToMessageId:1});
  assert.equal(await row(), null);
  await draft();
  await answer('hello');
  await input({data:'admin:reply:1'}, operator, fail);
  assert.equal(await input({text:'WIRED'}, operator),false);
  await input({text:'stale',replyToMessageId:1},operator);
  assert.equal(notifications.length,1);
});

test('ordinary searches stay private even if clearing the existing draft fails', async () => {
  const { input, draft, answer, notifications, row } = harness();
  const env = {ADMIN_USER_ID:String(operator), DB:{prepare(){throw Error('quota')}}};
  await draft();
  await input({data:'home'},sender,{env});
  assert.equal(await input({text:'WIRED'}),false);
  await input({text:'stale',replyToMessageId:100});
  assert.equal(await row(),null);
  await draft();
  await answer('hello');
  await input({data:'admin:reply:1'},operator);
  await input({text:'/admin'},operator,{env});
  assert.equal(await input({text:'WIRED'},operator),false);
  await input({text:'stale',replyToMessageId:100},operator);
  assert.equal(notifications.length,1);
});

test('out-of-order completion cannot rearm a superseded or cancelled prompt', async () => {
  const { input, sent, answer, row, notifications } = harness();
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  const slow = input({data:'fb:category:bug'},sender,{send:async () => {
    started.resolve();
    return pending.promise;
  }});
  await started.promise;
  await input({data:'fb:category:idea'});
  const id = sent.length;
  pending.resolve({message_id:200});
  await slow;
  await input({text:'wrong',replyToMessageId:200});
  assert.equal(await row(),null);
  await input({text:'correct',replyToMessageId:id});
  assert.equal((await row()).category,'idea');
  await input({data:'admin:reply:1'},operator);
  await input({text:'/cancel'},operator);
  await answer('wrong',operator);
  assert.equal(notifications.length,1);
});

test('pending delivery accepts no reply and /cancel wins while prompt is being sent', async () => {
  const { input, row, notifications } = harness();
  const started = Promise.withResolvers();
  const sent = Promise.withResolvers();
  const inflight = input({data:'fb:category:idea'},sender,{send:async () => {
    started.resolve();
    return sent.promise;
  }});
  await started.promise;
  await input({text:'before',replyToMessageId:123});
  assert.equal(await row(),null);
  await input({text:'/cancel'});
  sent.resolve({message_id:123});
  await inflight;
  await input({text:'after',replyToMessageId:123});
  assert.equal(await row(),null);
  assert.equal(notifications.length,0);
});
