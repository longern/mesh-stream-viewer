# MeshStream Viewer

A model-only, full-viewport URL viewer built with Vite and TypeScript. No visible controls, labels, loading indicators, status bars or error overlays. No bundled models, textures, sample manifests or default model downloads. Without a `url` query parameter, the canvas stays blank and no model renderer or asset is loaded.

## Run

```sh
npm ci
npm run dev -- --port 5173
npm run build
```

Build output is `dist/`, suitable for static hosting. Open the viewer using `?url=<URL-encoded model URL>`. Absolute HTTP(S) or relative URLs are accepted. HTTPS is required for remote WebGPU use. Drag to rotate, wheel/pinch to zoom, right-drag or two-finger drag to pan. A focused streaming canvas also accepts arrow keys and +/-. Camera framing and clip planes adapt automatically to model bounds and screen size.

## Streaming models

The only renderer is the pinned `webgpu-virtual-mesh` engine: WebGPU, GPU-driven cluster LOD and on-demand geometry pages, with the default 1 px screen error and 24 MiB geometry pool. Textures and browser allocations are additional. Model URLs must point to preprocessed virtual-mesh manifests. Raw GLB/glTF, 3D Tiles/3TZ and Unreal Nanite assets are not loaded directly.

For streaming, supply a version-1 manifest hosted alongside the preprocessed upstream files:

```json
{
  "format": "webgpu-virtual-mesh",
  "version": 1,
  "assetId": "my_model",
  "baseUrl": "../assets/",
  "bounds": {"min": [-1, -1, -1], "max": [1, 1, 1]},
  "textures": {
    "diffuse": "../textures/color.jpg",
    "normal": "../textures/normal.jpg",
    "arm": "../textures/arm.jpg"
  }
}
```

Use the model's actual bounds. `baseUrl` resolves relative to the manifest and contains `meta/<assetId>.vmt3.gz` and `vgs/<assetId>.vgs`. `textures` is optional; when present, all three maps are required (OpenGL tangent-space normal; AO/roughness/metallic ARM). URLs resolve relative to the manifest. World bundles are optional: the upstream loader falls back to individual files.

The external server must allow CORS for metadata, textures and geometry, return exact HTTP 206 responses for geometry byte ranges, and expose `Content-Range`. The viewer does not proxy, convert or cache remote models persistently. There is no special transport or fallback for bundled data.

## Validation and upstream

```sh
node --test tests/model-source.test.mjs
```

Tests cover URL handling, manifest resolution, responsive framing and float32 depth precision. Automatic clip planes avoid the previous false-occlusion flicker caused by a microscopic fixed near plane. Invisible `data-viewer-state` and `data-stream-diagnostics` attributes support QA; errors are console-only.

Upstream: https://github.com/ericflo/webgpu-virtual-mesh, pinned at `563e2b04bdfeeb52ebbcc7da6d061f2a433a4167`. Vendored engine, compiler and packing sources retain their upstream license at `tools/vendor/webgpu-virtual-mesh/LICENSE`. The core geometry, LOD, culling and streaming sources are unchanged. Vite applies a presentation-only neutral material/background override; no model data is included.
