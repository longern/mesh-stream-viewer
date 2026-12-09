// Default generic outdoor physical PBR + Rayleigh sky + matte ground hooks
// Used automatically by VirtualMeshSceneRenderer when a scene does not supply custom shaderHooks.

fn evalSceneSky(dir: vec3<f32>, sunDir: vec3<f32>, timeSec: f32) -> vec3<f32> {
  _ = timeSec;
  let up = clamp(dir.y, -0.1, 1.0);
  let sunDot = max(dot(dir, sunDir), 0.0);
  let zenith = vec3<f32>(0.045, 0.14, 0.38);
  let horizon = vec3<f32>(0.42, 0.56, 0.72);
  var sky = mix(zenith, horizon, pow(1.0 - clamp(up, 0.0, 1.0), 2.2));
  sky += vec3<f32>(1.2, 0.92, 0.65) * pow(sunDot, 12.0) * 0.45;
  sky += vec3<f32>(10.0, 8.8, 7.2) * smoothstep(0.9990, 0.9998, sunDot);
  return sky;
}

fn evalSceneHorizonHaze(dir: vec3<f32>, sunDir: vec3<f32>) -> vec3<f32> {
  let up = clamp(dir.y, 0.0, 1.0);
  let sunDot = max(dot(dir, sunDir), 0.0);
  return mix(vec3<f32>(0.045, 0.14, 0.38), vec3<f32>(0.42, 0.56, 0.72), pow(1.0 - up, 2.2))
       + vec3<f32>(1.2, 0.92, 0.65) * pow(sunDot, 12.0) * 0.45;
}

fn modifySceneUvSurface(surf: SceneSurface, worldPos: vec3<f32>) -> SceneSurface {
  _ = worldPos;
  return surf;
}

fn buildSceneTriplanarSurface(
  baseN: vec3<f32>,
  triDiffLinear: vec3<f32>,
  triPerturb: vec3<f32>,
  cavity: f32,
  cavPow: f32,
  matTint: vec3<f32>,
  roughScale: f32
) -> SceneSurface {
  var s: SceneSurface;
  s.albedo = triDiffLinear * matTint * mix(0.35, 1.15, cavPow);
  s.normal = normalize(baseN + triPerturb * 0.25);
  s.roughness = clamp(roughScale - 0.18 * smoothstep(0.55, 0.95, cavity), 0.20, 0.92);
  s.matAo = mix(0.25, 1.0, cavPow);
  return s;
}

fn shadeSceneSurfaceCore(
  worldPos: vec3<f32>,
  N: vec3<f32>,
  albedo: vec3<f32>,
  roughnessIn: f32,
  aoCombined: f32,
  sunVis: f32,
  normalVariance: f32
) -> vec3<f32> {
  let camPos = clight.camPosAndTime.xyz;
  let toCam = camPos - worldPos;
  let dist = length(toCam);
  let V = toCam / max(dist, 0.001);
  let sunDir = clight.sunDirAndShadow.xyz;

  let sunCol = vec3<f32>(4.2, 3.9, 3.4);
  let lo = evalSunCookTorrance(N, V, sunDir, albedo, roughnessIn, normalVariance, vec3<f32>(0.04), sunCol, sunVis);

  let skyFill = vec3<f32>(0.14, 0.22, 0.34) * clamp(N.y * 0.5 + 0.5, 0.08, 1.0);
  let groundFill = vec3<f32>(0.16, 0.14, 0.12) * clamp(-N.y * 0.5 + 0.5, 0.0, 1.0);
  let indirect = (skyFill + groundFill) * albedo * aoCombined;
  var color = lo + indirect;

  let fogStart = 60.0;
  if (dist > fogStart) {
    let viewDir = -V;
    let haze = evalSceneHorizonHaze(normalize(vec3<f32>(viewDir.x, max(viewDir.y, 0.03), viewDir.z)), sunDir);
    let fogAmt = clamp((1.0 - exp(-(dist - fogStart) * 0.0018)) * 0.45, 0.0, 0.45);
    color = mix(color, haze * 0.55, fogAmt);
  }
  return color;
}

fn shadeSceneFloor(
  worldPos: vec3<f32>,
  clipXY: vec2<f32>,
  diffSrgb: vec3<f32>,
  norRaw: vec3<f32>,
  gtao: f32,
  sunDir: vec3<f32>,
  timeSec: f32
) -> vec3<f32> {
  _ = timeSec;
  let N = normalize(vec3<f32>(norRaw.x * 0.6, 1.0, norRaw.y * 0.6));
  let sunVis = sampleSceneShadowPCF(worldPos, N, sunDir, clipXY);
  let albedo = srgbToLinear(diffSrgb) * 0.72;
  return shadeSceneSurface(worldPos, N, albedo, 0.85, gtao, sunVis);
}
