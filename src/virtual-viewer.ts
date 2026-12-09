import {VirtualMeshRenderer, setStaticBasePath} from '../tools/vendor/webgpu-virtual-mesh/src/engine/index.ts';
import {texturedMeshScene} from './model-scene.ts';
import {fitPose, clipPlanes} from './model-source.mjs';

export async function showVirtualMesh(canvas: HTMLCanvasElement, model: any) {
  const renderer = new VirtualMeshRenderer(canvas);
  setStaticBasePath(model.baseUrl);
  let stopped = false, frame = 0, interacted = false, loaded = false;
  const radius = Math.hypot(...model.bounds.min.map((v: number, i: number) => (model.bounds.max[i]-v)/2));
  const fit = () => renderer.camera.setPoseImmediate(fitPose(model.bounds, canvas.clientWidth/Math.max(1, canvas.clientHeight), renderer.camera.fovYDeg));
  const resize = new ResizeObserver(() => {
    canvas.width = Math.max(1, Math.round(canvas.clientWidth*devicePixelRatio));
    canvas.height = Math.max(1, Math.round(canvas.clientHeight*devicePixelRatio));
    if (loaded && !interacted) fit();
  });
  resize.observe(canvas);
  const cleanup = () => {stopped = true; cancelAnimationFrame(frame); resize.disconnect(); renderer.destroy();};
  window.addEventListener('pagehide', cleanup, {once:true});
  try {
    await renderer.init();
    if (stopped) return;
    if (model.textures) await renderer.loadScene(texturedMeshScene(model));
    else await renderer.loadAsset(model.assetId);
    if (stopped) return;
    // Keep depth precision proportional to the scene. A microscopic fixed near
    // plane makes distant scan triangles share depth values and breaks Hi-Z.
    const updateClip = () => {
      Object.assign(renderer.camera, clipPlanes(model.bounds, renderer.camera.getPose()));
    };
    renderer.camera.minDistance = radius*.01;
    renderer.camera.maxDistance = radius*40;
    loaded = true;
    fit();
    updateClip();
    installControls(canvas, renderer, () => {interacted = true;});
    let previous = -Infinity;
    const loop = (time: number) => {
      if (stopped) return;
      try {
        updateClip();
        renderer.renderFrame();
        if (time-previous > 400) {
          document.documentElement.dataset.streamDiagnostics = JSON.stringify({
            ...renderer.getTelemetry(), camera:renderer.camera.getPose(), settings:renderer.settings,
            mode:'virtual-mesh', assetId:model.assetId, clip:{near:renderer.camera.near,far:renderer.camera.far},
          });
          previous = time;
        }
        frame = requestAnimationFrame(loop);
      } catch (error) {
        document.documentElement.dataset.viewerState = 'error';
        console.error('Virtual mesh rendering failed.', error);
        cleanup();
      }
    };
    frame = requestAnimationFrame(loop);
  } catch (error) {cleanup(); throw error;}
}

function installControls(canvas: HTMLCanvasElement, renderer: VirtualMeshRenderer, onInteract: () => void) {
  const points = new Map<number, {x:number, y:number, button:number}>();
  canvas.addEventListener('contextmenu', e => e.preventDefault());
  canvas.addEventListener('pointerdown', e => {
    canvas.setPointerCapture(e.pointerId);
    points.set(e.pointerId, {x:e.clientX, y:e.clientY, button:e.button});
  });
  canvas.addEventListener('pointermove', e => {
    const old = points.get(e.pointerId);
    if (!old) return;
    const before = [...points.values()];
    points.set(e.pointerId, {x:e.clientX, y:e.clientY, button:old.button});
    onInteract();
    if (points.size === 2) {
      const after = [...points.values()];
      const span = (p:typeof after) => Math.hypot(p[0].x-p[1].x, p[0].y-p[1].y);
      const a = span(before), b = span(after);
      if (a > 1 && b > 1) renderer.camera.zoomFactor(a/b);
      renderer.camera.panDelta((after[0].x+after[1].x-before[0].x-before[1].x)/2, (after[0].y+after[1].y-before[0].y-before[1].y)/2);
    } else if (points.size === 1) {
      const dx = e.clientX-old.x, dy = e.clientY-old.y;
      if (old.button === 2 || e.shiftKey) renderer.camera.panDelta(dx, dy);
      else renderer.camera.orbitDelta(-dx*.005, -dy*.005);
    }
  });
  const release = (e: PointerEvent) => points.delete(e.pointerId);
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
  canvas.addEventListener('lostpointercapture', release);
  canvas.addEventListener('wheel', e => {
    e.preventDefault(); onInteract();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? canvas.clientHeight : 1;
    renderer.camera.zoomFactor(Math.exp(Math.max(-1, Math.min(1, e.deltaY*unit*.001))));
  }, {passive:false});
  canvas.addEventListener('keydown', e => {
    const actions:Record<string, () => void> = {
      ArrowLeft:() => renderer.camera.orbitDelta(-.1, 0), ArrowRight:() => renderer.camera.orbitDelta(.1, 0),
      ArrowUp:() => renderer.camera.orbitDelta(0, .1), ArrowDown:() => renderer.camera.orbitDelta(0, -.1),
      '+':() => renderer.camera.zoomFactor(.85), '=':() => renderer.camera.zoomFactor(.85), '-':() => renderer.camera.zoomFactor(1.18),
    };
    if (actions[e.key]) {e.preventDefault(); onInteract(); actions[e.key]();}
  });
}
