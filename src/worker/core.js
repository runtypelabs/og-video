// Core Worker handler logic, parameterized by getEngine() so Worker entrypoints bundle static
// wasm/font imports while Node tests can drive the exact same handler with createNodeEngine().
import { ENGINE_VERSION, DEFAULT_SCALE, concat } from '../engine/engine.js'
import { readPrefix } from '../engine/encode.js'
import { validate, ParamError } from '../schema.js'
import { rawParams, contentId, verify, sign, hash, canonical, pack } from '../params.js'
import { sharePage } from './page.js'
import { isName } from './store.js'

const yieldToNetwork = () => new Promise((r) => setTimeout(r, 0))

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-expose-headers': 'content-length, content-range, etag, server-timing, x-sogv-cache, x-sogv-id, x-sogv-duration',
}

function deferred() {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function etagMatches(header, etag) {
  if (!header) return false
  const clean = etag.replace(/^W\//, '')
  return header.split(',').some((t) => {
    const v = t.trim()
    return v === '*' || v.replace(/^W\//, '') === clean
  })
}

/**
 * @param {(options: any) => any} createEngineFn
 * @param {import('../../types/worker.js').HandlerOptions & { caches?: Cache }} options
 */
export function createHandlerWith(createEngineFn, options) {
  const scenarios = new Map(options.scenarios.map((s) => [s.id, s]))
  const o = {
    siteName: undefined,
    signatures: options.secret ? 'required' : 'off',
    writes: 'token',
    edgeCache: true,
    prefixMemory: 32,
    tailsAtFullRate: 3,
    ...options,
  }
  if (o.signatures === 'required' && !o.secret) throw new Error('signatures: "required" needs a secret binding name')
  const basePath = normalizeBase(o.basePath)
  const R2 = o.bucket
  const prefixes = new Map()
  const inflightVideos = new Map()
  const inflightPosters = new Map()

  const getEngine = () => createEngineFn(o)
  const cacheStore = () => o.caches ?? (typeof caches !== 'undefined' ? caches.default : null)

  const secretOf = (env) => {
    const s = o.secret && env[o.secret]
    if (o.secret && !s) throw new HttpError(500, `missing secret ${o.secret}`)
    return s
  }

  // ---------------------------------------------------------------- params

  async function resolve(request, env, ctx, scenario, id) {
    const url = new URL(request.url)
    if (id) {
      if (!o.store) throw new HttpError(404, 'stored params are not enabled')
      const stored = await o.store.get(env, ctx, scenario.id, id, { mutable: isName(id) })
      if (!stored) throw new HttpError(404, `no ${scenario.id} with id ${id}`)
      return { params: stored.params, cid: stored.cid, source: isName(id) ? 'named' : 'stored', id }
    }
    const params = await validate(
      scenario.params,
      await rawParams(url, scenario.params).catch((e) => {
        throw new ParamError(e.message)
      }),
    )
    if (o.signatures === 'required' && !(await verify(secretOf(env), scenario.id, params, url.searchParams.get('sig'))))
      throw new HttpError(403, 'missing or invalid sig (see videoUrl() to sign params)')
    return { params, cid: await contentId(scenario.id, params), source: 'inline' }
  }

  // Renders at another scale are different bytes, so their cache keys say so.
  const VERSION = o.scale != null && o.scale !== DEFAULT_SCALE ? `${ENGINE_VERSION}@${o.scale}` : ENGINE_VERSION
  const renderKey = (scenario, cid) => `${VERSION}/${scenario.id}/${scenario.version}/${cid}`
  const cacheUrl = (key, ext) => `https://streaming-og-video.internal/${key}.${ext}`
  const etagOf = (scenario, cid) => `"${VERSION}-${scenario.version}-${cid}"`
  const posterFrameOf = (scenario) => (scenario.poster === 'last' ? scenario.video.frames - 1 : scenario.poster)

  async function edgeLookup(key, ext) {
    if (!o.edgeCache) return null
    const cache = cacheStore()
    if (!cache) return null
    const hit = await cache.match(cacheUrl(key, ext))
    if (!hit) return null
    const cl = hit.headers.get('content-length')
    return {
      cache: 'edge',
      bytes: () => hit.arrayBuffer().then((b) => new Uint8Array(b)),
      body: hit.body,
      size: cl != null ? Number(cl) : null,
    }
  }

  async function r2Head(env, key, ext) {
    if (!R2) return null
    const obj = await env[R2].head(`renders/${key}.${ext}`)
    return obj && { cache: 'r2', size: obj.size, body: null }
  }

  async function r2Lookup(env, key, ext) {
    if (!R2) return null
    const obj = await env[R2].get(`renders/${key}.${ext}`)
    return obj && { cache: 'r2', obj, bytes: () => obj.arrayBuffer().then((b) => new Uint8Array(b)), body: obj.body, size: obj.size }
  }

  const lookup = async (env, key, ext, headOnly = false) =>
    (await edgeLookup(key, ext)) ?? (headOnly ? await r2Head(env, key, ext) : await r2Lookup(env, key, ext))

  const putEdge = (key, ext, body, type, size) => {
    const cache = cacheStore()
    if (!cache) return Promise.resolve()
    const headers = { 'content-type': type, 'cache-control': 'public, max-age=31536000, immutable' }
    const len = size ?? (body instanceof Uint8Array ? body.byteLength : undefined)
    if (len != null) headers['content-length'] = String(len)
    return cache.put(cacheUrl(key, ext), new Response(body, { headers }))
  }

  async function store(env, key, ext, bytes, type) {
    await Promise.all([
      R2 && env[R2].put(`renders/${key}.${ext}`, bytes, { httpMetadata: { contentType: type } }),
      o.edgeCache && putEdge(key, ext, bytes, type, bytes.length),
    ])
  }

  async function limited(request, env) {
    if (!o.rateLimit) return false
    const ip = request.headers.get('cf-connecting-ip') ?? 'unknown'
    const { success } = await env[o.rateLimit].limit({ key: ip })
    return !success
  }

  /**
   * The scenario's prefix for these params: memory, then R2, then encoded now (and stored, unless
   * an image it needs could not be fetched).
   */
  function getPrefix(env, ctx, scenario, params, assets) {
    const pkey = scenario.prefix.key(params)
    const id = `${VERSION}/${scenario.id}/${scenario.version}/${pkey}`
    let entry = prefixes.get(id)
    if (entry) {
      prefixes.delete(id)
      prefixes.set(id, entry) // least recently used goes first
      return entry.then((prefix) => ({ ...prefix, source: 'memory' }))
    }
    entry = (async () => {
      const r2Key = `prefixes/${VERSION}/${scenario.id}/${scenario.version}/${await hash(pkey)}.mp4`
      const obj = R2 && (await env[R2].get(r2Key))
      if (obj) {
        const bytes = new Uint8Array(await obj.arrayBuffer())
        return { bytes, frames: scenario.prefix.frames, ...readPrefix(bytes), source: 'r2' }
      }
      const a = await assets
      const built = await getEngine().prefix(scenario, params, { assets: a })
      if (a.missing.length) {
        prefixes.delete(id)
        return { ...built, source: 'built' }
      }
      if (R2) ctx.waitUntil(env[R2].put(r2Key, built.bytes, { httpMetadata: { contentType: 'video/mp4' } }))
      return { ...built, source: 'built' }
    })()
    entry.catch(() => prefixes.delete(id))
    prefixes.set(id, entry)
    while (prefixes.size > o.prefixMemory) prefixes.delete(prefixes.keys().next().value)
    return entry
  }

  // ---------------------------------------------------------------- responses

  function cacheHeader(input, cache, isMedia) {
    if (cache === 'miss') return 'no-store'
    if (options.cacheControl !== undefined) return options.cacheControl
    if (input.source === 'named') return 'public, max-age=60, stale-while-revalidate=300'
    return isMedia ? 'public, max-age=31536000, immutable' : 'public, max-age=3600'
  }

  function mediaHeaders(scenario, type, input, cache, extra = {}) {
    return {
      'content-type': type,
      'accept-ranges': 'bytes',
      'cache-control': cacheHeader(input, cache, true),
      etag: etagOf(scenario, input.cid),
      'content-disposition': `inline; filename="${scenario.id}.${type === 'video/mp4' ? 'mp4' : 'png'}"`,
      'x-sogv-cache': cache,
      'x-sogv-id': input.cid,
      'x-sogv-duration': String(scenario.video.frames / scenario.video.fps),
      ...CORS,
      ...extra,
    }
  }

  /** A single `bytes=` range of `size` bytes, or null for the whole file (no header, `bytes=0-`). */
  function parseRange(header, size) {
    const m = header?.match(/^bytes=(\d*)-(\d*)$/)
    if (!m || (m[1] === '' && m[2] === '') || (m[1] === '0' && m[2] === '')) return null
    let start
    let end
    if (m[1] === '') {
      start = Math.max(0, size - Number(m[2]))
      end = size - 1
    } else {
      start = Number(m[1])
      end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
    }
    return start > end || start >= size ? 'unsatisfiable' : { start, end }
  }

  function sliceResponse(bytes, request, headers) {
    const range = parseRange(request.headers.get('range'), bytes.length)
    if (range === 'unsatisfiable') return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${bytes.length}` } })
    const head = request.method === 'HEAD'
    if (!range) return new Response(head ? null : bytes, { headers: { ...headers, 'content-length': String(bytes.length) } })
    const part = bytes.subarray(range.start, range.end + 1)
    return new Response(head ? null : part, {
      status: 206,
      headers: { ...headers, 'content-length': String(part.length), 'content-range': `bytes ${range.start}-${range.end}/${bytes.length}` },
    })
  }

  async function serveHit(request, ctx, key, ext, type, hit, headers, ev) {
    if (etagMatches(request.headers.get('if-none-match'), headers.etag)) {
      hit.body?.cancel?.().catch(() => {})
      ev.bytes = 0
      const h = {
        etag: headers.etag,
        'cache-control': headers['cache-control'],
        'x-sogv-cache': headers['x-sogv-cache'],
        'x-sogv-id': headers['x-sogv-id'],
        ...CORS,
      }
      if (headers['server-timing']) h['server-timing'] = headers['server-timing']
      return new Response(null, { status: 304, headers: h })
    }
    if (request.method === 'HEAD' && hit.size != null) {
      hit.body?.cancel?.().catch(() => {})
      ev.bytes = 0
      const range = parseRange(request.headers.get('range'), hit.size)
      if (range === 'unsatisfiable') return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${hit.size}` } })
      if (range) {
        return new Response(null, {
          status: 206,
          headers: { ...headers, 'content-length': String(range.end - range.start + 1), 'content-range': `bytes ${range.start}-${range.end}/${hit.size}` },
        })
      }
      return new Response(null, { headers: { ...headers, 'content-length': String(hit.size) } })
    }
    const wantsRange = parseRange(request.headers.get('range'), Infinity) !== null || request.method === 'HEAD'
    if (wantsRange || hit.size == null) {
      const b = await hit.bytes()
      if (hit.cache === 'r2' && o.edgeCache) ctx.waitUntil(putEdge(key, ext, b, type, b.length).catch(() => {}))
      const res = sliceResponse(b, request, headers)
      ev.bytes = request.method === 'HEAD' ? 0 : Number(res.headers.get('content-length') ?? 0)
      return res
    }
    ev.bytes = hit.size
    if (hit.cache === 'r2' && o.edgeCache) {
      const [a, b] = hit.body.tee()
      ctx.waitUntil(putEdge(key, ext, b, type, hit.size).catch(() => {}))
      return new Response(a, { headers: { ...headers, 'content-length': String(hit.size) } })
    }
    return new Response(hit.body, { headers: { ...headers, 'content-length': String(hit.size) } })
  }

  async function video(request, env, ctx, scenario, input, ev) {
    const key = renderKey(scenario, input.cid)
    const headOnly = request.method === 'HEAD'
    const wantsRange = parseRange(request.headers.get('range'), Infinity) !== null || headOnly
    // Server-Timing: Date.now() only advances across I/O in Workers, which is what these measure.
    const timing = []
    const timed = async (name, promise) => {
      const t0 = Date.now()
      try {
        return await promise
      } finally {
        timing.push(`${name};dur=${Date.now() - t0}`)
      }
    }
    let hit = await timed('edge', edgeLookup(key, 'mp4'))
    let prefixPromise = null
    let assets = null
    if (!hit) {
      if (headOnly) {
        hit = await timed('r2', r2Head(env, key, 'mp4'))
      } else {
        // On an R2 miss the prefix (and any images) are needed next, so fetch them all at once.
        assets = getEngine().assets(scenario, input.params)
        assets.catch(() => {})
        prefixPromise = getPrefix(env, ctx, scenario, input.params, assets)
        prefixPromise.catch(() => {})
        hit = await timed('r2', r2Lookup(env, key, 'mp4'))
      }
    }
    if (hit) {
      ev.cache = hit.cache
      const headers = mediaHeaders(scenario, 'video/mp4', input, hit.cache, { 'server-timing': timing.join(', ') })
      return serveHit(request, ctx, key, 'mp4', 'video/mp4', hit, headers, ev)
    }
    ev.cache = 'miss'

    // Singleflight: if an identical render is already running in this isolate, share its bytes
    // instead of queuing a duplicate render that could push the isolate into frame-skipping.
    const pending = inflightVideos.get(key)
    if (pending) {
      const joined = await timed('coalesce', pending)
      if (joined) {
        const headers = mediaHeaders(scenario, 'video/mp4', input, 'miss', { 'server-timing': timing.join(', ') })
        const res = sliceResponse(joined.bytes, request, headers)
        ev.bytes = headOnly ? 0 : Number(res.headers.get('content-length') ?? 0)
        return res
      }
    }

    if (await timed('limit', limited(request, env))) throw new HttpError(429, 'too many renders from this address; try again in a minute')
    const eng = getEngine()
    assets ??= eng.assets(scenario, input.params)
    prefixPromise ??= getPrefix(env, ctx, scenario, input.params, assets)

    const videoDef = deferred()
    inflightVideos.set(key, videoDef.promise)
    const posterInTail = posterFrameOf(scenario) >= scenario.prefix.frames
    const posterDef = posterInTail && !inflightPosters.has(key) ? deferred() : null
    if (posterDef) inflightPosters.set(key, posterDef.promise)
    const releaseInflight = () => {
      if (inflightVideos.get(key) === videoDef.promise) inflightVideos.delete(key)
      if (posterDef && inflightPosters.get(key) === posterDef.promise) inflightPosters.delete(key)
    }

    let prefix
    let a
    try {
      prefix = await timed('prefix', prefixPromise)
      ev.prefix = prefix.source
      a = await assets
    } catch (error) {
      videoDef.resolve(null)
      posterDef?.resolve(null)
      releaseInflight()
      throw error
    }
    // A render missing an image is served but never stored; the next request tries again.
    const complete = a.missing.length === 0
    if (!complete) ev.missingImages = a.missing.length
    const headers = mediaHeaders(scenario, 'video/mp4', input, 'miss', { 'server-timing': [...timing, `prefix-source;desc=${prefix.source}`].join(', ') })

    if (wantsRange) {
      // Safari probes with `bytes=0-1`, needs the total size, then fetches ranges: render the
      // whole file (every frame, so the bytes match any other render), store it, slice it.
      try {
        const parts = [prefix.bytes]
        const r = await eng.tail(scenario, input.params, prefix, {
          write: (b) => parts.push(b),
          assets: a,
          capturePoster: Boolean(posterDef || complete),
        })
        const bytes = concat(parts)
        ev.frames = r.encoded
        videoDef.resolve({ bytes, complete })
        posterDef?.resolve(r.poster ? { bytes: r.poster, complete } : null)
        if (complete) {
          ctx.waitUntil(
            Promise.all([
              store(env, key, 'mp4', bytes, 'video/mp4'),
              r.poster && store(env, key, 'png', r.poster, 'image/png'),
            ]).catch(() => {}),
          )
        }
        const res = sliceResponse(bytes, request, headers)
        ev.bytes = headOnly ? 0 : Number(res.headers.get('content-length') ?? 0)
        return res
      } catch (error) {
        videoDef.resolve(null)
        posterDef?.resolve(null)
        throw error
      } finally {
        releaseInflight()
      }
    }

    const { readable, writable } = new TransformStream()
    const writer = writable.getWriter()
    let clientGone = false
    const send = (chunk) => {
      if (clientGone) return
      writer.write(chunk).catch(() => {
        clientGone = true
      })
    }
    const parts = [prefix.bytes]
    // Before any further await: the opening is on the wire while the tail waits its turn.
    send(prefix.bytes)
    let degraded = false
    ev.queued = eng.queued + 1
    // Yield once first: the tail's setup (instantiating the engine, parsing fonts, rasterizing) is
    // synchronous CPU, and the runtime only flushes the headers and the prefix when it gets the
    // event loop back.
    const done = yieldToNetwork()
      .then(() =>
        eng.tail(scenario, input.params, prefix, {
          write: (b) => {
            parts.push(b)
            send(b)
          },
          frameStep: () => {
            const step = eng.frameStep()
            if (step > 1) degraded = true
            return step
          },
          yieldToNetwork,
          assets: a,
          capturePoster: Boolean(posterDef || complete),
        }),
      )
      .then(async (r) => {
        if (!clientGone) writer.close().catch(() => {})
        ev.frames = r.encoded
        ev.degraded = degraded
        const bytes = concat(parts)
        ev.bytes = bytes.length
        // A degraded render skipped frames; never store or share it, the next request renders in full.
        if (!degraded) {
          videoDef.resolve({ bytes, complete })
          posterDef?.resolve(r.poster ? { bytes: r.poster, complete } : null)
          if (complete) {
            await Promise.all([
              store(env, key, 'mp4', bytes, 'video/mp4'),
              r.poster && store(env, key, 'png', r.poster, 'image/png'),
            ])
          }
        } else {
          videoDef.resolve(null)
          posterDef?.resolve(null)
        }
      })
      .catch(async (error) => {
        ev.error = String(error?.message ?? error)
        videoDef.resolve(null)
        posterDef?.resolve(null)
        if (!clientGone) await writer.abort(error).catch(() => {})
      })
      .finally(() => {
        releaseInflight()
        emit(env, ctx, ev, request)
      })
    ev.deferred = true
    ctx.waitUntil(done)
    return new Response(readable, { headers })
  }

  async function poster(request, env, ctx, scenario, input, ev) {
    const key = renderKey(scenario, input.cid)
    const headOnly = request.method === 'HEAD'
    const hit = await lookup(env, key, 'png', headOnly)
    ev.cache = hit ? hit.cache : 'miss'
    const headers = mediaHeaders(scenario, 'image/png', input, ev.cache)
    if (hit) return serveHit(request, ctx, key, 'png', 'image/png', hit, headers, ev)

    const pending = inflightPosters.get(key)
    if (pending) {
      const joined = await pending
      if (joined) {
        const res = sliceResponse(joined.bytes, request, headers)
        ev.bytes = headOnly ? 0 : Number(res.headers.get('content-length') ?? 0)
        return res
      }
    }

    if (await limited(request, env)) throw new HttpError(429, 'too many renders from this address; try again in a minute')
    const posterDef = deferred()
    inflightPosters.set(key, posterDef.promise)
    try {
      const a = await getEngine().assets(scenario, input.params)
      const complete = a.missing.length === 0
      if (!complete) ev.missingImages = a.missing.length
      const png = await getEngine().poster(scenario, input.params, undefined, { assets: a })
      posterDef.resolve({ bytes: png, complete })
      if (complete) ctx.waitUntil(store(env, key, 'png', png, 'image/png').catch(() => {}))
      const res = sliceResponse(png, request, headers)
      ev.bytes = headOnly ? 0 : Number(res.headers.get('content-length') ?? 0)
      return res
    } catch (error) {
      posterDef.resolve(null)
      throw error
    } finally {
      if (inflightPosters.get(key) === posterDef.promise) inflightPosters.delete(key)
    }
  }

  async function links(request, env, scenario, input) {
    const origin = new URL(request.url).origin
    const base = `${origin}${basePath}/${scenario.id}`
    if (input.id) return { page: `${base}/${input.id}`, video: `${base}/${input.id}.mp4`, image: `${base}/${input.id}.png` }
    const search = new URL(request.url).search
    return { page: `${base}${search}`, video: `${base}.mp4${search}`, image: `${base}.png${search}` }
  }

  async function page(request, env, ctx, scenario, input) {
    const l = await links(request, env, scenario, input)
    const meta = scenario.meta(input.params) ?? {}
    const html = (o.page ?? sharePage)({ ...l, ...meta, ...getEngine().size(scenario), siteName: o.siteName, scenario, params: input.params })
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': cacheHeader(input, 'hit', false), ...CORS } })
  }

  async function write(request, env, ctx, scenario, name, ev) {
    if (!o.store) throw new HttpError(404, 'stored params are not enabled')
    const auth = request.headers.get('authorization')
    const tokenOk = o.secret && auth === `Bearer ${secretOf(env)}`
    if (name || o.writes !== 'public') {
      if (!tokenOk) throw new HttpError(401, 'a bearer token is required')
    } else if (!tokenOk && (await limited(request, env))) throw new HttpError(429, 'too many writes from this address')
    const text = await request.text()
    if (text.length > 64 * 1024) throw new HttpError(413, 'params are limited to 64 KB')
    let body
    try {
      body = JSON.parse(text)
    } catch {
      throw new ParamError('the body must be JSON params')
    }
    const params = await validate(scenario.params, body)
    const cid = await contentId(scenario.id, params)
    if (name && !isName(name)) throw new HttpError(400, 'a name is 1-64 of a-z 0-9 . _ - and not 22 characters long')
    const id = name ?? cid
    await o.store.put(env, scenario.id, id, { params, cid })
    ev.bytes = text.length
    const input = { params, cid, id, source: name ? 'named' : 'stored' }
    if (new URL(request.url).searchParams.has('warm')) ctx.waitUntil(warm(env, ctx, scenario, input).catch(() => {}))
    return json({ id, cid, ...(await links(request, env, scenario, input)) }, name ? 200 : 201)
  }

  /** Renders and stores a video (and its poster) ahead of the first viewer. */
  async function warm(env, ctx, scenario, input) {
    const key = renderKey(scenario, input.cid)
    const existing = await lookup(env, key, 'mp4', true)
    if (existing) {
      existing.body?.cancel?.().catch(() => {})
      return
    }
    const eng = getEngine()
    const a = await eng.assets(scenario, input.params)
    if (a.missing.length) return
    const prefix = await getPrefix(env, ctx, scenario, input.params, Promise.resolve(a))
    const parts = [prefix.bytes]
    const r = await eng.tail(scenario, input.params, prefix, { write: (b) => parts.push(b), assets: a, capturePoster: true })
    const mp4 = concat(parts)
    const png = r.poster ?? (await eng.poster(scenario, input.params, undefined, { assets: a }))
    await Promise.all([store(env, key, 'mp4', mp4, 'video/mp4'), store(env, key, 'png', png, 'image/png')])
  }

  function emit(env, ctx, ev, request) {
    if (!o.onEvent) return
    ev.ms = Date.now() - ev.start
    try {
      const r = o.onEvent(ev, { request, env, ctx })
      if (r && typeof r.then === 'function') ctx.waitUntil(r.catch(() => {}))
    } catch {}
  }

  const json = (value, status = 200) =>
    new Response(JSON.stringify(value, null, 2), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...CORS } })

  // ---------------------------------------------------------------- routing

  const ROUTE = /^\/([a-z0-9][a-z0-9-]*)(?:\/([A-Za-z0-9_-][A-Za-z0-9._-]*?))?(?:\.(mp4|png|json))?$/

  async function fetch(request, env, ctx) {
    const url = new URL(request.url)
    const method = request.method
    if (method === 'OPTIONS')
      return new Response(null, { headers: { ...CORS, 'access-control-allow-methods': 'GET, HEAD, POST, PUT, OPTIONS', 'access-control-allow-headers': 'authorization, content-type, range, if-none-match' } })
    if (url.pathname === '/' && o.home) return o.home(request, env, ctx)
    let path = url.pathname
    if (basePath && (path === basePath || path.startsWith(`${basePath}/`))) path = path.slice(basePath.length) || '/'
    else if (basePath && !o.legacyPaths && path !== '/') path = null
    if (path === '/') {
      const root = `${url.origin}${basePath}`
      return json({ scenarios: [...scenarios.keys()].map((id) => ({ id, video: `${root}/${id}.mp4`, page: `${root}/${id}` })) })
    }

    const m = path?.match(ROUTE)
    const scenario = m && scenarios.get(m[1])
    if (!scenario) return o.notFound ? o.notFound(request, env, ctx) : json({ error: 'not found' }, 404)
    const [, , id, ext] = m
    const ev = { type: ext === 'mp4' ? 'video' : ext === 'png' ? 'poster' : ext === 'json' ? 'json' : 'page', scenario: scenario.id, method, status: 200, start: Date.now(), range: request.headers.has('range') }
    try {
      let res
      if (method === 'POST' && !id && !ext) {
        ev.type = 'write'
        res = await write(request, env, ctx, scenario, null, ev)
      } else if (method === 'PUT' && id && !ext) {
        ev.type = 'write'
        res = await write(request, env, ctx, scenario, id, ev)
      } else if (method === 'GET' || method === 'HEAD') {
        const input = await resolve(request, env, ctx, scenario, id)
        ev.source = input.source
        ev.cid = input.cid
        if (ext === 'mp4') res = await video(request, env, ctx, scenario, input, ev)
        else if (ext === 'png') res = await poster(request, env, ctx, scenario, input, ev)
        else if (ext === 'json') {
          const secret = o.signatures === 'required' ? secretOf(env) : null
          res = json({
            scenario: scenario.id,
            version: scenario.version,
            cid: input.cid,
            params: input.params,
            canonical: canonical(input.params),
            ...(await links(request, env, scenario, input)),
            packed: input.id ? undefined : `${url.origin}${basePath}/${scenario.id}.mp4?s=${await pack(input.params)}${secret ? `&sig=${await sign(secret, scenario.id, input.params)}` : ''}`,
          })
        } else res = await page(request, env, ctx, scenario, input)
      } else res = json({ error: 'method not allowed' }, 405)
      ev.status = res.status
      return res
    } catch (error) {
      const status = error instanceof ParamError ? 400 : error instanceof HttpError ? error.status : 500
      ev.status = status
      ev.error = String(error?.message ?? error)
      if (status === 500) console.error(error)
      return json({ error: ev.error }, status)
    } finally {
      if (!ev.deferred) emit(env, ctx, ev, request)
    }
  }

  return { fetch }
}

