import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Scene,Box3,Vector3,Mesh,MeshStandardMaterial,MeshBasicMaterial,MeshPhysicalMaterial,BoxGeometry,Points,PointsMaterial,Group,PCFShadowMap} from 'three';
import {createStudioLighting} from '../src/studio-lighting.mjs';

function fixture(){
 const scene=new Scene(),renderer={capabilities:{maxTextureSize:1024},shadowMap:{enabled:false,needsUpdate:false,autoUpdate:true}};
 const lighting=createStudioLighting(scene,renderer),lights=scene.children.filter(x=>x.isDirectionalLight);
 return {scene,renderer,lighting,key:lights[0],fill:lights[1]};
}
test('studio rig fits shadow camera and bias to arbitrary model-space bounds',()=>{
 const {scene,renderer,lighting,key,fill}=fixture();
 const box=new Box3(new Vector3(100,200,-50),new Vector3(106,208,-38)),center=box.getCenter(new Vector3()),radius=box.getSize(new Vector3()).length()/2;
 lighting.fit(box);
 assert.equal(scene.environmentIntensity,.23);
 assert.equal(renderer.shadowMap.type,PCFShadowMap);
 assert.equal(renderer.shadowMap.autoUpdate,false);
 assert.deepEqual(key.shadow.mapSize.toArray(),[1024,1024]);
 assert.deepEqual(key.target.position.toArray(),center.toArray());
 assert.deepEqual(fill.target.position.toArray(),center.toArray());
 assert.ok(Math.abs(key.position.distanceTo(center)-4*radius)<1e-9);
 assert.equal(key.shadow.camera.left,-1.12*radius);
 assert.equal(key.shadow.camera.far,7*radius);
 assert.equal(renderer.shadowMap.enabled,false);
 lighting.dispose();assert.equal(scene.children.length,0);
});
test('opaque surfaces cast and receive shadows; points and blended material remain compatible',()=>{
 const {lighting,renderer,key}=fixture(),geometry=new BoxGeometry(),group=new Group();
 const mesh=new Mesh(geometry,new MeshStandardMaterial()),blend=new Mesh(geometry,new MeshStandardMaterial({transparent:true,opacity:.5}));
 const glass=new Mesh(geometry,new MeshPhysicalMaterial({transmission:.8}));
 const mixed=new Mesh(geometry,[new MeshStandardMaterial(),new MeshStandardMaterial({transparent:true})]);
 const cutout=new Mesh(geometry,new MeshStandardMaterial({alphaTest:.5}));
 const unlit=new Mesh(geometry,new MeshBasicMaterial()),points=new Points(geometry,new PointsMaterial());
 group.add(blend,glass,mixed,points);
 lighting.prepare(group);
 assert.equal(renderer.shadowMap.enabled,false);
 assert.equal(key.castShadow,false);
 group.add(mesh,cutout,unlit);lighting.prepare(group);
 assert.equal(mesh.castShadow,true);assert.equal(mesh.receiveShadow,true);
 assert.equal(cutout.castShadow,true);assert.equal(unlit.receiveShadow,false);
 for(const x of [blend,glass,mixed,points]){assert.equal(x.castShadow,false);assert.equal(x.receiveShadow,false);}
 assert.equal(renderer.shadowMap.enabled,true);assert.equal(lighting.pending,true);
 renderer.shadowMap.needsUpdate=false;assert.equal(lighting.pending,false);
 lighting.invalidate();assert.equal(lighting.pending,true);
 lighting.dispose();
});
test('degenerate finite bounds retain usable shadow projection',()=>{
 const {lighting,key}=fixture(),box=new Box3(new Vector3(3,4,5),new Vector3(3,4,5));
 lighting.fit(box);
 assert.ok(key.shadow.camera.left<key.shadow.camera.right);
 assert.ok(key.shadow.camera.near<key.shadow.camera.far);
 lighting.dispose();
});
