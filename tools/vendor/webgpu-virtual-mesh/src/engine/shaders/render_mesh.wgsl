// Generic Single-Asset GPU-Driven Programmable Vertex Pulling Renderer
// Supports:
//   - Specialized Physical Studio PBR pipeline (vs_main_shaded / fs_main_shaded, visMode == 0: 7 interpolants)
//   - 5 live X-Ray / Micro-LOD diagnostic visualizations (vs_main / fs_main, visMode 1..5)
// Uses 4-bucket variable-vertex drawIndirect via core WebGPU 1.0 firstVertex (0/512/1024/1536) & pre-cached VisibleCluster!

struct Uniforms {
  viewProj: mat4x4<f32>,
  cullView: mat4x4<f32>,
  cullProj: mat4x4<f32>,
  prevCullView: mat4x4<f32>,
  prevCullProj: mat4x4<f32>,
  frustumPlanes: array<vec4<f32>, 6>,
  camPosAndProjScale: vec4<f32>,
  cullCamPosAndThresh: vec4<f32>,
  aabbMinAndPageStride: vec4<f32>,
  aabbExtentAndTotalClusters: vec4<f32>,
  params0: vec4<u32>, // x = frameIndex, y = visMode, z = flags, w = maxVisibleClusters
  params1: vec4<f32>, // x = timeSec, y = nearPlane, z = viewportW, w = viewportH
  hizInfo: vec4<u32>, // x = hizW0, y = hizH0, z = maxMip, w = groupBitsWordOffset
  bucketOffsets: vec4<u32>,
  bucketCaps: vec4<u32>,
};

struct VisibleCluster {
  dataBaseWord: u32,
  h0: u32,
  h1: u32,
  h2: u32,
  triLodPage: u32, // bits 0..7: triCount, bits 8..15: lodLevel, bits 16..31: pageId
  clusterId: u32,
};

@group(0) @binding(0) var<uniform> uniforms: Uniforms;
@group(0) @binding(1) var<storage, read> visibleClusters: array<VisibleCluster>;
@group(0) @binding(2) var<storage, read> pagePool: array<u32>;
@group(0) @binding(3) var<storage, read> pageLoadFrames: array<u32>;

struct VsOutShaded {
  @builtin(position) clipPos: vec4<f32>,
  @location(0) worldPos: vec3<f32>,
  @location(1) worldNormal: vec3<f32>,
  @location(2) cavity: f32,
};

struct VsOut {
  @builtin(position) clipPos: vec4<f32>,
  @location(0) worldPos: vec3<f32>,
  @location(1) worldNormal: vec3<f32>,
  @location(2) bary: vec3<f32>,
  @location(3) cavity: f32,
  @location(4) @interpolate(flat) clusterId: u32,
  @location(5) @interpolate(flat) lodLevel: u32,
  @location(6) @interpolate(flat) pageId: u32,
};

struct DecodedVertex {
  worldPos: vec3<f32>,
  worldNormal: vec3<f32>,
  cavity: f32,
};

fn decodeOctNormal(ox: f32, oy: f32) -> vec3<f32> {
  var n = vec3<f32>(ox, oy, 1.0 - abs(ox) - abs(oy));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  return normalize(n);
}

fn readPoolU32(baseWord: u32, bitPos: u32) -> u32 {
  let wIdx = baseWord + (bitPos >> 5u);
  let bitOff = bitPos & 31u;
  let w0 = pagePool[wIdx];
  let w1 = pagePool[wIdx + 1u];
  return (w0 >> bitOff) | select(0u, w1 << ((32u - bitOff) & 31u), bitOff != 0u);
}

