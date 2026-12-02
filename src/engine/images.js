// Image params: fetched before a render takes the engine, bounded in size and count, and cached
// per isolate twice over: the encoded bytes by URL, and each decoded, fitted sprite by URL and
// box (a render runs setup twice, for the prefix and the tail, and repeat renders reuse them).
//
// A fetch that fails leaves the image missing: ctx.image() returns null, the scene draws without
// it, and the render reports it so the caller does not cache a video with a hole in it.

/** A byte-budgeted LRU map. */
export class Lru {
  constructor(maxBytes, size = (v) => v.byteLength ?? v.px?.byteLength ?? 0) {
    this.max = maxBytes
    this.size = size
    this.bytes = 0
    this.map = new Map()
  }
  get(key) {
    const v = this.map.get(key)
    if (v !== undefined) {
      this.map.delete(key)
      this.map.set(key, v)
    }
    return v
  }
  set(key, value) {
    const n = this.size(value)
    if (n > this.max) return
    if (this.map.has(key)) this.bytes -= this.size(this.map.get(key))
    this.map.delete(key)
    this.map.set(key, value)
    this.bytes += n
    for (const [k, v] of this.map) {
      if (this.bytes <= this.max) break
      this.map.delete(k)
      this.bytes -= this.size(v)
    }
  }
}

function fromDataUri(uri) {
  const b64 = uri.slice(uri.indexOf(',') + 1)
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** Reads a response body, failing as soon as it passes `max` bytes. */
async function readCapped(res, max) {
  const declared = Number(res.headers.get('content-length'))
  if (declared > max) throw new Error(`image larger than ${max} bytes`)
  const reader = res.body.getReader()
  const parts = []
  let n = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    n += value.byteLength
    if (n > max) {
      await reader.cancel().catch(() => {})
      throw new Error(`image larger than ${max} bytes`)
    }
    parts.push(value)
  }
  const out = new Uint8Array(n)
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.byteLength
  }
  return out
}

/**
 * True when `url` is a public HTTPS URL: rejects non-https schemes, loopback, RFC1918/ULA/link-local
 * addresses, and internal hostnames. Useful as `images.allow` on public deployments.
 */
export function isPublicUrl(url) {
  if (!(url instanceof URL)) return false
  if (url.protocol !== 'https:') return false
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return false
  // IPv6 literals: reject loopback, unspecified, ULA (fc00::/7), link-local (fe80::/10), IPv4-mapped.
  if (host.includes(':')) {
    if (host === '::1' || host === '::' || host.startsWith('::ffff:')) return false
    const first = parseInt(host.split(':')[0] || '0', 16)
    if (Number.isNaN(first)) return false
    if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80) return false
    return true
  }
  // Numeric / dotted IPv4 literals (reject single-integer, octal/hex, and private/reserved ranges).
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return false
  const ipv4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/)
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])]
    if (a === 0 || a === 10 || a === 127) return false
    if (a === 169 && b === 254) return false
    if (a === 172 && b >= 16 && b <= 31) return false
    if (a === 192 && b === 168) return false
    if (a === 100 && b >= 64 && b <= 127) return false
    if (a >= 224) return false
    return true
  }
  return host.includes('.')
}

/**
 * @typedef {{
 *   fetch?: (url: string) => Promise<Response | Uint8Array | ArrayBuffer>,
 *   allow?: (url: URL) => boolean,
 *   maxBytes?: number, maxTotalBytes?: number, maxImages?: number, maxRedirects?: number, timeout?: number, cacheBytes?: number,
 * }} ImageLoaderOptions
 */

/** @param {ImageLoaderOptions} [options] */
export function createImageLoader(options = {}) {
  const {
    allow = () => true,
    maxBytes = 5 << 20,
    maxTotalBytes = 16 << 20,
    maxImages = 24,
    maxRedirects = 3,
    timeout = 8000,
    cacheBytes = 16 << 20,
  } = options
  const fetcher =
    options.fetch ??
    ((url) =>
      fetch(url, {
        headers: { accept: 'image/webp,image/png,image/jpeg;q=0.9' },
        redirect: 'manual',
        signal: AbortSignal.timeout(timeout),
        // Workers: keep fetched images in the zone's cache for a day. Ignored elsewhere.
        cf: { cacheTtl: 86400, cacheEverything: true },
      }))
  const bytes = new Lru(cacheBytes)
  const decoded = new Lru(cacheBytes)
  const inflight = new Map()

  async function fetchFollowing(url) {
    let current = url
    for (let hop = 0; ; hop++) {
      const parsed = new URL(current)
      if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !allow(parsed))
        throw new Error('image host not allowed')
      const res = await fetcher(current)
      if (res instanceof Uint8Array) return res
      if (res instanceof ArrayBuffer) return new Uint8Array(res)
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers?.get('location')
        res.body?.cancel?.().catch(() => {})
        if (!location) throw new Error(`image fetch failed: ${res.status}`)
        if (hop >= maxRedirects) throw new Error('too many image redirects')
        current = new URL(location, parsed).href
        continue
      }
      if (!res.ok) {
        res.body?.cancel?.().catch(() => {})
        throw new Error(`image fetch failed: ${res.status}`)
      }
      return readCapped(res, maxBytes)
    }
  }

  async function one(url) {
    const hit = bytes.get(url)
    if (hit) return hit
    if (url.startsWith('data:')) {
      const b = fromDataUri(url)
      if (b.byteLength > maxBytes) throw new Error(`image larger than ${maxBytes} bytes`)
      return b
    }
    if (!allow(new URL(url))) throw new Error('image host not allowed')
    let p = inflight.get(url)
    if (!p) {
      p = (async () => {
        const b = await fetchFollowing(url)
        if (b.byteLength > maxBytes) throw new Error(`image larger than ${maxBytes} bytes`)
        bytes.set(url, b)
        return b
      })()
      inflight.set(url, p)
      p.finally(() => inflight.delete(url)).catch(() => {})
    }
    return p
  }

  return {
    decoded,
    /**
     * Fetches `urls` (deduplicated, at most maxImages and maxTotalBytes; the rest count as missing).
     * @returns {Promise<{ images: Map<string, Uint8Array | null>, missing: string[] }>}
     */
    async load(urls) {
      const unique = [...new Set(urls.filter(Boolean))]
      const images = new Map()
      const missing = []
      const fetched = new Map()
      await Promise.all(
        unique.map(async (url, i) => {
          if (i >= maxImages) {
            fetched.set(url, null)
            return
          }
          try {
            fetched.set(url, await one(url))
          } catch {
            fetched.set(url, null)
          }
        }),
      )
      let total = 0
      for (const url of unique) {
        const b = fetched.get(url)
        if (b && total + b.byteLength <= maxTotalBytes) {
          total += b.byteLength
          images.set(url, b)
        } else {
          images.set(url, null)
          missing.push(url)
        }
      }
      return { images, missing }
    },
  }
}
