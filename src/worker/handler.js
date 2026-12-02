// createHandler: a Worker that serves scenarios as streaming MP4s, posters and share pages,
// renders each distinct video once, and caches it.
//
//   GET  /:scenario.mp4?<params>          video (params inline; &sig= when signatures are on)
//   GET  /:scenario/:id.mp4               video from stored params (content id or name)
//   GET  /:scenario.png?…, /:scenario/:id.png     poster frame (og:image)
//   GET  /:scenario?…, /:scenario/:id     share page with og:video / og:image tags
//   GET  /:scenario.json?…, /:scenario/:id.json   resolved params, content id and URLs
//   POST /:scenario                       store params (JSON body) -> content id
//   PUT  /:scenario/:name                 store params under a name (bearer token)
//
// A request for a video goes: edge cache (Cache API, this location) -> R2 (global) -> render.
// A render streams: the scenario's prefix (pre-encoded opening, from memory, R2, or encoded now)
// is written first, then the live tail one fragment per frame. When the tail rendered every frame
// the whole file is stored, so the next request anywhere is a cache hit. Renders are
// deterministic, so a byte range of a fresh render matches the stored file exactly.
//
// With `basePath` (e.g. '/v1') every route above lives under it, and links use it.
// `legacyPaths` keeps serving the unprefixed routes too.
import ogfxModule from '../../wasm/ogfx.wasm'
import x264Module from '../../wasm/x264.wasm'
import interRegular from '../../fonts/Inter-Regular.ttf.bin'
import interSemiBold from '../../fonts/Inter-SemiBold.ttf.bin'
import jetbrainsMono from '../../fonts/JetBrainsMono-Regular.woff2.bin'
import jetbrainsMonoSemiBold from '../../fonts/JetBrainsMono-SemiBold.woff2.bin'
import { createEngine } from '../engine/engine.js'
import { createHandlerWith, videoUrl } from './core.js'

let engine = null

/**
 * @param {import('../../types/worker.js').HandlerOptions} options
 * @returns {{ fetch(request: Request, env: any, ctx: ExecutionContext): Promise<Response> }}
 */
export function createHandler(options) {
  return createHandlerWith(
    (o) =>
      (engine ??= createEngine({
        modules: { ogfx: ogfxModule, x264: x264Module },
        fonts: {
          'inter-regular': interRegular,
          'inter-semibold': interSemiBold,
          'jetbrains-mono': jetbrainsMono,
          'jetbrains-mono-semibold': jetbrainsMonoSemiBold,
          ...o.fonts,
        },
        tailsAtFullRate: o.tailsAtFullRate,
        images: o.images,
        scale: o.scale,
      })),
    options,
  )
}

export { videoUrl }
