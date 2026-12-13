import assert from 'node:assert/strict'
import test from 'node:test'
import {crc32, deflateRawSync} from 'node:zlib'
import {previewEpub} from '../src/epub.mjs'

const u16 = n => Buffer.from([n, n >>> 8])
const u32 = n => Buffer.from([n, n >>> 8, n >>> 16, n >>> 24])
const concat = Buffer.concat
const empty = {titles: [], cover: null}

// Minimal synthetic ZIP writer. Supports false sizes and flags for adversarial fixtures.
function zip(entries) {
  const records = entries.map(([path, raw, options = {}]) => {
    const name = Buffer.from(path)
    const bytes = Buffer.from(raw)
    const body = options.store ? bytes : deflateRawSync(bytes)
    const common = concat([u16(20), u16(options.flags ?? 0), u16(options.store ? 0 : 8), u32(0),
      u32(crc32(bytes)), u32(body.length), u32(options.size ?? bytes.length), u16(name.length), u16(0)])
    const local = concat([u32(0x04034b50), common, name, body])
    return {local, common, name}
  })
  const offsets = records.reduce((all, r) => [...all, all.at(-1) + r.local.length], [0])
  const directory = concat(records.map(({common, name}, i) => concat([
    u32(0x02014b50), u16(20), common, Buffer.alloc(10), u32(offsets[i]), name,
  ])))
  return concat([...records.map(r => r.local), directory, u32(0x06054b50), u32(0),
    u16(records.length), u16(records.length), u32(directory.length), u32(offsets.at(-1)), u16(0)])
}

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const container = ['META-INF/container.xml',
  '<container><rootfiles><rootfile full-path="OPS/content.opf"/></rootfiles></container>']
const navItem = '<item id="n" properties="nav" href="nav.xhtml" media-type="application/xhtml+xml"/>'
const ncxItem = '<item id="c" href="toc.ncx" media-type="application/x-dtbncx+xml"/>'
const opf = (manifest, meta = '') => ['OPS/content.opf',
  '<package><metadata>' + meta + '</metadata><manifest>' + manifest + '</manifest></package>']
const nav = body => '<html><body><nav epub:type="toc"><ol>' + body + '</ol></nav></body></html>'
const ncx = names => '<ncx><docTitle><text>Book</text></docTitle><navMap>' + names.map(name =>
  '<navPoint><navLabel><text>' + name + '</text></navLabel></navPoint>').join('') + '</navMap></ncx>'

async function parse(bytes) {
  const reads = []
  const result = await previewEpub(async (start, end) => {
    assert.ok(Number.isSafeInteger(start) && Number.isSafeInteger(end))
    assert.ok(start >= 0 && end <= bytes.length && start < end)
    reads.push(end - start)
    return new Uint8Array(bytes.subarray(start, end))
  }, bytes.length)
  assert.ok(reads.length <= 10)
  assert.ok(reads.reduce((a, b) => a + b, 0) <= 3 * 1024 * 1024)
  return result
}

test('channel preview reads the matching issue cover by range without fetching the full EPUB',async()=>{
  const {cover}=await import('../src/issue-post.mjs')
  const archive=zip([container,opf('<item properties="cover-image" href="cover.png" media-type="image/png"/>'),
    ['OPS/cover.png',png],['OPS/pages',Buffer.alloc(2*1024*1024),{store:true}]])
  const path='05_wired/2026.12.02/wired_2026.12.02.epub'
  const issue={magazine_id:'wired',issue_id:'wired_2026-12',publication_date:'2026-12',
    formats:['epub'],assets:{epub:{path,size:archive.length}}}
  let requests=0
  const sourceFetch=async(url,{headers})=>{
    assert.ok(url.endsWith('/'+path))
    const [,a,b]=/^bytes=(\d+)-(\d+)$/.exec(headers.Range)
    assert.ok(b-a<archive.length/2)
    requests++
    if(requests===1) throw new TypeError('fetch failed')
    return new Response(archive.subarray(+a,+b+1),{status:206,headers:{'content-range':'bytes '+a+'-'+b+'/'+archive.length}})
  }
  const sha='f'.repeat(40)
  assert.equal(await cover({sourceFetch},{...issue,rights_status:'denied'},sha),null)
  assert.equal(requests,0)
  const photo=await cover({sourceFetch},issue,sha)
  assert.deepEqual(Buffer.from(photo.bytes),png)
  assert.ok(requests>0)
})
test('EPUB 3 reads a manifest nav and only the declared PNG cover', async () => {
  const contents = '<html><body><nav epub:type="landmarks"><a>Wrong</a></nav>' +
    '<nav epub:type="toc"><ol><li><a href="p">News &amp; <b>ideas</b></a></li>' +
    '<li><span>文化 &#x26; Arts</span></li></ol></nav><p>Not an excerpt</p></body></html>'
  const archive = zip([['mimetype','application/epub+zip',{store:true}], container,
    opf(navItem + '<item properties="cover-image" href="img/Front%20cover.png" media-type="image/png"/>'),
    ['OPS/img/Front cover.png', png, {store:true}], ['OPS/nav.xhtml', contents],
    ['OPS/body.xhtml',Buffer.alloc(4 * 1024 * 1024),{store:true}]])
  const result = await parse(archive)
  assert.deepEqual(result.titles, ['News & ideas', '文化 & Arts'])
  assert.equal(result.cover.type, 'image/png')
  assert.deepEqual(Buffer.from(result.cover.bytes), png)
})

