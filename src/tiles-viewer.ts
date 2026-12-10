import * as THREE from "three";
import { TilesRenderer } from "3d-tiles-renderer/three";
import {
  GLTFExtensionsPlugin,
  ReorientationPlugin,
  TilesFadePlugin,
} from "3d-tiles-renderer/three/plugins";
import { ImplicitTilingPlugin } from "3d-tiles-renderer/core/plugins";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { DRACOLoader } from "three/addons/loaders/DRACOLoader.js";
import { KTX2Loader } from "three/addons/loaders/KTX2Loader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { StreamingArchivePlugin } from "./archive-plugin.mjs";
import { disposeArchiveDecoders } from "./archive-decode.mjs";
import { SharedTextures } from "./shared-textures.mjs";
import { fitPose, clipPlanes } from "./model-source.mjs";
import { AdaptiveQuality } from "./adaptive-quality.mjs";
import { createStudioLighting } from "./studio-lighting.mjs";

export async function showTiles(canvas: HTMLCanvasElement, url: string) {
  const root = document.documentElement;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xf3f4f6);
  const pmrem = new THREE.PMREMGenerator(renderer),
    room = new RoomEnvironment(),
    env = pmrem.fromScene(room, 0.04);
  room.dispose();
  pmrem.dispose();
  scene.environment = env.texture;
  const studio = createStudioLighting(scene, renderer);
  const camera = new THREE.PerspectiveCamera(48, 1, 0.01, 1000);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  const tiles = new TilesRenderer(url),
    archive = new StreamingArchivePlugin();
  const shared = new SharedTextures(tiles);
  const draco = new DRACOLoader();
  const ktx = new KTX2Loader().detectSupport(renderer);
  const gltf = new GLTFExtensionsPlugin({
    dracoLoader: draco,
    ktxLoader: ktx,
    meshoptDecoder: MeshoptDecoder,
    plugins: [
      (parser: any) => archive.gltfPlugin(parser),
      (parser: any) => shared.plugin(parser),
    ],
  });
  const fade = new TilesFadePlugin();
  tiles.registerPlugin(archive);
  tiles.registerPlugin(new ImplicitTilingPlugin());
  tiles.registerPlugin(gltf);
  archive.attachLoader(tiles.manager.getHandler("path.gltf"));
  tiles.registerPlugin(new ReorientationPlugin());
  tiles.registerPlugin(fade);
  // Let the native SSE traversal, priority queues, ancestor fallback and LRU
  // choose the tiles. Only the quality and concurrency budgets are adaptive.
  const connection = (navigator as any).connection;
  const isArchive = /\.(3tz|3dtiles\.zip)$/i.test(new URL(url).pathname);
  // An archive supplies real transfer measurements almost immediately. Browser
  // downlink estimates may not reflect that particular file host.
  const quality = new AdaptiveQuality({
    downlink: isArchive ? 0 : connection?.downlink,
    saveData: connection?.saveData,
  });
  tiles.errorTarget = quality.target;
  tiles.downloadQueue.maxJobsPerOrigin = quality.jobs;
  tiles.setCamera(camera);
  scene.add(tiles.group);
  let bounds: any,
    interacted = false,
    stopped = false,
    frame = 0,
    frameCount = 0,
    last = 0,
    stable = 0,
    loadedModels = 0,
    lastSample = 0;
  let frameTimes: number[] = [],
    started = performance.now(),
    firstModelMs: number | null = null;
  let firstPaint: any = null,
    firstSettledMs: number | null = null,
    rootLoading = true;
  const qualityMilestones: any[] = [];
  const wake = () => {
    if (!stopped && !frame) {
      if (root.dataset.renderIdle === "true") root.dataset.renderIdle = "false";
      frame = requestAnimationFrame((t) => loop(t));
    }
  };
  const resetSamples = () => {
    stable = 0;
    frameTimes = [];
    root.dataset.sampleReady = "false";
  };
  const onInteraction = () => {
    interacted = true;
    quality.interact();
    resetSamples();
    wake();
  };
  controls.addEventListener("start", onInteraction);
  controls.addEventListener("change", () => {
    resetSamples();
    wake();
  });
  const fit = () => {
    if (!bounds) return;
    const p = fitPose(bounds, camera.aspect, camera.fov);
    controls.target.fromArray(p.target);
    camera.position.set(
      p.target[0] + p.distance * Math.cos(p.elevation) * Math.sin(p.azimuth),
      p.target[1] + p.distance * Math.sin(p.elevation),
      p.target[2] + p.distance * Math.cos(p.elevation) * Math.cos(p.azimuth),
    );
    camera.lookAt(controls.target);
    controls.update();
    const radius =
      new THREE.Vector3(...bounds.max)
        .sub(new THREE.Vector3(...bounds.min))
        .length() / 2;
    controls.minDistance = radius * 0.01;
    controls.maxDistance = radius * 40;
  };
  const resize = () => {
    const w = Math.max(1, canvas.clientWidth),
      h = Math.max(1, canvas.clientHeight);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    tiles.setResolutionFromRenderer(camera, renderer);
    if (!interacted) fit();
    quality.interact();
    resetSamples();
    wake();
  };
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  resize();
  const onRoot = () => {
    rootLoading = false;
    tiles.group.updateMatrixWorld(true);
    const box = new THREE.Box3();
    if (!tiles.getBoundingBox(box))
      throw new Error("The tileset has no usable bounds");
    box.applyMatrix4(tiles.group.matrixWorld);
    bounds = { min: box.min.toArray(), max: box.max.toArray() };
    studio.fit(box);
    fit();
    wake();
  };
  tiles.addEventListener("load-root-tileset", onRoot);
  tiles.addEventListener("load-model", ({ scene: content }: any) => {
    studio.prepare(content);
    loadedModels++;
    firstModelMs ??= performance.now() - started;
    resetSamples();
    wake();
  });
  tiles.addEventListener("load-error", ({ error, tile }: any) => {
    console.error("Tileset loading failed.", error);
    if (!tile) rootLoading = false;
    if (!tile || !loadedModels) root.dataset.viewerState = "error";
    root.dataset.lastLoadError = error.message;
    wake();
  });
  // Wake on upstream events, including asynchronous tiles and fade animation.
  for (const event of [
    "needs-update",
    "needs-render",
    "tiles-load-start",
    "tiles-load-end",
  ] as const)
    tiles.addEventListener(event, wake);
  for (const event of [
    "tile-visibility-change",
    "dispose-model",
    "fade-start",
    "fade-end",
  ] as const)
    tiles.addEventListener(event, () => {
      studio.invalidate();
      wake();
    });
  canvas.addEventListener("keydown", (e) => {
    if (!["+", "=", "-"].includes(e.key)) return;
    e.preventDefault();
    onInteraction();
    camera.position
      .sub(controls.target)
      .multiplyScalar(e.key === "-" ? 1.18 : 0.85)
      .add(controls.target);
    controls.update();
    resetSamples();
  });
  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(frame);
    observer.disconnect();
    controls.dispose();
    shared.dispose();
    tiles.dispose();
    archive.dispose();
    draco.dispose();
    ktx.dispose();
    studio.dispose();
    env.dispose();
    renderer.dispose();
    disposeArchiveDecoders();
  };
  window.addEventListener("pagehide", cleanup, { once: true });
  const loop = (time: number) => {
    frame = 0;
    if (stopped) return;
    try {
      const dt = last ? time - last : 0;
      last = time;
      frameCount++;
      const moving = controls.update();
      if (bounds) {
        const offset = camera.position.clone().sub(controls.target),
          distance = offset.length();
        const clip = clipPlanes(bounds, {
          distance,
          target: controls.target.toArray(),
          azimuth: Math.atan2(offset.x, offset.z),
          elevation: Math.asin(offset.y / Math.max(distance, 1e-10)),
        });
        if (camera.near !== clip.near || camera.far !== clip.far) {
          camera.near = clip.near;
          camera.far = clip.far;
          camera.updateProjectionMatrix();
        }
      }
      camera.updateMatrixWorld();
      tiles.update();
      const shadowUpdated = studio.pending;
      renderer.render(scene, camera);
      const stats = (tiles as any).stats,
        transport = archive.stats();
      const visible = tiles.visibleTiles.size;
      if (
        visible > 0 &&
        !firstPaint &&
        (renderer.info.render.triangles || renderer.info.render.points)
      ) {
        firstPaint = {
          elapsedMs: performance.now() - started,
          triangles: renderer.info.render.triangles,
          points: renderer.info.render.points,
          visibleTiles: visible,
          shadowUpdated,
          transport: { ...transport },
        };
        root.dataset.firstPaintDiagnostics = JSON.stringify(firstPaint);
      }
      const busy = Boolean(
        stats.queued ||
        stats.downloading ||
        stats.parsing ||
        transport.pending ||
        tiles.downloadQueue.running ||
        tiles.parseQueue.running ||
        tiles.processNodeQueue.running,
      );
      const fading = fade.fadingTiles > 0;
      const changed = quality.update({
        now: time,
        transport,
        visible: visible > 0,
        busy,
        rootReady: Boolean(bounds),
        moving,
        fading,
        refused: stats.refused,
        frameMs: dt,
      });
      if (tiles.downloadQueue.maxJobsPerOrigin !== quality.jobs)
        tiles.downloadQueue.maxJobsPerOrigin = quality.jobs;
      if (changed) {
        tiles.errorTarget = quality.target;
        if (qualityMilestones.length >= 32) qualityMilestones.shift();
        qualityMilestones.push({
          elapsedMs: performance.now() - started,
          target: quality.target,
          bytes: transport.bytes,
          visibleTriangles: renderer.info.render.triangles,
          shadowUpdated,
        });
        root.dataset.qualityMilestones = JSON.stringify(qualityMilestones);
        resetSamples();
      }
      const settled =
        visible > 0 &&
        !busy &&
        !fading &&
        !moving &&
        !changed &&
        !quality.canRefine &&
        !stats.failed &&
        !stats.refused;
      if (settled && firstSettledMs === null)
        firstSettledMs = performance.now() - started;
      if (settled) {
        stable++;
        if (stable > 30 && dt > 0) {
          frameTimes.push(dt);
          if (frameTimes.length > 120) frameTimes.shift();
        }
      } else resetSamples();
      const sampleJustReady =
        frameTimes.length >= 120 && root.dataset.sampleReady !== "true";
      if (frameTimes.length >= 120) root.dataset.sampleReady = "true";
      if (visible > 0) root.dataset.viewerState = "ready";
      root.dataset.converged = String(settled);
      if (sampleJustReady || changed || time - lastSample > 400) {
        const sorted = [...frameTimes].sort((a, b) => a - b);
        const avg = frameTimes.length
          ? frameTimes.reduce((a, b) => a + b, 0) / frameTimes.length
          : 0;
        const lods = [...tiles.visibleTiles].map(
          (t: any) => t.internal?.depth ?? 0,
        );
        const pose = camera.position.clone().sub(controls.target);
        root.dataset.streamDiagnostics = JSON.stringify({
          mode: "3d-tiles",
          backend: "WebGL2",
          archive: isArchive,
          viewport: [canvas.clientWidth, canvas.clientHeight],
          dpr: renderer.getPixelRatio(),
          frame: frameCount,
          fps: avg ? 1000 / avg : null,
          p95FrameMs: sorted.length
            ? sorted[Math.floor((sorted.length - 1) * 0.95)]
            : null,
          sampleFrames: frameTimes.length,
          visibleTiles: visible,
          visibleTriangles: renderer.info.render.triangles,
          visiblePoints: renderer.info.render.points,
          drawCalls: renderer.info.render.calls,
          shadowUpdated,
          loadedModels,
          lodMin: lods.length ? Math.min(...lods) : null,
          lodMax: lods.length ? Math.max(...lods) : null,
          firstPaint,
          loadProgress: tiles.loadProgress,
          stats: { ...stats },
          transport,
          firstModelMs,
          firstSettledMs,
          errorTarget: tiles.errorTarget,
          converged: settled,
          quality: {
            target: quality.target,
            floor: quality.floor,
            bandwidthBytesPerSecond: quality.rate,
            downloadConcurrency: quality.jobs,
          },
          camera: {
            distance: pose.length(),
            position: camera.position.toArray(),
            target: controls.target.toArray(),
          },
          bounds,
          clip: { near: camera.near, far: camera.far },
          cacheBytes: (tiles.lruCache as any).cachedBytes,
        });
        lastSample = time;
      }
      // Run while there is traversal, damping, fading or a bounded QA sample.
      // A settled static model sleeps until input, resize or an upstream event.
      if (
        rootLoading ||
        busy ||
        fading ||
        moving ||
        changed ||
        Boolean(bounds && quality.canRefine) ||
        (settled && frameTimes.length < 120)
      )
        wake();
      if (!frame) {
        last = 0;
        quality.idle();
        root.dataset.renderIdle = "true";
      }
    } catch (error) {
      root.dataset.viewerState = "error";
      console.error("Tile rendering failed.", error);
      cleanup();
    }
  };
  wake();
}
