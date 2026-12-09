import type {VirtualMeshSceneDefinition} from '../tools/vendor/webgpu-virtual-mesh/src/engine/scene-types.ts';
import defaultHooks from '../tools/vendor/webgpu-virtual-mesh/src/engine/shaders/default_scene_hooks.wgsl?raw';

// Neutral gallery background only. The upstream UV/PBR material functions and
// the remote model's material maps remain unchanged.
const galleryHooks=defaultHooks
  .replace(/fn evalSceneSky\([\s\S]*?\n\}/,`fn evalSceneSky(dir:vec3<f32>, sunDir:vec3<f32>, timeSec:f32)->vec3<f32>{return vec3<f32>(0.953,0.957,0.965);}`)
  .replace(/fn evalSceneHorizonHaze\([\s\S]*?\n\}/,`fn evalSceneHorizonHaze(dir:vec3<f32>, sunDir:vec3<f32>)->vec3<f32>{return vec3<f32>(0.953,0.957,0.965);}`)
  .replace(/fn shadeSceneFloor\([\s\S]*?\n\}/,`fn shadeSceneFloor(worldPos:vec3<f32>, clipXY:vec2<f32>, diffSrgb:vec3<f32>, norRaw:vec3<f32>, gtao:f32, sunDir:vec3<f32>, timeSec:f32)->vec3<f32>{return vec3<f32>(0.953,0.957,0.965);}`);

export function texturedMeshScene(model:any):VirtualMeshSceneDefinition{
  const id=model.assetId;
  const lo=model.bounds.min,hi=model.bounds.max;
  const center=lo.map((v:number,i:number)=>(v+hi[i])/2) as [number,number,number];
  const radius=Math.hypot(...lo.map((v:number,i:number)=>(hi[i]-v)/2));
  return {
    id,title:id,badgeTitle:'',vis0Label:'',subtitle:'',
    // Only scene composition and lighting. Geometry, LOD construction and SSE remain defaults.
    // The procedural floor never samples these bindings. Reuse an already
    // loaded remote texture to avoid shipping or fetching placeholder assets.
    floorY:lo[1]-radius*.04,floorDiffUrl:model.textures.diffuse,floorNorUrl:model.textures.diffuse,
    shaderHooks:{materialAndEnvWgsl:galleryHooks,proceduralFloor:true},
    sunDir:[.55,.8,.45],volumetric:{beamColor:[1,1,1],strength:0,maxRayDist:radius*10},
    computeShadowBounds:()=>({focus:center,halfExtent:radius*1.3,depthRange:radius*6}),
    assets:[{id,diffUrl:model.textures.diffuse,norUrl:model.textures.normal,armUrl:model.textures.arm,hasUvs:true,poolBudgetMB:24,
      albedoTint:[1,1,1],roughnessScale:1,triScale:1,materialClass:0}],
    instances:[{assetId:id,pos:[0,0,0],rot:[0,0,0],scale:[1,1,1]}],bookmarks:[],tourKeyframes:[]
  };
}
