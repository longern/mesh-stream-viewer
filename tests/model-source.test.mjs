import {test} from 'node:test';
import assert from 'node:assert/strict';
import {modelUrl, virtualModel, fitPose, clipPlanes} from '../src/model-source.mjs';

test('URL query preserves encoded credentials in signed query and resolves a relative model', () => {
  const signed='https://models.example/scan.viewer.json?signature=a+b/c=&expires=123';
  assert.equal(modelUrl('?url='+encodeURIComponent(signed), 'https://viewer.example/').href, signed);
  assert.equal(modelUrl('?url=%2Fmodels%2Fscan.json','https://viewer.example/').href,'https://viewer.example/models/scan.json');
  assert.throws(() => modelUrl('?url=javascript%3Aalert(1)', 'https://viewer.example/'));
  assert.throws(() => modelUrl('?url=', 'https://viewer.example/'));
  assert.throws(() => modelUrl('?url=https%3A%2F%2Fmodels.example%2Fscan.glb', 'https://viewer.example/'));
  assert.throws(() => modelUrl('?url=https%3A%2F%2Fmodels.example%2Fscan.gltf', 'https://viewer.example/'));
});

test('automatic clip range retains depth precision on a distant high-detail scan', () => {
  const bounds={min:[-2,-.5,-5],max:[2,1.5,5]};
  const pose=fitPose(bounds,390/844,46);
  const {near,far}=clipPlanes(bounds,pose);
  const radius=Math.hypot(...bounds.max.map((v,i)=>(v-bounds.min[i])/2));
  assert.ok(near < pose.distance-radius);
  assert.ok(far > pose.distance+radius);
  const depth=(z,n,f)=>Math.fround(f/(f-n)-f*n/((f-n)*z));
  // Two surfaces a millimeter apart collapsed under the previous near plane.
  assert.equal(depth(pose.distance,radius*.0001,radius*100),depth(pose.distance+.001,radius*.0001,radius*100));
  assert.notEqual(depth(pose.distance,near,far),depth(pose.distance+.001,near,far));
});

test('external virtual manifests resolve assets against the manifest URL', () => {
  const scan={format:'webgpu-virtual-mesh',version:1,assetId:'scan',baseUrl:'../assets/',bounds:{min:[-1,-1,-1],max:[1,1,1]},textures:{diffuse:'../textures/color.jpg',normal:'../textures/normal.jpg',arm:'../textures/arm.jpg'}};
  const result=virtualModel(scan,'https://models.example/library/models/model.viewer.json');
  assert.equal(result.baseUrl,'https://models.example/library/assets/');
  assert.equal(result.textures.diffuse,'https://models.example/library/textures/color.jpg');
  assert.throws(() => virtualModel({...scan, assetId:undefined},'https://models.example/scan.json'));
  assert.throws(() => virtualModel({...scan, bounds:{min:[0,0,0],max:[-1,1,1]}},'https://models.example/scan.json'));
  assert.throws(() => virtualModel({asset:{version:'1.1'},root:{}},'https://models.example/tileset.json'));
});

test('phone, tablet and desktop cameras contain flat and tall model bounds', () => {
  for (const bounds of [{min:[-2,-.5,-5],max:[2,1.5,5]},{min:[-1,-8,-1],max:[1,8,1]}]) {
    for (const aspect of [390/844, 768/1024, 1440/900]) {
      const p=fitPose(bounds,aspect), c=Math.cos(p.elevation),s=Math.sin(p.elevation),a=Math.sin(p.azimuth),b=Math.cos(p.azimuth);
      const forward=[c*a,s,c*b],right=[b,0,-a],up=[-s*a,c,-s*b];
      const dot=(v,w)=>v.reduce((sum,x,i)=>sum+x*w[i],0);
      for(let n=0;n<8;n++) {
        const v=bounds.min.map((x,i)=>(n&(1<<i)?bounds.max[i]:x)-p.target[i]);
        const depth=p.distance-dot(v,forward), tanY=Math.tan(p.fovYDeg*Math.PI/360);
        assert.ok(depth>0);
        assert.ok(Math.abs(dot(v,right)) < depth*tanY*aspect);
        assert.ok(Math.abs(dot(v,up)) < depth*tanY);
      }
    }
  }
});

test('missing URL stays idle without a built-in model fallback', () => {
  assert.equal(modelUrl('', 'https://viewer.example/'), null);
  assert.equal(modelUrl('?model=any', 'https://viewer.example/'), null);
});
