// Central-directory reader for ordinary, single-disk EPUB ZIPs. Never extract files to disk.
const KiB = 1024
const XML_LIMIT = 192 * KiB
const IMAGE_LIMIT = 1536 * KiB
const utf8 = new TextDecoder('utf-8', {fatal: true})
const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
const u16 = (v, offset) => v.getUint16(offset, true)
const u32 = (v, offset) => v.getUint32(offset, true)
const empty = () => ({titles: [], cover: null})

function decode(bytes) {
  try { return utf8.decode(bytes) }
  catch { return null } // Unsupported encoding or malformed UTF-8.
}

function boundedReader(read, size) {
  let remaining = 3 * 1024 * KiB
  let requests = 10
  return async (start, end) => {
    const length = end - start
    if (start < 0 || end > size || length <= 0 || length > remaining || requests < 1) return null
    remaining -= length
    requests -= 1
    const bytes = await read(start, end)
    return bytes instanceof Uint8Array && bytes.length === length ? bytes : null
  }
}

function directoryLocation(bytes, offset) {
  const v = view(bytes)
  for (let p = bytes.length - 22; p >= 0; p--) {
    if (u32(v, p) !== 0x06054b50 || p + 22 + u16(v, p + 20) !== bytes.length) continue
    const count = u16(v, p + 10)
    const length = u32(v, p + 12)
    const start = u32(v, p + 16)
    if (u32(v, p + 4) || count !== u16(v, p + 8) || !count || count > 4096) return null
    if (length > 384 * KiB || start + length !== offset + p) return null
    return {start, length, count}
  }
  return null
}

function parseDirectory(bytes, count) {
  const v = view(bytes)
  const entries = new Map()
  let p = 0
  for (let i = 0; i < count; i++) {
    if (p + 46 > bytes.length || u32(v, p) !== 0x02014b50 || u16(v, p + 34)) return null
    const namesize = u16(v, p + 28)
    const end = p + 46 + namesize + u16(v, p + 30) + u16(v, p + 32)
    if (end > bytes.length || namesize > 1024) return null
    const name = decode(bytes.subarray(p + 46, p + 46 + namesize))
    if (!name || entries.has(name)) return null
    entries.set(name, {
      name, namesize, flags: u16(v, p + 8), method: u16(v, p + 10), crc: u32(v, p + 16),
      compressed: u32(v, p + 20), length: u32(v, p + 24), offset: u32(v, p + 42),
    })
    p = end
  }
  return p === bytes.length ? entries : null
}

const crcTable = Uint32Array.from({length: 256}, (_, n) => {
  let value = n
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0)
  return value
})

function checksum(bytes) {
  let crc = -1
  for (let i = 0; i < bytes.length; ++i) crc = crcTable[(crc ^ bytes[i]) & 255] ^ (crc >>> 8)
  return (crc ^ -1) >>> 0
}

async function expand(bytes, length) {
  // Feed small chunks under backpressure. A lying ZIP length cannot allocate unbounded output.
  let cursor = 0
  const source = new ReadableStream({
    pull(controller) {
      if (cursor >= bytes.length) return controller.close()
      controller.enqueue(bytes.subarray(cursor, cursor + 1024))
      cursor += 1024
    },
  })
  const reader = source.pipeThrough(new DecompressionStream('deflate-raw')).getReader()
  const result = new Uint8Array(length)
  let used = 0
  try {
    while (true) {
      const {done, value} = await reader.read()
      if (done) return used === length ? result : null
      if (used + value.length > length) {
        await reader.cancel()
        return null
      }
      result.set(value, used)
      used += value.length
    }
  } catch { return null } // Corrupt raw DEFLATE stream.
}

