import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createNodeEngine } from '../src/node/index.js'
import { createHandlerWith } from '../src/worker/core.js'
import { createImageLoader, isPublicUrl } from '../src/engine/images.js'
import { kinetic, gallery } from '../src/scenarios/index.js'

function mockR2() {
  const objects = new Map()
  const stats = { get: 0, head: 0, put: 0 }
  return {
    objects,
    stats,
    async put(key, value, opts) {
      stats.put++
      const bytes = value instanceof Uint8Array ? value.slice() : new Uint8Array(await new Response(value).arrayBuffer())
      objects.set(key, { bytes, httpMetadata: opts?.httpMetadata ?? {} })
    },
    async head(key) {
      stats.head++
      const hit = objects.get(key)
      return hit ? { size: hit.bytes.length, httpMetadata: hit.httpMetadata } : null
    },
    async get(key) {
      stats.get++
      const hit = objects.get(key)
      if (!hit) return null
      const bytes = hit.bytes
      return {
        size: bytes.length,
        httpMetadata: hit.httpMetadata,
        body: new ReadableStream({
          start(c) {
            c.enqueue(bytes.slice())
            c.close()
          },
        }),
        arrayBuffer: async () => bytes.slice().buffer,
      }
    },
  }
}

function mockCache() {
  const entries = new Map()
  return {
    entries,
    async match(key) {
      const hit = entries.get(key)
      if (!hit) return undefined
      return new Response(hit.bytes.slice(), { headers: hit.headers })
    },
    async put(key, res) {
      const bytes = new Uint8Array(await res.arrayBuffer())
      entries.set(key, { bytes, headers: new Headers(res.headers) })
    },
  }
}

function mockStore() {
  const map = new Map()
  return {
    async get(_env, _ctx, scenario, id) {
      return map.get(`${scenario}/${id}`) ?? null
    },
    async put(_env, scenario, id, value) {
      map.set(`${scenario}/${id}`, value)
    },
  }
}

function makeCtx() {
  const pending = []
  return {
    waitUntil(p) {
      pending.push(Promise.resolve(p))
    },
    async drain() {
      while (pending.length) await Promise.all(pending.splice(0))
    },
  }
}

test('isPublicUrl allows public HTTPS URLs and rejects private/internal/non-HTTPS URLs', () => {
  assert.equal(isPublicUrl(new URL('https://example.com/a.png')), true)
  assert.equal(isPublicUrl(new URL('https://cdn.github.com/u/1.jpg')), true)
  for (const bad of [
    'http://example.com/a.png',
    'https://localhost/a.png',
    'https://sub.localhost/a.png',
    'https://foo.local/a.png',
    'https://metadata.google.internal/a.png',
    'https://127.0.0.1/a.png',
    'https://10.0.0.1/a.png',
    'https://172.16.0.1/a.png',
    'https://192.168.1.1/a.png',
    'https://169.254.169.254/latest/meta-data',
    'https://100.64.0.1/a.png',
    'https://0.0.0.0/a.png',
    'https://[::1]/a.png',
    'https://[fe80::1]/a.png',
    'https://[fc00::1]/a.png',
    'https://[::ffff:127.0.0.1]/a.png',
    'https://2130706433/a.png',
  ]) {
    assert.equal(isPublicUrl(new URL(bad)), false, `expected reject for ${bad}`)
  }
})

test('createImageLoader re-checks allow() on every redirect hop and enforces maxTotalBytes', async () => {
  const png = await readFile(new URL('./fixtures/mandel.png', import.meta.url))
  const seen = []
  const loader = createImageLoader({
    allow: isPublicUrl,
    maxRedirects: 2,
    maxTotalBytes: png.byteLength + 10,
    fetch: async (url) => {
      seen.push(url)
      if (url === 'https://good.test/redir-bad') return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/secret' } })
      if (url === 'https://good.test/redir-ok') return new Response(null, { status: 302, headers: { location: 'https://cdn.test/img.png' } })
      if (url === 'https://good.test/loop1') return new Response(null, { status: 302, headers: { location: 'https://good.test/loop2' } })
      if (url === 'https://good.test/loop2') return new Response(null, { status: 302, headers: { location: 'https://good.test/loop3' } })
      if (url === 'https://good.test/loop3') return new Response(null, { status: 302, headers: { location: 'https://cdn.test/img.png' } })
      return new Response(png, { status: 200 })
    },
  })

  const r1 = await loader.load(['https://good.test/redir-bad'])
  assert.deepEqual(r1.missing, ['https://good.test/redir-bad'])
  assert.ok(!seen.includes('http://169.254.169.254/secret'), 'must never fetch disallowed redirect target')

  const r2 = await loader.load(['https://good.test/redir-ok'])
  assert.deepEqual(r2.missing, [])
  assert.equal(r2.images.get('https://good.test/redir-ok').byteLength, png.byteLength)

  const r3 = await loader.load(['https://good.test/loop1'])
  assert.deepEqual(r3.missing, ['https://good.test/loop1'])

  const r4 = await loader.load(['https://cdn.test/a.png', 'https://cdn.test/b.png'])
  assert.equal(r4.missing.length, 1, 'second image should exceed maxTotalBytes')
})

