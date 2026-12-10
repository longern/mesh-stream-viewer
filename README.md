# MeshStream Viewer

A model-only 3TZ / 3D Tiles viewer built with Vite and TypeScript. One renderer: NASA 3DTilesRendererJS 0.5.4 + Three.js 0.187.0 / WebGL2. No visible controls, labels, loading indicators, parameters, status bars or error overlays. No bundled or automatically downloaded demo models. Without a `url` query, the canvas stays blank.

## Run and open a model

```sh
npm ci
npm run dev -- --port 5173
npm run build
```

Open `/?url=<URL-encoded HTTPS archive URL>` to load a `.3tz` (or `.3dtiles.zip`), or a normal `tileset.json` served as files. Build output is `dist/`, suitable for static hosting. Drag to rotate, wheel or pinch to zoom, right-drag/two-finger drag to pan. The focused canvas accepts +/-. Framing and depth range adapt to model bounds and screen size. Runtime quality adapts using the upstream screen-space error target: unknown or slower links start at 16 framebuffer pixels and refine toward 1 as useful tile loads settle; measured fast links can request 1 immediately. Sustained render or cache pressure permits a coarser target. Tile LOD, ancestor fallback, camera-dependent priorities and the 250 ms fade are provided by the upstream renderer. No fixed tile depths or authored preview stages are required. Physical material textures are kept, with a neutral room environment, directional key and fill lights, and filtered self-shadows fitted to the model bounds. Shadow maps are cached and updated on tile changes rather than on every frame; blended and transmissive surfaces are excluded from opaque shadow casting.

## Supported data and streaming

- Genuine 3TZ ZIP archives with a root `tileset.json` and final uncompressed `@3dtilesIndex1@` index. Central directory/index lookup and ZIP64 are supported.
- ZIP Store, Deflate and Zstandard (method 93); decoded lengths and ZIP CRC32 are checked. Decompression runs in two reusable Web Workers. Encrypted/multi-disk archives and SQLite `.3dtiles` are unsupported. Entry limit: 256 MiB.
- Explicit and implicit 3D Tiles hierarchies, external/nested tilesets, GLB/glTF tile contents, B3DM, I3DM, PNTS and CMPT as supported by NASA's renderer. glTF Draco, Meshopt and KTX2/Basis decoders are enabled and self-hosted by Vite. Optional glTF extensions still depend on the upstream loader.
- Relative glTF buffers and textures inside the archive are resolved to temporary Blob URLs. External resources are allowed by the 3TZ specification and remain external; an archive is self-contained only when its contents are.
- HTTP HEAD discovers the archive length, followed by explicit single `Range: bytes=a-b` requests. This avoids suffix-range CORS preflights on hosts such as raw.githubusercontent.com. Exposed `Content-Range` is validated when present; otherwise HTTP 206 and exact response length are required. Servers without HEAD must expose Content-Range for the one-byte length probe. Whole-archive HTTP 200 fallback is refused: lack of Range will not silently turn streaming into a full download.
- Source byte cache is bounded at 8 MiB per archive, glTF resource Blob cache at 64 MiB when unused, and scene residency uses the upstream tile LRU cache. Shared texture image sources are reused across glTF tiles and counted once in residency estimates. These are cache estimates, not a total browser/GPU memory limit. Download concurrency adapts to observed archive throughput and the typical Range response size (browser hints or progressive defaults for unpacked tilesets). Small latency-bound requests can use more concurrency after the first visible content. The upstream renderer prunes unused queued tiles, and its cancellation signal reaches per-entry HTTP Range reads; shared resources are not cancelled by one tile. Static settled views render on demand and wake for input, resize, loading and fades.

The model host must serve CORS-readable HEAD/GET and HTTP 206, and must not apply transparent HTTP compression to the ZIP bytes. Cross-origin `Access-Control-Allow-Origin` is required. Exposing Content-Length and Content-Range is recommended. Standard 3TZ compatibility does not mean the old VGS cluster DAG is preserved: this version uses tile-based LOD. Original `.vgs` / `.vmt3.gz` manifests and direct standalone GLB inputs are no longer accepted.

A 3TZ is a community archive specification around 3D Tiles, not itself an OGC-ratified format. Packaging an unchanged tileset preserves its mesh/texture bytes, but startup indexing and decompression add work. Steady-state FPS and LOD quality depend on the tileset, hardware and renderer. Do not claim Nanite-equivalent quality or a guaranteed FPS.

## Checks

```sh
node --test tests/*.test.mjs tests/archive/*.test.js
```

Invisible DOM data attributes report loading, Range bytes, frame-time samples and visible tile/triangle counts for QA. Frame-rate samples require 120 settled frames after a warm-up; rendering then sleeps until needed again. On frames with `shadowUpdated: true`, renderer triangle and draw-call counts include the shadow pass. Quality changes, time to first visible model and time to first settled view are included in diagnostics; no telemetry appears on the page. Errors are console-only.

See [the validation report](docs/validation.md) for the tested model, protocol checks and measured performance. Model data stays outside this repository.

## License and upstream

Project code: MIT, see LICENSE. NASA 3DTilesRendererJS: Apache-2.0; Three.js, fzstd and the 3TZ reader: MIT. The reader is pinned to zalmoxes-laran/3d-tiles-renderer-3tz commit `4cc4536ff68892fe2d717feee8671054a51778b0` (0.3.0), with a custom strict HEAD/range source, resource resolution, bounded worker decoding, Zstandard and CRC checks, and per-entry abort propagation. Its upstream test suite is retained. License copies ship under `public/licenses/` and in the build. See THIRD_PARTY_NOTICES.md.
