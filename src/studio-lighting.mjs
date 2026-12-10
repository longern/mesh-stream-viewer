import {DirectionalLight,PCFShadowMap,Vector3} from 'three';

// Directional key and soft fill reveal actual surface relief without changing
// glTF material/texture data. Fit the shadow frustum to the model's world bounds.
export function createStudioLighting(scene,renderer){
  scene.environmentIntensity=.23;
  const key=new DirectionalLight(0xfff4e5,2.5),fill=new DirectionalLight(0xe8f0ff,.6);
  key.position.set(-3,4,3);fill.position.set(4,1,-2);
  scene.add(key,key.target,fill,fill.target);

  const shadowMap=renderer.shadowMap;
  shadowMap.type=PCFShadowMap;
  // Static, world-space lighting: re-render the shadow map only when the set
  // of displayed tiles (including their fade completion) changes.
  shadowMap.autoUpdate=false;
  const size=Math.min(2048,renderer.capabilities.maxTextureSize);
  key.shadow.mapSize.set(size,size);
  const invalidate=()=>{if(key.castShadow)shadowMap.needsUpdate=true;};
  const fit=box=>{
    const center=box.getCenter(new Vector3());
    const radius=Math.max(box.getSize(new Vector3()).length()/2,1e-6);
    key.target.position.copy(center);
    key.position.copy(center).add(new Vector3(-1,1.7,1.4).normalize().multiplyScalar(radius*4));
    fill.target.position.copy(center);
    fill.position.copy(center).add(new Vector3(1,.5,-.6).normalize().multiplyScalar(radius*4));
    const cam=key.shadow.camera;
    cam.left=cam.bottom=-1.12*radius;cam.right=cam.top=1.12*radius;
    cam.near=radius*.05;cam.far=radius*7;cam.updateProjectionMatrix();
    key.shadow.normalBias=radius*.0007;key.shadow.bias=-.0001;
    invalidate();
  };
  const prepare=content=>{
    let hasCaster=false;
    content?.traverse(object=>{
      if(!object.isMesh)return;
      const materials=(Array.isArray(object.material)?object.material:[object.material]).filter(Boolean);
      // Blended/transmissive surfaces cannot be represented by an opaque depth
      // shadow map. Alpha-cutout materials still cast their shape in Three.js.
      const opaque=materials.length>0&&materials.every(m=>!m.transparent&&!(m.transmission>0));
      const lit=materials.some(m=>m.isMeshStandardMaterial||m.isMeshLambertMaterial||m.isMeshPhongMaterial||m.isMeshToonMaterial);
      object.castShadow=opaque;
      object.receiveShadow=opaque&&lit;
      hasCaster||=opaque;
    });
    if(hasCaster){
      key.castShadow=true;
      shadowMap.enabled=true;
      invalidate();
    }
  };
  return {
    fit,prepare,invalidate,
    get pending(){return shadowMap.enabled&&key.castShadow&&shadowMap.needsUpdate;},
    dispose(){scene.remove(key,key.target,fill,fill.target);key.dispose();fill.dispose();}
  };
}