fn decodeClusterVertex(vis: VisibleCluster, triIdx: u32, corner: u32) -> DecodedVertex {
  let h0 = vis.h0;
  let h1 = vis.h1;
  let h2 = vis.h2;
  let dataBaseWord = vis.dataBaseWord;

  let minX = h0 & 0xFFFFu;
  let minY = h0 >> 16u;
  let minZ = h1 & 0xFFFFu;
  let bx = (h1 >> 16u) & 31u;
  let by = (h1 >> 21u) & 31u;
  let bz = (h1 >> 26u) & 31u;
  let idxBits = h2 & 15u;
  let triDeltaBits = (h2 >> 4u) & 15u;
  let norBits = (h2 >> 8u) & 15u;
  let cavBits = (h2 >> 12u) & 15u;
  let triBitOff = h2 >> 16u;

  // O(1) single-read bit-packed min-rotated CCW delta triangle index decode (0 branches)
  let triBits = idxBits + 2u * triDeltaBits;
  let tBitPos = triBitOff + triIdx * triBits;
  let tRaw = readPoolU32(dataBaseWord, tBitPos);
  let v0 = tRaw & ((1u << idxBits) - 1u);
  let dShift = select(idxBits, idxBits + triDeltaBits, corner == 2u);
  let dMask = (1u << triDeltaBits) - 1u;
  let localVert = v0 + select(0u, (tRaw >> dShift) & dMask, corner != 0u);

  // Single-burst contiguous 2/3-word vertex decode (eliminates redundant pagePool loads for normal+cavity
  // and eliminates both per-vertex FP divisions on standard 8-bit oct normal / 6-bit cavity!)
  let bxy = bx + by;
  let posBits = bxy + bz;
  let ncBits = 2u * norBits + cavBits;
  let vertBits = posBits + ncBits;
  let vBitPos = localVert * vertBits;

  let pWIdx = dataBaseWord + (vBitPos >> 5u);
  let pBitOff = vBitPos & 31u;
  let pw0 = pagePool[pWIdx];
  let pw1 = pagePool[pWIdx + 1u];
  let totalSpan = pBitOff + vertBits;
  var pw2 = 0u;
  if (totalSpan > 64u) {
    pw2 = pagePool[pWIdx + 2u];
  }
  var pw3 = 0u;
  if (totalSpan > 96u) {
    pw3 = pagePool[pWIdx + 3u];
  }
  let pRShift = (32u - pBitOff) & 31u;
  let nzOff = pBitOff != 0u;
  let q0 = (pw0 >> pBitOff) | select(0u, pw1 << pRShift, nzOff);
  let q1 = (pw1 >> pBitOff) | select(0u, pw2 << pRShift, nzOff);
  let q2 = (pw2 >> pBitOff) | select(0u, pw3 << pRShift, nzOff);

  let gx = minX + (q0 & ((1u << bx) - 1u));
  let gy = minY + ((q0 >> bx) & ((1u << by) - 1u));
  var gzRaw = q0 >> bxy;
  if (posBits > 32u) {
    gzRaw = gzRaw | (q1 << (32u - bxy));
  }
  let gz = minZ + (gzRaw & ((1u << bz) - 1u));

  var ncRaw: u32;
  if (posBits < 32u) {
    ncRaw = (q0 >> posBits) | select(0u, q1 << ((32u - posBits) & 31u), posBits != 0u);
  } else {
    let ps = posBits - 32u;
    ncRaw = (q1 >> ps) | select(0u, q2 << ((32u - ps) & 31u), ps != 0u);
  }
  let nMask = (1u << norBits) - 1u;
  let nxQ = ncRaw & nMask;
  let nyQ = (ncRaw >> norBits) & nMask;
  var ox: f32;
  var oy: f32;
  if (norBits == 8u) {
    ox = f32(nxQ) * (1.0 / 127.0) - (128.0 / 127.0);
    oy = f32(nyQ) * (1.0 / 127.0) - (128.0 / 127.0);
  } else {
    let nBias = f32(1u << (norBits - 1u));
    let invNScale = 1.0 / (nBias - 1.0);
    ox = (f32(nxQ) - nBias) * invNScale;
    oy = (f32(nyQ) - nBias) * invNScale;
  }
  let worldNormal = decodeOctNormal(ox, oy);

  var cavity = 1.0;
  if (cavBits == 6u) {
    cavity = f32((ncRaw >> (2u * norBits)) & 63u) * (1.0 / 63.0);
  } else if (cavBits > 0u) {
    let cavMax = f32((1u << cavBits) - 1u);
    cavity = f32((ncRaw >> (2u * norBits)) & ((1u << cavBits) - 1u)) / cavMax;
  }

  let invMax = select(1.0 / 16383.0, 1.0 / 32767.0, (h1 & 0x80000000u) != 0u);
  let worldPos = uniforms.aabbMinAndPageStride.xyz + vec3<f32>(f32(gx), f32(gy), f32(gz)) * (uniforms.aabbExtentAndTotalClusters.xyz * invMax);

  return DecodedVertex(worldPos, worldNormal, cavity);
}

@vertex
fn vs_main_shaded(
  @builtin(vertex_index) vertexIndex: u32,
  @builtin(instance_index) instanceIndex: u32
) -> VsOutShaded {
  var out: VsOutShaded;
  let bucket = vertexIndex >> 9u;
  let localVertIdx = vertexIndex & 511u;
  let vis = visibleClusters[uniforms.bucketOffsets[bucket] + instanceIndex];
  let triCount = vis.triLodPage & 0xFFu;

  let triIdx = (localVertIdx * 0xAAABu) >> 17u;
  if (triIdx >= triCount) {
    out.clipPos = vec4<f32>(0.0, 0.0, 2.0, 1.0);
    return out;
  }
  let corner = localVertIdx - triIdx * 3u;
  let v = decodeClusterVertex(vis, triIdx, corner);

  out.clipPos = uniforms.viewProj * vec4<f32>(v.worldPos, 1.0);
  out.worldPos = v.worldPos;
  out.worldNormal = v.worldNormal;
  out.cavity = v.cavity;
  return out;
}

