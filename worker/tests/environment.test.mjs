import test from 'node:test'
import assert from 'node:assert/strict'
import {allowed,isProduction} from '../src/environment.mjs'
import baseline from '../../config/production-baseline.json' with {type:'json'}
const env={DEPLOYMENT:'production',BOT_USERNAME:'Economist_push_bot',CHANNEL_ID:'-1001234567890',
  PRODUCTION_LINK_ORIGIN:'https://production.example.test',CHANNEL_LINK_ORIGIN:'https://production.example.test'}
test('production identity, origin and numeric channel are required together',()=>{
  assert.ok(allowed(env) && isProduction(env))
  for(const key of Object.keys(env)) assert.equal(allowed({...env,[key]:'wrong'}),false)
  const testBot={BOT_USERNAME:'PeriodicalLibraryTest_bot'}
  assert.equal(allowed({...env,...testBot}),false)
  assert.equal(allowed(testBot),true)
  assert.equal(isProduction(testBot),false)
  assert.equal(allowed({...testBot,CHANNEL_LINK_ORIGIN:env.CHANNEL_LINK_ORIGIN,PRODUCTION_LINK_ORIGIN:env.PRODUCTION_LINK_ORIGIN}),false)
  assert.equal(allowed({...testBot,CHANNEL_LINK_ORIGIN:'https://test.example.test'}),false)
  assert.equal(allowed({...testBot,CHANNEL_LINK_ORIGIN:'https://test.example.test',PRODUCTION_LINK_ORIGIN:env.PRODUCTION_LINK_ORIGIN}),true)
  for (const origin of [undefined,'','http://example.test','https://example.test/','https://user@example.test','REPLACE_WITH_PRODUCTION_HTTPS_ORIGIN']) {
    assert.equal(allowed({...env,PRODUCTION_LINK_ORIGIN:origin,CHANNEL_LINK_ORIGIN:origin}),false)
  }
})
test('do not mark missing December issues as delivered',()=>{
  assert.ok(baseline.includes('economist_2026-12-05'))
  assert.ok(!baseline.includes('economist_2026-12-12'))
  assert.ok(!baseline.includes('new_yorker_2026-12-14'))
})
