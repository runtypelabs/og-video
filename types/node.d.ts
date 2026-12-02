import type { Scenario, FontSource } from './index.js'

export interface Prefix {
  bytes: Uint8Array
  frames: number
  avcC: Uint8Array
  timescale: number
  trackId: number
  nextSeq: number
}

export interface ImageOptions {
  /** Fetches an image URL (default: global fetch with a timeout; on Workers, cached for a day). */
  fetch?(url: string): Promise<Response | Uint8Array | ArrayBuffer>
  /** Hosts to allow; return false to refuse a URL (re-checked on every redirect hop). Default: any http(s). */
  allow?(url: URL): boolean
  /** Largest image accepted, in bytes. Default 5 MB. */
  maxBytes?: number
  /** Largest combined image payload per render, in bytes. Default 16 MB. */
  maxTotalBytes?: number
  /** Most images per render; more count as missing. Default 24. */
  maxImages?: number
  /** Most HTTP redirect hops followed per image. Default 3. */
  maxRedirects?: number
  /** Fetch timeout in ms. Default 8000. */
  timeout?: number
  /** Per-isolate cache budgets (encoded bytes, and decoded sprites), each. Default 16 MB. */
  cacheBytes?: number
}

/** Fetched image params for one render; `missing` failed (do not cache such a render). */
export interface Assets {
  images: Map<string, Uint8Array | null>
  missing: string[]
}

export interface Engine {
  /** Output pixels per scenario pixel. */
  readonly scale: number
  /** The output size of a scenario's videos and posters at this engine's scale. */
  size(scenario: Scenario): { width: number; height: number }
  exclusive<T>(job: (instances: { compositor: any; encoder: any }) => Promise<T>): Promise<T>
  frameStep(): number
  readonly queued: number
  /** Fetches the images a render needs (p.image params and scenario.images()). */
  assets(scenario: Scenario, params: any): Promise<Assets>
  prefix(scenario: Scenario, params: any, opts?: { assets?: Assets }): Promise<Prefix>
  tail(scenario: Scenario, params: any, prefix: Prefix, opts: { write(bytes: Uint8Array): void; frameStep?: () => number; yieldToNetwork?: () => Promise<void>; assets?: Assets; capturePoster?: boolean }): Promise<{ encoded: number; skipped: number; poster?: Uint8Array | null }>
  file(scenario: Scenario, params: any, prefix?: Prefix, opts?: { assets?: Assets }): Promise<Uint8Array>
  poster(scenario: Scenario, params: any, frame?: number, opts?: { assets?: Assets }): Promise<Uint8Array>
  frames(scenario: Scenario, params: any, onFrame: (i: number, rgba: Uint8Array) => void | Promise<void>, opts?: { from?: number; to?: number; assets?: Assets }): Promise<number>
}

export function createNodeEngine(options?: { tailsAtFullRate?: number; images?: ImageOptions; scale?: number }): Promise<Engine>
export function createEngine(options: {
  modules: { ogfx: WebAssembly.Module; x264: WebAssembly.Module }
  fonts: Record<string, FontSource>
  tailsAtFullRate?: number
  images?: ImageOptions
  scale?: number
}): Engine
export function parseParams<P>(scenario: Scenario<P>, raw?: unknown): Promise<P>
export function concat(parts: Uint8Array[]): Uint8Array
export const ENGINE_VERSION: string
/** Output pixels per scene pixel unless an engine says otherwise: 0.8, so 1200x630 scenes render at 960x504. */
export const DEFAULT_SCALE: number
/** True when `url` is a public HTTPS URL (rejects non-https, loopback, private, link-local, internal hosts). */
export function isPublicUrl(url: URL): boolean