@vertex
fn vs_main(
  @builtin(vertex_index) vertexIndex: u32,
  @builtin(instance_index) instanceIndex: u32
) -> VsOut {
  var out: VsOut;
  let bucket = vertexIndex >> 9u;
  let localVertIdx = vertexIndex & 511u;
  let vis = visibleClusters[uniforms.bucketOffsets[bucket] + instanceIndex];
  let triCount = vis.triLodPage & 0xFFu;

  let triIdx = (localVertIdx * 0xAAABu) >> 17u;
  if (triIdx >= triCount) {
    out.clipPos = vec4<f32>(0.0, 0.0, 2.0, 1.0);
    return out;
  }
  let corner = localVertIdx - triIdx * 3u;
  let v = decodeClusterVertex(vis, triIdx, corner);

  out.clipPos = uniforms.viewProj * vec4<f32>(v.worldPos, 1.0);
  out.worldPos = v.worldPos;
  out.worldNormal = v.worldNormal;
  out.cavity = v.cavity;
  out.clusterId = vis.clusterId;
  out.lodLevel = (vis.triLodPage >> 8u) & 0xFFu;
  out.pageId = vis.triLodPage >> 16u;

  if (corner == 0u) {
    out.bary = vec3<f32>(1.0, 0.0, 0.0);
  } else if (corner == 1u) {
    out.bary = vec3<f32>(0.0, 1.0, 0.0);
  } else {
    out.bary = vec3<f32>(0.0, 0.0, 1.0);
  }
  return out;
}

fn hashU32(xIn: u32) -> u32 {
  var x = xIn;
  x = ((x >> 16u) ^ x) * 0x45d9f3bu;
  x = ((x >> 16u) ^ x) * 0x45d9f3bu;
  x = (x >> 16u) ^ x;
  return x;
}

fn hsvToRgb(h: f32, s: f32, v: f32) -> vec3<f32> {
  let k = vec3<f32>(1.0, 2.0 / 3.0, 1.0 / 3.0);
  let p = abs(fract(vec3<f32>(h) + k) * 6.0 - 3.0);
  return v * mix(vec3<f32>(1.0), clamp(p - 1.0, vec3<f32>(0.0), vec3<f32>(1.0)), s);
}

fn lodHeatmapColor(lod: u32) -> vec3<f32> {
  switch (min(lod, 7u)) {
    case 0u: { return vec3<f32>(0.24, 0.94, 0.98); }
    case 1u: { return vec3<f32>(0.22, 0.88, 0.56); }
    case 2u: { return vec3<f32>(0.68, 0.90, 0.24); }
    case 3u: { return vec3<f32>(0.98, 0.78, 0.18); }
    case 4u: { return vec3<f32>(0.98, 0.45, 0.18); }
    case 5u: { return vec3<f32>(0.92, 0.20, 0.38); }
    case 6u: { return vec3<f32>(0.68, 0.16, 0.72); }
    default: { return vec3<f32>(0.36, 0.18, 0.78); }
  }
}

fn acesFilm(x: vec3<f32>) -> vec3<f32> {
  let a = 2.51; let b = 0.03; let c = 2.43; let d = 0.59; let e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), vec3<f32>(0.0), vec3<f32>(1.0));
}

fn evalStudioLight(
  N: vec3<f32>,
  V: vec3<f32>,
  L: vec3<f32>,
  lightCol: vec3<f32>,
  F0: vec3<f32>,
  oneMinusF0: vec3<f32>,
  diffColor: vec3<f32>,
  a2OverPi: f32,
  a2Minus1: f32,
  k: f32,
  oneMinusK: f32,
  quarterInvDenomV: f32
) -> vec3<f32> {
  let NdotL = dot(N, L);
  if (NdotL <= 0.0) {
    return vec3<f32>(0.0);
  }
  let H = normalize(V + L);
  let NdotH = max(dot(N, H), 0.0);
  let VdotH = max(dot(V, H), 0.0);
  let denomD = NdotH * NdotH * a2Minus1 + 1.0;
  let D = a2OverPi / (denomD * denomD + 3.1830989e-6);
  let vis = quarterInvDenomV / (NdotL * oneMinusK + k);
  let f1 = 1.0 - VdotH;
  let f2 = f1 * f1;
  let F = F0 + oneMinusF0 * (f2 * f2 * f1);
  let spec = (D * vis) * F;
  let kD = vec3<f32>(1.0) - F;
  return (kD * diffColor + spec) * (lightCol * NdotL);
}

