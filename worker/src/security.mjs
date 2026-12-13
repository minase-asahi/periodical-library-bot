const encoder = new TextEncoder()
const digest = async s => new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(s)))

export async function authorize(request,env) {
  const header = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || ''
  if (!env.WEBHOOK_SECRET || !/^[\w-]{24,256}$/.test(header)) return false
  const [expected,actual] = await Promise.all([digest(env.WEBHOOK_SECRET),digest(header)])
  return expected.reduce((diff,n,i) => diff | (n ^ actual[i]),0) === 0
}

export async function readUpdate(request) {
  if (!request.body) return null
  const reader = request.body.getReader()
  const decoder = new TextDecoder('utf-8',{fatal:true})
  let n = 0, body = ''
  for (;;) {
    const {value,done} = await reader.read()
    if (done) return JSON.parse(body + decoder.decode())
    n += value.byteLength
    if (n > 65536) {
      await reader.cancel()
      throw new RangeError('body too large')
    }
    body += decoder.decode(value,{stream:true})
  }
}

export function parseUpdate(update) {
  const cb = update.callback_query
  const message = cb ? cb.message : update.message
  const from = cb ? cb.from : message?.from
  if (!Number.isSafeInteger(from?.id) || from.id <= 0 || from.is_bot ||
      message?.chat?.type !== 'private' || message.chat.id !== from.id ||
      !Number.isSafeInteger(message.message_id) || message.message_id <= 0) return null
  if (cb && (typeof cb.data !== 'string' || !cb.data ||
      encoder.encode(cb.data).length > 64 || typeof cb.id !== 'string' || cb.id.length > 128)) return null
  if (!cb && (typeof message.text !== 'string' || message.text.length > 4096)) return null
  return {userId:from.id,updateId:update.update_id,callback:cb?.id,data:cb?.data ?? '',
    replyToMessageId:message.reply_to_message?.message_id,
    text:cb ? '' : message.text.trim(), messageId:message.message_id, photo:!!message.photo}
}

export async function claim(env, key) {
  try {
    const row = await env.DB.prepare('INSERT OR IGNORE INTO processed(id,created) VALUES(?,unixepoch()) RETURNING id')
      .bind(key).first()
    return !!row
  } catch {
    console.warn('deduplication unavailable')
    return null
  }
}
