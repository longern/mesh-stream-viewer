import originalShader from '../tools/vendor/webgpu-virtual-mesh/src/engine/shaders/render_mesh.wgsl?raw';

// Display-only neutral clay, requested by the user. Upstream geometry,
// quantization, LOD selection, culling, streaming and cache code are untouched.
const neutralClay = `fn shadeStudioPbr(worldPos: vec3<f32>, N: vec3<f32>, cavity: f32) -> vec3<f32> {
  let V = normalize(uniforms.camPosAndProjScale.xyz - worldPos);
  let albedo = vec3<f32>(0.68, 0.72, 0.74);
  let key = max(dot(N, normalize(vec3<f32>(0.65, 0.85, 0.6))), 0.0);
  let fill = max(dot(N, V), 0.0);
  let hemi = 0.5 + 0.5 * N.y;
  let diffuse = 0.24 + 0.48 * key + 0.24 * fill + 0.10 * hemi;
  let ao = mix(0.70, 1.0, clamp(cavity, 0.0, 1.0));
  return pow(acesFilm(albedo * diffuse * ao), vec3<f32>(1.0 / 2.2));
}`;
const expression=/fn shadeStudioPbr\([\s\S]*?\n\}/;
if(!expression.test(originalShader))throw new Error('Upstream display-material entry changed');
export default originalShader.replace(expression,neutralClay).replace(/fn fs_sky\([\s\S]*?\n\}/,`fn fs_sky(in: SkyOut) -> @location(0) vec4<f32> { return vec4<f32>(0.953, 0.957, 0.965, 1.0); }`);