async function load(read, entry, limit, end) {
  if (!entry) return null
  const {name, namesize, flags, method, offset, compressed, length, crc} = entry
  if ((flags & ~0x080e) || ![0, 8].includes(method)) return null
  if (!length || compressed > limit || length > limit || length > compressed * 128) return null
  const size = 30 + namesize + compressed
  if (offset + size > end) return null
  // Allow a short local extra field without spending a separate request on the header.
  const bytes = await read(offset, Math.min(offset + size + 4096, end))
  if (!bytes) return null
  const v = view(bytes)
  const start = 30 + namesize + u16(v, 28)
  if (u32(v, 0) !== 0x04034b50 || u16(v, 6) !== flags || u16(v, 8) !== method) return null
  if (u16(v, 26) !== namesize || decode(bytes.subarray(30, 30 + namesize)) !== name) return null
  if (start + compressed > bytes.length) return null
  const body = bytes.subarray(start, start + compressed)
  const raw = method === 0 ? body : await expand(body, length)
  return raw?.length === length && checksum(raw) === crc ? raw : null
}

async function archive(read, size) {
  const offset = Math.max(0, size - 65557)
  const tail = await read(offset, size)
  const loc = tail && directoryLocation(tail, offset)
  if (!loc) return null
  const dir = loc.start >= offset
    ? tail.subarray(loc.start - offset, loc.start - offset + loc.length)
    : await read(loc.start, loc.start + loc.length)
  const entries = dir && parseDirectory(dir, loc.count)
  return entries && ((path, limit) => load(read, entries.get(path), limit, loc.start))
}

function resolvePath(base, ref) {
  if (!ref || ref.length > 1024) return null
  let path
  try { path = decodeURIComponent(ref.split('#', 1)[0]) }
  catch { return null }
  if (!path || path.startsWith('/') || /[\\:\x00-\x1f?]/.test(path)) return null
  const dirs = base.split('/').slice(0, -1)
  for (const part of path.split('/')) {
    if (part === '..') {
      if (!dirs.pop()) return null
    } else if (part !== '.') dirs.push(part)
  }
  return dirs.join('/')
}

const entities = {lt:'<', gt:'>', amp:'&', quot:'"', apos:"'", nbsp:' ', ndash:'–', mdash:'—'}
function unescapeXml(value) {
  return value.replace(/&(#x[\da-fA-F]{1,6}|#\d{1,7}|[a-z]{2,8});/g, (raw, key) => {
    if (!key.startsWith('#')) return Object.hasOwn(entities, key) ? entities[key] : raw
    const n = key[1] === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1))
    return n >= 32 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : ''
  })
}