test('handler: warm() works on cold prefix, fetches images once, and stores MP4 + PNG', async () => {
  const photo = await readFile(new URL('./fixtures/photo.jpg', import.meta.url))
  let imgFetches = 0
  const engine = await createNodeEngine({
    images: {
      fetch: async () => {
        imgFetches++
        return photo
      },
    },
  })
  const r2 = mockR2()
  const cache = mockCache()
  const store = mockStore()
  const handler = createHandlerWith(() => engine, {
    scenarios: [gallery],
    bucket: 'RENDERS',
    store,
    writes: 'public',
    caches: cache,
  })
  const env = { RENDERS: r2 }
  const ctx = makeCtx()

  const res = await handler.fetch(
    new Request('https://og.test/gallery?warm', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Warm test', images: ['https://img.test/one.jpg'] }),
    }),
    env,
    ctx,
  )
  assert.equal(res.status, 201)
  const { id } = await res.json()
  await ctx.drain()

  assert.equal(imgFetches, 1)
  assert.ok([...r2.objects.keys()].some((k) => k.endsWith(`/${id}.mp4`)))
  assert.ok([...r2.objects.keys()].some((k) => k.endsWith(`/${id}.png`)))
  assert.ok([...cache.entries.keys()].some((k) => k.endsWith(`/${id}.mp4`)))
  assert.ok([...cache.entries.keys()].some((k) => k.endsWith(`/${id}.png`)))
})

test('handler: HEAD uses R2.head(), Range/poster R2 hits warm edge cache with content-length + ev.bytes, and ETag/Cache-Control work', async () => {
  const engine = await createNodeEngine()
  const r2 = mockR2()
  const cache = mockCache()
  const store = mockStore()
  const events = []
  const handler = createHandlerWith(() => engine, {
    scenarios: [kinetic],
    bucket: 'RENDERS',
    store,
    secret: 'SECRET',
    signatures: 'off',
    writes: 'public',
    caches: cache,
    onEvent: (ev) => events.push({ ...ev }),
  })
  const env = { RENDERS: r2, SECRET: 'tok' }
  const ctx = makeCtx()

  // Initial miss renders MP4 and also captures & caches PNG.
  const rMiss = await handler.fetch(new Request('https://og.test/kinetic.mp4?words=Hello'), env, ctx)
  assert.equal(rMiss.status, 200)
  assert.equal(rMiss.headers.get('cache-control'), 'no-store')
  const mp4 = new Uint8Array(await rMiss.arrayBuffer())
  await ctx.drain()
  assert.ok(mp4.length > 0)
  const etag = rMiss.headers.get('etag')
  assert.ok(etag && etag.startsWith('"'))

  // Clear edge cache to exercise R2 hit paths.
  cache.entries.clear()
  const getsBeforeHead = r2.stats.get
  const headsBeforeHead = r2.stats.head

  // 1. HEAD on R2 hit uses R2.head() and does not download body.
  const rHead = await handler.fetch(new Request('https://og.test/kinetic.mp4?words=Hello', { method: 'HEAD' }), env, ctx)
  assert.equal(rHead.status, 200)
  assert.equal(Number(rHead.headers.get('content-length')), mp4.length)
  assert.equal(rHead.headers.get('cache-control'), 'public, max-age=31536000, immutable')
  assert.equal(r2.stats.head, headsBeforeHead + 1)
  assert.equal(r2.stats.get, getsBeforeHead)
  assert.equal(events.at(-1).bytes, 0)

  // 2. Range on R2 hit warms edge cache with content-length and sets ev.bytes.
  const rRange = await handler.fetch(new Request('https://og.test/kinetic.mp4?words=Hello', { headers: { range: 'bytes=0-15' } }), env, ctx)
  assert.equal(rRange.status, 206)
  assert.equal((await rRange.arrayBuffer()).byteLength, 16)
  await ctx.drain()
  assert.equal(events.at(-1).cache, 'r2')
  assert.equal(events.at(-1).bytes, 16)
  // Follow-up Range now hits edge cache!
  const rRange2 = await handler.fetch(new Request('https://og.test/kinetic.mp4?words=Hello', { headers: { range: 'bytes=16-31' } }), env, ctx)
  assert.equal(rRange2.status, 206)
  assert.equal(rRange2.headers.get('x-sogv-cache'), 'edge')

  // 3. If-None-Match returns 304 Not Modified.
  const r304 = await handler.fetch(new Request('https://og.test/kinetic.mp4?words=Hello', { headers: { 'if-none-match': etag } }), env, ctx)
  assert.equal(r304.status, 304)
  assert.equal(events.at(-1).bytes, 0)

  // 4. Poster R2 hit warms edge cache and records ev.bytes.
  cache.entries.clear()
  const rPng = await handler.fetch(new Request('https://og.test/kinetic.png?words=Hello'), env, ctx)
  assert.equal(rPng.status, 200)
  const pngBytes = new Uint8Array(await rPng.arrayBuffer())
  await ctx.drain()
  assert.equal(events.at(-1).cache, 'r2')
  assert.equal(events.at(-1).bytes, pngBytes.length)
  assert.ok([...cache.entries.keys()].some((k) => k.endsWith('.png')))

  // 5. Named route uses short mutable Cache-Control.
  const rPut = await handler.fetch(
    new Request('https://og.test/kinetic/hero', {
      method: 'PUT',
      headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
      body: JSON.stringify({ words: 'Hello' }),
    }),
    env,
    ctx,
  )
  assert.equal(rPut.status, 200)
  const rNamed = await handler.fetch(new Request('https://og.test/kinetic/hero.mp4'), env, ctx)
  assert.equal(rNamed.status, 200)
  assert.equal(rNamed.headers.get('cache-control'), 'public, max-age=60, stale-while-revalidate=300')
})

