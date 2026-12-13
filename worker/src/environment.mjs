export function isProduction(env) {
  return env.DEPLOYMENT==='production' && env.BOT_USERNAME==='Economist_push_bot' &&
    typeof env.CHANNEL_ID==='string' && /^-100[1-9]\d{0,12}$/.test(env.CHANNEL_ID) &&
    Number.isSafeInteger(Number(env.CHANNEL_ID)) &&
    env.CHANNEL_LINK_ORIGIN==='https://periodical-library.zixiangshen15.workers.dev'
}

export function allowed(env) {
  return isProduction(env) || ((!env.DEPLOYMENT || env.DEPLOYMENT==='test') &&
    env.BOT_USERNAME==='PeriodicalLibraryTest_bot' &&
    env.CHANNEL_LINK_ORIGIN!=='https://periodical-library.zixiangshen15.workers.dev')
}