test('EPUB 2 supports NCX and cover ID, caps short distinct titles at five', async () => {
  const jpg = Buffer.from('ffd8ffc0000b080001000101011100ffd9', 'hex')
  const root = opf(ncxItem + '<item id="image" href="../cover.jpg" media-type="image/jpeg"/>',
    "<meta content='image' name='cover'/>")
  const result = await parse(zip([container, root, ['cover.jpg', jpg],
    ['OPS/toc.ncx', ncx(['One','One','x'.repeat(160),'Two','Three','Four','Five','Six'])]]))
  assert.deepEqual(result.titles, ['One','Two','Three','Four','Five'])
  assert.equal(result.cover.type, 'image/jpeg')
  assert.deepEqual(Buffer.from(result.cover.bytes), jpg)
})

test('invalid navigation falls back to NCX without selecting a random image', async () => {
  const result = await parse(zip([container, opf(navItem + ncxItem),
    ['OPS/nav.xhtml','<!DOCTYPE html [<!ENTITY x SYSTEM "file:///anything">]>' + nav('<li><a>&x;</a></li>')],
    ['OPS/toc.ncx',ncx(['Briefing'])], ['OPS/c.jpg', png]]))
  assert.deepEqual(result, {titles:['Briefing'], cover:null})
})

test('missing or untrusted metadata does not expose body content or fake covers', async () => {
  const cover = '<item properties="cover-image" href="cover.png" media-type="image/png"/>'
  const body = '<html><body><nav><a>Other</a></nav><p>private</p></body></html>'
  for (const entries of [[], [container], [container, opf(navItem), ['OPS/nav.xhtml', body]],
    [container, opf(cover), ['OPS/cover.png','<svg/>']],
    [container, opf(cover.replace('cover.png', '../../cover.png')), ['cover.png',png]],
    [container, opf(navItem), ['OPS/nav.xhtml', nav('<li><a>Unclosed')]],
    [container, container, opf(navItem), ['OPS/nav.xhtml',nav('<li><a>Title</a></li>')]]]) {
    assert.deepEqual(await parse(zip(entries)), empty)
  }
})

test('rejects encrypted, oversize, forged-size and high-expansion archive entries', async () => {
  for (const [raw, options] of [[ncx(['Bad']),{flags:1}], [ncx(['Bad']),{size:2**30}],
    [ncx(['Bad']) + ' '.repeat(1_000_000),{size:3000}], [ncx(['Bad']) + ' '.repeat(180_000),{}]]) {
    assert.deepEqual(await parse(zip([container,opf(ncxItem),['OPS/toc.ncx',raw,options]])), empty)
  }
})

test('malformed archives and range errors are handled without out-of-bounds reads', async () => {
  for (const bytes of [Buffer.alloc(0),Buffer.alloc(64),zip([container]).subarray(1)]) {
    assert.deepEqual(await parse(bytes), empty)
  }
  assert.deepEqual(await previewEpub(async () => new Uint8Array(0), 66), empty)
  await assert.rejects(previewEpub(async () => {throw Error('range unavailable')}, 99), /range unavailable/)
})

test('CDATA titles are literal, not parsed as tags, and self-closing labels stay empty', async () => {
  const contents = nav('<li><a/><p>Other text</p></li><li><a><![CDATA[Opinion & debate]]></a></li>')
  const result = await parse(zip([container, opf(navItem), ['OPS/nav.xhtml', contents]]))
  assert.deepEqual(result, {titles:['Opinion & debate'], cover:null})
})

test('cover dimensions are constrained and ZIP checksums must agree', async () => {
  const bad = Buffer.from('ffd8ffe000040000ffc0000b08ffffffff01011100ffd9', 'hex')
  const root = opf('<item properties="cover-image" href="cover.jpg" media-type="image/jpeg"/>')
  assert.deepEqual(await parse(zip([container,root,['OPS/cover.jpg',bad]])), empty)
  const source = zip([container,opf(ncxItem),['OPS/toc.ncx',ncx(['Good']),{store:true}]])
  const changed = Buffer.from(source)
  changed.write('Fake',source.indexOf('Good'))
  assert.deepEqual(await parse(changed), empty)
})