fn shadeStudioPbr(worldPos: vec3<f32>, N: vec3<f32>, cavity: f32) -> vec3<f32> {
  let V = normalize(uniforms.camPosAndProjScale.xyz - worldPos);

  let normY = clamp((worldPos.y - uniforms.aabbMinAndPageStride.y) / max(uniforms.aabbExtentAndTotalClusters.y, 0.01), 0.0, 1.0);
  let strataBand = 0.5 + 0.5 * sin(worldPos.y * 16.0 + sin(worldPos.x * 2.6 + worldPos.z * 2.6) * 1.8);
  let cavClamped = clamp(cavity, 0.0, 1.0);
  let cavPow = pow(cavClamped, 1.35);

  let obsidianCrevice = vec3<f32>(0.024, 0.028, 0.038);
  let volcanicBasalt  = vec3<f32>(0.095, 0.105, 0.125);
  let warmSandstone   = vec3<f32>(0.34, 0.25, 0.17);
  let gildedBronze    = vec3<f32>(0.72, 0.54, 0.30);

  var albedo = mix(obsidianCrevice, volcanicBasalt, smoothstep(0.12, 0.58, cavPow));
  albedo = mix(albedo, warmSandstone, (smoothstep(0.38, 0.88, normY) * 0.42 + strataBand * 0.16) * smoothstep(0.20, 0.72, cavPow));
  let ridgeMask = smoothstep(0.66, 0.94, cavity);
  albedo = mix(albedo, gildedBronze, ridgeMask * 0.58);

  let baseRoughness = clamp(0.62 - 0.36 * smoothstep(0.40, 0.92, cavity), 0.18, 0.78);
  let dndu = dpdx(N);
  let dndv = dpdy(N);
  let variance = clamp(0.28 * (dot(dndu, dndu) + dot(dndv, dndv)), 0.0, 0.32);
  let roughness = sqrt(clamp(baseRoughness * baseRoughness + variance, 0.04, 0.92));
  let metallic = ridgeMask * 0.48;
  let F0 = mix(vec3<f32>(0.045), albedo, metallic);
  let oneMinusF0 = vec3<f32>(1.0) - F0;
  let diffColor = albedo * ((1.0 - metallic) * 0.318309886);

  let NdotV = max(dot(N, V), 0.001);
  let a = roughness * roughness;
  let a2 = a * a;
  let a2OverPi = a2 * 0.318309886;
  let a2Minus1 = a2 - 1.0;
  let rPlus1 = roughness + 1.0;
  let k = (rPlus1 * rPlus1) * 0.125;
  let oneMinusK = 1.0 - k;
  let quarterInvDenomV = 0.25 / (NdotV * oneMinusK + k);

  // Pre-normalized 3-point studio light directions
  let L1 = vec3<f32>(0.74342767, 0.56259391, 0.36166751);
  let C1 = vec3<f32>(3.35, 2.72, 2.02);
  let L2 = vec3<f32>(-0.78074206, 0.36034249, -0.51048520);
  let C2 = vec3<f32>(0.52, 0.88, 1.48);
  let L3 = vec3<f32>(-0.18050613, -0.62174333, 0.76213700);
  let C3 = vec3<f32>(0.48, 0.32, 0.24);

  let lo =
    evalStudioLight(N, V, L1, C1, F0, oneMinusF0, diffColor, a2OverPi, a2Minus1, k, oneMinusK, quarterInvDenomV) +
    evalStudioLight(N, V, L2, C2, F0, oneMinusF0, diffColor, a2OverPi, a2Minus1, k, oneMinusK, quarterInvDenomV) +
    evalStudioLight(N, V, L3, C3, F0, oneMinusF0, diffColor, a2OverPi, a2Minus1, k, oneMinusK, quarterInvDenomV);

  let skyMix = 0.5 + 0.5 * N.y;
  let hemiCol = mix(vec3<f32>(0.035, 0.042, 0.058), vec3<f32>(0.14, 0.22, 0.36), skyMix);
  let ao = mix(0.14, 1.0, cavPow);
  let rim = pow(1.0 - NdotV, 3.2) * smoothstep(0.18, 0.92, cavity) * 0.65;
  let rimColor = vec3<f32>(0.38, 0.72, 1.05);

  let color = lo * mix(0.32, 1.0, ao) + albedo * hemiCol * ao + rim * rimColor;
  let mapped = acesFilm(color * 1.15);
  return pow(mapped, vec3<f32>(1.0 / 2.2));
}

