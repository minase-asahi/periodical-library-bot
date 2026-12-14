function validOrigin(value) {
  if (typeof value!=='string') return false
  try {
    const url=new URL(value)
    return url.protocol==='https:' && url.origin===value && !url.username && !url.password
  } catch { return false }
}

export function isProduction(env) {
  return env.DEPLOYMENT==='production' && env.BOT_USERNAME==='Economist_push_bot' &&
    typeof env.CHANNEL_ID==='string' && /^-100[1-9]\d{0,12}$/.test(env.CHANNEL_ID) &&
    Number.isSafeInteger(Number(env.CHANNEL_ID)) &&
    validOrigin(env.PRODUCTION_LINK_ORIGIN) && env.CHANNEL_LINK_ORIGIN===env.PRODUCTION_LINK_ORIGIN
}

export function allowed(env) {
  return isProduction(env) || ((!env.DEPLOYMENT || env.DEPLOYMENT==='test') &&
    env.BOT_USERNAME==='PeriodicalLibraryTest_bot' &&
    (!env.CHANNEL_LINK_ORIGIN || (validOrigin(env.CHANNEL_LINK_ORIGIN) &&
      validOrigin(env.PRODUCTION_LINK_ORIGIN) && env.CHANNEL_LINK_ORIGIN!==env.PRODUCTION_LINK_ORIGIN)))
}