function attributes(tag) {
  // Sticky matching bounds work on malformed tags with long runs of name characters.
  const parts = tag.matchAll(/\s+([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gy)
  return Object.fromEntries(Array.from(parts, ([, name, a, b]) => [name, unescapeXml(a ?? b)]))
}

// Metadata-only scanner. No DOM, DTD resolution, external links or embedded scripts.
function scan(bytes, visit) {
  const xml = bytes && decode(bytes)
  if (!xml || /<!ENTITY|<!DOCTYPE[^>]*\[/i.test(xml)) return false
  const stack = []
  let cursor = 0
  let count = 0
  while (cursor < xml.length) {
    const p = xml.indexOf('<', cursor)
    if (p < 0) break
    if (++count > 8192 || stack.length > 48) return false
    if (p > cursor) visit('#text', {}, stack, unescapeXml(xml.slice(cursor, p)))
    const cdata = xml.startsWith('<![CDATA[', p)
    const comment = xml.startsWith('<!--', p)
    const end = xml.indexOf(cdata ? ']]>' : comment ? '-->' : '>', p + 1)
    if (end < 0) return false
    cursor = end + (comment || cdata ? 3 : 1)
    if (cdata) visit('#text', {}, stack, xml.slice(p + 9, end))
    if (comment || xml[p+1] === '!' || xml[p+1] === '?') continue
    if (end - p > 2048) return false
    const tag = xml.slice(p + 1, end)
    const match = /^\/?(?:[\w.-]+:)?([\w.-]+)/.exec(tag)
    if (!match) return false
    const name = match[1]
    if (tag.startsWith('/')) {
      if (stack.at(-1) !== name) return false
      visit('/' + name, {}, stack)
      stack.pop()
    } else {
      visit(name, attributes(tag.slice(match[0].length)), stack)
      stack.push(name)
      if (tag.endsWith('/')) {
        visit('/' + name, {}, stack)
        stack.pop()
      }
    }
  }
  return stack.length === 0
}

async function manifest(get) {
  let path
  if (!scan(await get('META-INF/container.xml', XML_LIMIT), (name, attrs) => {
    if (name === 'rootfile') path ??= resolvePath('', attrs['full-path'])
  }) || !path) return null
  const items = []
  let coverId
  if (!scan(await get(path, XML_LIMIT), (name, attrs, stack) => {
    if (name === 'meta' && attrs.name === 'cover') coverId = attrs.content
    if (name === 'item' && stack.at(-1) === 'manifest') items.push(attrs)
  })) return null
  const byProperty = prop => items.find(row => row.properties?.split(/\s+/).includes(prop))
  const cover = byProperty('cover-image') ?? items.find(i => coverId && i.id === coverId)
  const ncx = items.find(i => i['media-type'] === 'application/x-dtbncx+xml')
  return {
    nav: resolvePath(path, byProperty('nav')?.href), ncx: resolvePath(path, ncx?.href),
    cover: resolvePath(path, cover?.href), type: cover?.['media-type'],
  }
}

function titlesFrom(bytes, ncx) {
  const titles = new Set()
  let navDepth = null
  let labelDepth = null
  let label = ''
  const valid = scan(bytes, (name, attrs, stack, text) => {
    if (titles.size >= 5 || stack.includes('script') || stack.includes('style')) return
    if (name === 'nav' && (attrs['epub:type']?.split(/\s+/).includes('toc') ||
        attrs.role === 'doc-toc')) navDepth = stack.length + 1
    if (name === '/nav' && stack.length === navDepth) navDepth = null
    const ncxLabel = name === 'text' && stack.at(-1) === 'navLabel' && stack.includes('navMap')
    const navLabel = navDepth && stack.includes('li') && (name === 'a' || name === 'span')
    if (labelDepth === null && (ncx ? ncxLabel : navLabel)) {
      labelDepth = stack.length + 1
      label = ''
    } else if (labelDepth && name === '#text' && label.length < 512) {
      label += text
    } else if (labelDepth === stack.length && name.startsWith('/')) {
      const title = label.replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/\s+/gu,' ').trim()
      if (title && title.length <= 96) titles.add(title)
      labelDepth = null
    }
  })
  return valid ? [...titles] : []
}

function dimensionsOk(width, height) {
  return width > 0 && height > 0 && width * height <= 16_000_000 && width + height <= 10_000
}

function validImage(bytes, type) {
  if (!bytes || bytes.length < 16) return false
  const v = view(bytes)
  if (type === 'image/png') {
    return bytes.length > 44 && v.getUint32(0) === 0x89504e47 && v.getUint32(4) === 0x0d0a1a0a
      && v.getUint32(12) === 0x49484452 && v.getUint32(bytes.length - 8) === 0x49454e44
      && dimensionsOk(v.getUint32(16), v.getUint32(20))
  }
  if (v.getUint16(0) !== 0xffd8 || v.getUint16(bytes.length - 2) !== 0xffd9) return false
  for (let p = 2; p + 9 < Math.min(bytes.length, 65536);) {
    const marker = v.getUint16(p)
    const len = v.getUint16(p + 2)
    if (marker < 0xff00 || len < 2 || p + 2 + len > bytes.length) return false
    if ([0xffc0,0xffc1,0xffc2].includes(marker)) return dimensionsOk(v.getUint16(p + 7), v.getUint16(p + 5))
    p += 2 + len
  }
  return false
}

// read(start, endExclusive) must return exactly the requested bytes. I/O errors propagate.
export async function previewEpub(read, size, {coverOnly=false}={}) {
  if (!Number.isSafeInteger(size) || size < 22 || size >= 0xffffffff) return empty()
  const get = await archive(boundedReader(read, size), size)
  const info = get && await manifest(get)
  if (!info) return empty()
  const nav = coverOnly ? [] : titlesFrom(await get(info.nav, XML_LIMIT), false)
  const titles = coverOnly || nav.length ? nav : titlesFrom(await get(info.ncx, XML_LIMIT), true)
  const type = info.type
  const bytes = ['image/png', 'image/jpeg'].includes(type) ? await get(info.cover, IMAGE_LIMIT) : null
  const cover = validImage(bytes, type) ? {bytes, type} : null
  return {titles, cover}
}