@fragment
fn fs_main_shaded(in: VsOutShaded) -> @location(0) vec4<f32> {
  let N = normalize(in.worldNormal);
  return vec4<f32>(shadeStudioPbr(in.worldPos, N, in.cavity), 1.0);
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  let N = normalize(in.worldNormal);
  let visMode = uniforms.params0.y;
  let Lkey = vec3<f32>(0.61844579, 0.71819511, 0.31919783);
  let ndl = 0.34 + 0.66 * max(dot(N, Lkey), 0.0);

  var rgb = vec3<f32>(0.0);

  if (visMode == 0u) {
    rgb = shadeStudioPbr(in.worldPos, N, in.cavity);
  } else if (visMode == 1u) {
    let h = hashU32(in.clusterId * 2654435761u + 17u);
    let hue = f32(h & 0xFFFFu) / 65535.0;
    let sat = 0.58 + 0.28 * (f32((h >> 16u) & 0xFFu) / 255.0);
    let val = 0.74 + 0.22 * (f32((h >> 24u) & 0xFFu) / 255.0);
    let base = hsvToRgb(hue, sat, val);
    rgb = base * ndl * mix(0.65, 1.05, in.cavity);
  } else if (visMode == 2u) {
    let base = lodHeatmapColor(in.lodLevel);
    rgb = base * ndl * mix(0.68, 1.05, in.cavity);
  } else if (visMode == 3u) {
    let pbr = shadeStudioPbr(in.worldPos, N, in.cavity);
    let dBary = fwidth(in.bary);
    let edgeDist = smoothstep(vec3<f32>(0.0), dBary * 0.95, in.bary);
    let edgeFactor = 1.0 - min(min(edgeDist.x, edgeDist.y), edgeDist.z);
    let derivMag = clamp(length(dBary) * 1.65, 0.0, 1.0);
    let wireCol = mix(vec3<f32>(0.22, 0.94, 1.0), vec3<f32>(1.0, 0.68, 0.20), derivMag);
    rgb = mix(pbr * 0.80, wireCol, edgeFactor * 0.72);
  } else if (visMode == 4u) {
    let pbr = shadeStudioPbr(in.worldPos, N, in.cavity);
    let loadFrame = pageLoadFrames[in.pageId];
    let curFrame = uniforms.params0.x;
    let age = select(1000u, curFrame - loadFrame, curFrame >= loadFrame);
    let pulse = exp(-f32(age) / 48.0);
    let isRoot = in.pageId == 0u;
    let pageTint = select(vec3<f32>(0.12, 0.96, 1.0), vec3<f32>(0.98, 0.52, 0.14), isRoot);
    rgb = mix(pbr * 0.68, pageTint * 1.35, clamp(pulse * 0.92 + select(0.0, 0.22, isRoot), 0.0, 1.0));
  } else {
    rgb = N * 0.5 + 0.5;
  }

  return vec4<f32>(rgb, 1.0);
}

struct SkyOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn vs_sky(@builtin(vertex_index) vid: u32) -> SkyOut {
  var out: SkyOut;
  let x = f32((vid << 1u) & 2u) * 2.0 - 1.0;
  let y = f32(vid & 2u) * 2.0 - 1.0;
  out.pos = vec4<f32>(x, y, 1.0, 1.0);
  out.uv = vec2<f32>(x * 0.5 + 0.5, 0.5 - y * 0.5);
  return out;
}

@fragment
fn fs_sky(in: SkyOut) -> @location(0) vec4<f32> {
  let center = vec2<f32>(0.48, 0.45);
  let d = length((in.uv - center) * vec2<f32>(1.25, 1.0));
  let topCol = vec3<f32>(0.015, 0.022, 0.038);
  let midCol = vec3<f32>(0.068, 0.088, 0.132);
  let warmHorizon = vec3<f32>(0.085, 0.058, 0.042);
  let botCol = vec3<f32>(0.012, 0.015, 0.022);
  let vertical = mix(topCol, botCol, smoothstep(0.0, 1.0, in.uv.y));
  let halo = mix(midCol, vertical, smoothstep(0.04, 0.88, d));
  let rimWarm = warmHorizon * exp(-pow((in.uv.y - 0.56) * 4.5, 2.0)) * (1.0 - smoothstep(0.15, 0.95, d)) * 0.55;
  return vec4<f32>(halo + rimWarm, 0.0);
}
