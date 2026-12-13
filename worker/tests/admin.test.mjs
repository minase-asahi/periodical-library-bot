import { test } from 'node:test';
import assert from 'node:assert/strict';
import { database } from './db.mjs';
import { admin } from '../src/admin.mjs';

function fixture() {
  const sent = [], calls = [];
  const ctx = {
    env: { DB: database(), ADMIN_USER_ID:'123' }, text:'', data:'', userId:123, updateId:10,
    send: async (text, keyboard) => sent.push({ text, keyboard }),
    report: async (...args) => {calls.push(args); return 'summary'},
    refresh: async () => {calls.push('refresh'); return 'queued'},
    status: async () => 'ready',
  };
  const tap = async pattern => {
    const data = sent.at(-1).keyboard.flat().find(b => pattern.test(b.text)).callback_data;
    await admin({...ctx, data});
  };
  return {ctx, sent, calls, tap};
}

test('only numeric admin ID may access commands and callbacks', async () => {
  const {ctx, sent, calls} = fixture();
  for (const input of [{text:'/admin'}, {data:'admin:refresh'}, {data:'admin:feedback'}]) {
    assert.ok(await admin({...ctx, userId:42, ...input}));
    assert.match(sent.at(-1).text, /权限/);
  }
  assert.equal(calls.length,0);
  assert.equal(await admin({...ctx, text:'/start'}),false);
});

test('download statistics are admin-only and have date filters',async()=>{
  const {ctx,tap,calls}=fixture()
  await admin({...ctx,data:'admin:downloads:week',userId:7})
  await admin({...ctx,text:'/admin'})
  await tap(/下载统计/)
  await tap(/本月/)
  assert.deepEqual(calls,[['week','downloads'],['month','downloads']])
})

test('admin navigation and report modes', async () => {
  const {ctx, sent, calls, tap} = fixture();
  const home = () => admin({...ctx, text:'/admin'});
  await home();
  await tap(/运营概览/);
  await tap(/今日/);
  await tap(/本月/);
  await home();
  await tap(/期刊分析/);
  await home();
  await tap(/运营周报/);
  assert.deepEqual(calls, [['week','overview'], ['today','overview'], ['month','overview'],
    ['week','magazines'], ['week','weekly']]);
  await home();
  await tap(/服务状态/);
  assert.match(sent.at(-1).text, /ready/);
  await admin({...ctx, data:'admin:invalid'});
  assert.match(sent.at(-1).text, /失效/);
});

test('refresh throttles concurrent clicks and errors are redacted', async () => {
  const {ctx,sent,calls} = fixture();
  await Promise.all([1,2].map(() => admin({...ctx, data:'admin:refresh'})));
  assert.deepEqual(calls,['refresh']);
  assert.ok(sent.some(s => /分钟/.test(s.text)));
  await admin({...ctx, data:'admin:status', status: async () => {throw new Error('confidential')}});
  assert.ok(!JSON.stringify(sent).includes('confidential'));
  assert.match(sent.at(-1).text, /暂时/);
});

test('service health remains accessible when D1 is unavailable', async () => {
  const {ctx, sent} = fixture();
  const env = {ADMIN_USER_ID:'123', DB:{prepare(){throw new Error('unavailable')}}};
  await admin({...ctx, env, data:'admin:status', status: async () => 'D1 offline'});
  assert.match(sent.at(-1).text,/D1 offline/);
});