/**
 * The URL of a scenario's video for `params`: plain query parameters when they are short and
 * flat, the packed `s=` form otherwise, signed when a secret is given.
 * @returns {Promise<{ video: string, image: string, page: string }>}
 */
export async function videoUrl(origin, scenario, params, { secret, basePath } = {}) {
  const valid = await validate(scenario.params, params)
  const flat = Object.values(valid).every((v) => typeof v !== 'object')
  const q = new URLSearchParams()
  if (flat) for (const [k, v] of Object.entries(valid)) q.set(k, String(v))
  if (!flat || q.toString().length > 600) {
    for (const k of [...q.keys()]) q.delete(k)
    q.set('s', await pack(valid))
  }
  if (secret) q.set('sig', await sign(secret, scenario.id, valid))
  const base = `${origin.replace(/\/$/, '')}${normalizeBase(basePath)}/${scenario.id}`
  return { video: `${base}.mp4?${q}`, image: `${base}.png?${q}`, page: `${base}?${q}` }
}

/** '' or '/segment[/segment]' with no trailing slash. */
export function normalizeBase(path) {
  if (!path || path === '/') return ''
  const p = `/${path.replace(/^\/+|\/+$/g, '')}`
  if (!/^(\/[A-Za-z0-9._-]+)+$/.test(p)) throw new Error(`basePath must look like '/v1', got ${path}`)
  return p
}
