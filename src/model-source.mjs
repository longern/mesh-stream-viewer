export function modelUrl(search, pageUrl) {
  const params = new URLSearchParams(search);
  if (!params.has('url')) return null;
  const url = httpUrl(params.get('url'), pageUrl);
  if (/\.(glb|gltf)$/i.test(url.pathname)) throw new Error('Provide a preprocessed virtual mesh manifest URL');
  return url;
}

export function httpUrl(value, base) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Empty model URL');
  const url = new URL(value, base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Model URLs must use HTTP(S) without embedded credentials');
  }
  return url;
}

export function virtualModel(data, manifestUrl) {
  if (data?.format !== 'webgpu-virtual-mesh' || data.version !== 1 ||
      typeof data.assetId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(data.assetId)) throw new Error('Unsupported virtual mesh manifest');
  const {min, max} = data.bounds ?? {};
  if (![min, max].every(v => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)) ||
      !min.every((v, i) => v <= max[i]) || !max.some((v, i) => v > min[i])) {
    throw new Error('Invalid model bounds');
  }
  const base = httpUrl(data.baseUrl ?? './', manifestUrl);
  if (base.search || base.hash) throw new Error('Asset base URL must be a directory URL');
  base.pathname = base.pathname.replace(/\/+$/, '') + '/';
  const textures = data.textures && Object.fromEntries(['diffuse', 'normal', 'arm'].map(key =>
    [key, httpUrl(data.textures[key], manifestUrl).href]));
  return {assetId: data.assetId, baseUrl: base.href, bounds: {min, max}, textures};
}

// Fit every bounding-box corner, including narrow phone screens.
// Camera framing never changes the geometry or upstream quality settings.
export function fitPose(bounds, aspect, fovY = 48) {
  const {min, max} = bounds;
  const size = max.map((v, i) => v - min[i]);
  const target = min.map((v, i) => (v + max[i]) / 2);
  const radius = Math.hypot(...size) / 2;
  const azimuth = .5;
  const elevation = size[1] < Math.max(size[0], size[2]) * .4 ? .68 : .1;
  const c = Math.cos(elevation), s = Math.sin(elevation), a = Math.sin(azimuth), b = Math.cos(azimuth);
  const forward = [c*a, s, c*b], right = [b, 0, -a], up = [-s*a, c, -s*b];
  const dot = (v, w) => v.reduce((sum, n, i) => sum + n*w[i], 0);
  const tanY = Math.tan(fovY*Math.PI/360), tanX = tanY*Math.max(.01, aspect);
  let distance = 0;
  for (let n = 0; n < 8; n++) {
    const corner = size.map((v, i) => (n & (1 << i) ? v : -v) / 2);
    distance = Math.max(distance, dot(forward, corner) + Math.max(Math.abs(dot(right, corner))/tanX, Math.abs(dot(up, corner))/tanY));
  }
  return {distance: Math.max(radius, distance*1.08), azimuth, elevation, target, fovYDeg: fovY};
}

// A scale-independent depth range, padded for camera inertia and panning.
// Tiny fixed near planes collapse nearby surfaces to identical float32 depth.
export function clipPlanes(bounds, pose) {
  const center = bounds.min.map((v, i) => (v+bounds.max[i])/2);
  const radius = Math.hypot(...bounds.max.map((v, i) => (v-bounds.min[i])/2));
  const c = Math.cos(pose.elevation), s = Math.sin(pose.elevation);
  const forward = [c*Math.sin(pose.azimuth), s, c*Math.cos(pose.azimuth)];
  const depth = pose.distance+forward.reduce((sum, v, i) => sum+v*(pose.target[i]-center[i]), 0);
  const near = Math.max(radius*.001, (depth-radius*1.2)*.25);
  return {near, far: Math.max(near*2, depth+radius*4)};
}