test('handler: concurrent MP4 + Range + PNG misses coalesce into one render, and client cancel does not fail', async () => {
  const realEngine = await createNodeEngine()
  let tailCalls = 0
  let posterCalls = 0
  const spyEngine = {
    ...realEngine,
    get queued() {
      return realEngine.queued
    },
    tail(...args) {
      tailCalls++
      return realEngine.tail(...args)
    },
    poster(...args) {
      posterCalls++
      return realEngine.poster(...args)
    },
  }
  const r2 = mockR2()
  const cache = mockCache()
  const handler = createHandlerWith(() => spyEngine, {
    scenarios: [kinetic],
    bucket: 'RENDERS',
    caches: cache,
  })
  const env = { RENDERS: r2 }
  const ctx = makeCtx()

  // Launch streaming MP4, Range MP4, and PNG concurrently on a cold key.
  const [resStream, resRange, resPng] = await Promise.all([
    handler.fetch(new Request('https://og.test/kinetic.mp4?words=Coalesce'), env, ctx),
    handler.fetch(new Request('https://og.test/kinetic.mp4?words=Coalesce', { headers: { range: 'bytes=0-31' } }), env, ctx),
    handler.fetch(new Request('https://og.test/kinetic.png?words=Coalesce'), env, ctx),
  ])
  const [bStream, bRange, bPng] = await Promise.all([resStream.arrayBuffer(), resRange.arrayBuffer(), resPng.arrayBuffer()])
  await ctx.drain()

  assert.equal(resStream.status, 200)
  assert.equal(resRange.status, 206)
  assert.equal(resPng.status, 200)
  assert.equal(bRange.byteLength, 32)
  assert.ok(bStream.byteLength > 32)
  assert.deepEqual([...new Uint8Array(bPng).subarray(1, 4)], [80, 78, 71])
  assert.equal(tailCalls, 1, 'concurrent MP4 requests should coalesce into 1 tail render')
  assert.equal(posterCalls, 0, 'concurrent PNG request should reuse poster captured by tail render')

  // Client cancelling a live stream mid-flight should not throw and should still populate R2.
  const resCancel = await handler.fetch(new Request('https://og.test/kinetic.mp4?words=Cancelled'), env, ctx)
  await resCancel.body.cancel()
  await ctx.drain()
  const rHit = await handler.fetch(new Request('https://og.test/kinetic.mp4?words=Cancelled', { method: 'HEAD' }), env, ctx)
  assert.equal(rHit.headers.get('x-sogv-cache'), 'edge')
})
