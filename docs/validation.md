# 3TZ validation — 2026-12-09

Browser QA used the previously displayed Poly Haven [Coast Land Rocks 02](https://polyhaven.com/a/coast_land_rocks_02), a CC0 photogrammetry scan. Its downloaded glTF contains **1,291,146 triangles** and 662,707 vertices; the original diffuse, OpenGL normal and ARM JPEGs are all 4096 × 4096. Provider hashes were checked. No model is bundled with the viewer.

The external test conversion created a real indexed 3TZ of 66,094,045 bytes with three whole-object REPLACE LODs: 80,696, 322,776 and 1,291,146 triangles. The finest level preserves the original geometry attributes and connectivity, and all three original JPEG files are unchanged. Geometry uses lossless Meshopt compression. The archive and unpacked folder contain identical tile payloads. This simple fixture tests tile streaming; it does not reproduce per-cluster virtual geometry or benchmark a spatially partitioned city-scale tileset.

## Measured behavior

On the test Mac / Apple Metal adapter, in the in-app browser, at 1280 × 720 CSS pixels and DPR 2:

| Pipeline / input | Visible triangles | Mean FPS | p95 frame interval |
| --- | ---: | ---: | ---: |
| New WebGL2, medium overview, 3TZ | 322,776 | 60.0 | 17.6 ms |
| New WebGL2, fine close-up, 3TZ | 1,291,146 | 49.0 | 33.4 ms |
| New WebGL2, same close-up, unpacked tileset | 1,291,146 | 47.7 | 33.4 ms |
| Previous WebGPU virtual mesh, same close-up | 799,821 selected | 50.3 | 33.4 ms |

Samples use 120 requestAnimationFrame intervals after 30 settled warm-up frames, with no network work left. Close-up: FOV 48°, azimuth 0.5, elevation 0.68, camera distance 7.550272242941696 from the model center; nominal error target 1 pixel. A later repeated 3TZ run measured 46.7 FPS, illustrating normal run-to-run variation. These are frame delivery measurements on one machine, not portable GPU benchmarks.

The archive/folder comparison found no clear steady-state packaging cost. The old/new comparison also changes the renderer, lighting, post-processing and LOD selection, so it cannot isolate a GPU API or attribute a particular FPS change to the archive. The new renderer's texture response is visibly lighter under its neutral studio environment. The old renderer selects microclusters; this fixture switches between whole-object tile LODs.

The full close-up loaded all three LODs without failures/refusals. Shared-image residency accounting reduced the estimate to 316,459,336 bytes, allowing the fine level within the upstream default cache budget. HEAD plus explicit HTTP 206 requests were observed; range transfers totaled 66,355,289 bytes, including overlapping index reads. A close-up requesting all LODs can therefore transfer the entire fixture. Initial overview transferred 45,153,123 bytes, dominated by the original 4K textures; Range support alone does not make coarse texture loading cheap.

## Compatibility and interaction checks

- Same rock rendered from `.3tz` and unpacked `tileset.json`, with rotation, zoom and proper depth clipping. No holes or persistent flashing were observed.
- Phone-size 390 × 844 and tablet-size 768 × 1024 viewports framed the model without page overflow. These are browser viewport checks, not tests on physical mobile GPUs.
- The actual remote [lion_takanawa.3tz](https://raw.githubusercontent.com/jo-chemla/3dtiles-samples/main/lion_takanawa/lion_takanawa.3tz) rendered as an implicit-tiling point cloud: 167 visible tiles, 272,768 points, zero failed tiles, 7,894,141 transferred bytes. This tests cross-origin HTTP Range with Content-Range hidden by CORS; it is not a colored triangle mesh benchmark.
- Automated conformance/integration tests cover ZIP Store, Deflate, ZIP64, CRC verification, Zstandard method 93, relative archive resources, hidden Content-Range, a HEAD-free length probe, bounded reads, body lifecycle, signed URL preservation, source sharing and refusal of HTTP 200 whole-file fallback.
- The Vite production build completes with lazy archive workers and self-hosted geometry/texture decoders. Runtime decoders are build assets; there are no bundled demo models.

The current Sites static host returns HTTP 200 rather than 206 for Range requests and limits individual static files to 32 MiB. It cannot host this 66 MB archive as a streaming source. The live rock QA uses a separate local Range server. Deploying the viewer does not remove the model host's Range/CORS requirements.

## Adaptive viewer follow-up (2026-12-09)

The same optimized 52,684,797-byte Christmas Tree 3TZ (5 million finest triangles; CC BY scan by Laser Design) was tested without changing the archive between runs. Native screen-space traversal replaced the experimental fixed-depth startup gates. Browser viewport 533 × 850 CSS pixels at DPR 2. Approximate local observations, excluding real WAN latency:

| Condition | First visible geometry | Intermediate quality | First settled overview | Overview archive bytes |
| --- | --- | --- | --- | --- |
| 1,000,000 bytes/s shared Range throttle | 65,426 triangles / 1.05 s | 261,658 triangles visible by 3.81 s | 17.11 s / 1,048,555 triangles | 14,722,152 |
| Unthrottled local HTTP | 65,426 triangles / 0.14 s | Native traversal, no intermediate gate | 0.55 s / 1,048,555 triangles | 14,722,152 |

The slow path tightened SSE from 16 to 8, 4, 2 and 1 as work settled; the fast path selected 1 before the first visible tile. These are combined results for a pre-optimized model and adaptive viewer, not a measurement of geometry compression performed by the viewer. Zoom after the view slept woke the renderer, selected all 4,999,999 finest triangles, and transferred 52,943,802 cumulative bytes. A local 120-frame sample at that pose measured approximately 60 FPS. No failed or refused tiles. The settled frame diagnostic stayed unchanged while idle. A contentless-root archive (8,184 triangles), an independently structured rock 3TZ and the corresponding unpacked tileset (322,776 visible triangles) also rendered with no failures or refusals. All models remain external to the repository.

## Studio lighting follow-up (2026-12-10)

The 152,149,892-byte Faenius Favor funerary altar scan (21,926,380 finest triangles, Rijksmuseum van Oudheden; model attribution supplied in the external archive) was checked with the directional key/fill lighting and cached self-shadow map. On the local 1280 × 720 CSS-pixel viewport at DPR 2, the overview converged at 753,632 visible triangles after 11,557,581 archive bytes; five zoom steps converged at 1,599,018 visible triangles after 23,788,488 cumulative bytes. Both settled 120-frame samples measured approximately 60 FPS with no failed or refused tiles, and the shadow map was not updated on the sampled settled frame. These are local observations on one machine, not a guaranteed frame rate. Shadow-update frames may count geometry twice in renderer diagnostics. The model and its source/attribution data are not bundled in the application.
