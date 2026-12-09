import {test} from 'node:test';
import assert from 'node:assert/strict';
import {rangeSource} from '../src/range-source.mjs';
import {Archive3tz} from '../src/vendor/3tz/Archive3tz.js';
import {make3tz} from './archive/helpers.js';
import {crc32,decodeBytes} from '../src/archive-codec.mjs';
import {StreamingArchivePlugin} from '../src/archive-plugin.mjs';
import {SharedTextures} from '../src/shared-textures.mjs';
import {BoxGeometry,Mesh,MeshStandardMaterial,Texture,Group} from 'three';

function host(data,{rangeHeader=false,ignoreRange=false}={}){
 const calls=[];let cancelled=false;
 return {calls,get cancelled(){return cancelled;},fetch:async(url,init={})=>{
  calls.push({url,method:init.method||'GET',range:init.headers?.Range});
  if(init.method==='HEAD')return new Response(null,{headers:{'Content-Length':String(data.length)}});
  if(ignoreRange)return new Response(new ReadableStream({cancel(){cancelled=true;}}),{status:200});
  const m=/^bytes=(\d+)-(\d+)$/.exec(init.headers.Range);assert.ok(m);
  const a=Number(m[1]),b=Number(m[2]),headers={'Content-Length':String(b-a+1)};
  if(rangeHeader)headers['Content-Range']='bytes '+a+'-'+b+'/'+data.length;
  return new Response(data.slice(a,b+1),{status:206,headers});
 }};
}

test('HEAD plus explicit ranges works when CORS hides Content-Range, with no whole-file read',async()=>{
 const files=[{path:'tileset.json',data:'{"asset":{"version":"1.1"}}'},{path:'tile.glb',data:new Uint8Array([1,2,3])},{path:'unused.bin',data:new Uint8Array(1024*1024)}];
 const bytes=make3tz(files),server=host(bytes),url='https://cdn.example/scan.3tz?signature=a%2Bb';
 const source=rangeSource(url,{fetch:server.fetch}),archive=await Archive3tz.open(source);
 assert.deepEqual(await archive.read('tile.glb'),files[1].data);
 assert.ok(source.stats().bytes<bytes.length/2);
 assert.equal(server.calls[0].method,'HEAD');
 assert.ok(server.calls.every(c=>c.url===url));
 assert.ok(server.calls.filter(c=>c.method==='GET').every(c=>/^bytes=\d+-\d+$/.test(c.range)));
});

test('a host ignoring Range is refused before its full body is read',async()=>{
 const server=host(new Uint8Array(10000),{ignoreRange:true});
 await assert.rejects(rangeSource('https://cdn.example/a.3tz',{fetch:server.fetch}).read(0,10),/requires HTTP 206/);
 assert.equal(server.cancelled,true);
});

test('exposed mismatched ranges and excess response bytes are rejected',async()=>{
 for(const bad of ['range','size']){
  const fetch=async(_url,init={})=>init.method==='HEAD'?new Response(null,{headers:{'Content-Length':'100'}}):new Response(new Uint8Array(bad==='size'?20:10),{status:206,headers:bad==='range'?{'Content-Range':'bytes 5-14/100'}:{}});
  await assert.rejects(rangeSource('https://cdn.example/a.3tz',{fetch}).read(0,10),bad==='range'?/does not match/:/exceeds/);
 }
});

test('a host without HEAD can expose the one-byte length probe',async()=>{
 const data=new Uint8Array(100).map((_,i)=>i);
 const fetch=async(_url,init={})=>{
  if(init.method==='HEAD')return new Response(null,{status:405});
  const m=/^bytes=(\d+)-(\d+)$/.exec(init.headers.Range),a=+m[1],b=+m[2];
  return new Response(data.slice(a,b+1),{status:206,headers:{'Content-Range':'bytes '+a+'-'+b+'/100'}});
 };
 assert.deepEqual(await rangeSource('https://cdn.example/a.3tz',{fetch}).read(10,4),data.slice(10,14));
});

test('transport remains pending while the range body is arriving',async()=>{
 let body;
 const response=new Response(new ReadableStream({start(controller){body=controller;}}),{status:206});
 let responseDelivered;
 const delivered=new Promise(resolve=>{responseDelivered=resolve;});
 const source=rangeSource('https://cdn.example/a.3tz',{fetch:async(_url,init={})=>{
  if(init.method==='HEAD')return new Response(null,{headers:{'Content-Length':'100'}});
  responseDelivered();return response;
 }});
 const read=source.read(0,4);await delivered;
 assert.equal(source.stats().pending,1);
 body.enqueue(new Uint8Array([1,2,3,4]));body.close();
 assert.deepEqual(await read,new Uint8Array([1,2,3,4]));
 assert.equal(source.stats().pending,0);
});

test('Zstandard method 93 and ZIP CRC retain exact bytes; wrong CRC is refused',async()=>{
 const raw=new TextEncoder().encode('{"asset":{"version":"1.1"}}'),frame=new Uint8Array(9+raw.length);
 frame.set([0x28,0xb5,0x2f,0xfd,0x20,raw.length]);let n=(raw.length<<3)|1;
 frame.set([n&255,(n>>8)&255,(n>>16)&255],6);frame.set(raw,9);
 assert.deepEqual(await decodeBytes(frame,93,raw.length,crc32(raw),1024),raw);
 await assert.rejects(decodeBytes(frame,93,raw.length,0,1024),/CRC32/);
 await assert.rejects(decodeBytes(frame,93,raw.length,crc32(raw),4),/limit/);
});

test('relative glTF buffers and images resolve inside the archive; external resources stay external',async()=>{
 const plugin=new StreamingArchivePlugin(),base='https://cdn.example/a.3tz/';
 const bytes=new Uint8Array([1,2,3,4]);plugin.archives.set(base,Promise.resolve({read:async()=>bytes}));
 const parser={options:{path:base+'tiles/'},json:{buffers:[{uri:'../geometry/a.bin'}],images:[{uri:'../textures/color.jpg'},{uri:'https://images.example/normal.jpg'}]}};
 const hooks=plugin.gltfPlugin(parser);await hooks.beforeRoot();
 assert.match(parser.json.buffers[0].uri,/^blob:/);
 assert.deepEqual(new Uint8Array(await (await fetch(parser.json.buffers[0].uri)).arrayBuffer()),bytes);
 assert.match(parser.json.images[0].uri,/^blob:/);
 assert.equal(parser.json.images[1].uri,'https://images.example/normal.jpg');
 hooks.afterRoot();plugin.dispose();
});

test('shared textures count once across LODs and transfer cache ownership after eviction',()=>{
 const listeners=new Map(),tiles={addEventListener:(n,f)=>listeners.set(n,f),removeEventListener:n=>listeners.delete(n),recalculateBytesUsed:()=>{}};
 const shared=new SharedTextures(tiles),scenes=[];
 for(let i=0;i<2;i++){
  const texture=new Texture({width:4,height:4});texture.generateMipmaps=false;
  const scene=new Group();scene.add(new Mesh(new BoxGeometry(),new MeshStandardMaterial({map:texture})));
  const parser={options:{path:'https://cdn.example/a/'},json:{textures:[{source:0}],images:[{uri:'same.png'}]},associations:new Map([[texture,{textures:0}]])};
  shared.plugin(parser).afterRoot({scenes:[scene]});scenes.push({scene,texture});
 }
 assert.equal(scenes[0].texture.source,scenes[1].texture.source);
 const tileA={},tileB={},first=shared.bytes(tileA,scenes[0].scene),second=shared.bytes(tileB,scenes[1].scene);
 assert.equal(first-second,64);
 listeners.get('dispose-model')({tile:tileA});
 assert.equal(shared.bytes(tileB,scenes[1].scene),first);
 shared.dispose();
});

test('cancelling one archive range does not cancel other reads or poison the cache',async()=>{
 const data=new Uint8Array(1024*1024).map((_,i)=>i);
 let stalledSignal,stalledStart;
 const entered=new Promise(resolve=>{stalledStart=resolve;});
 let stall=true;
 const normal=host(data,{rangeHeader:true});
 const source=rangeSource('https://cdn.example/a.3tz',{fetch:async(url,init)=>{
  if(stall&&init.headers?.Range==='bytes=10-19'){
   stalledSignal=init.signal;
   const stream=new ReadableStream({start(c){
    init.signal.addEventListener('abort',()=>c.error(init.signal.reason),{once:true});
   }});
   stalledStart();return new Response(stream,{status:206,headers:{'Content-Length':'10'}});
  }
  return normal.fetch(url,init);
 }});
 const controller=new AbortController();
 const abandoned=source.read(10,10,controller.signal);
 const rejects=assert.rejects(abandoned,{name:'AbortError'});
 await entered;
 assert.equal(source.stats().pending,1);
 assert.deepEqual(await source.read(25,5),data.slice(25,30));
 controller.abort();await rejects;
 assert.equal(stalledSignal.aborted,true);assert.equal(source.stats().pending,0);
 stall=false;assert.deepEqual(await source.read(10,10),data.slice(10,20));
 await assert.rejects(source.read(10,10,controller.signal),{name:'AbortError'});
});

test('archive plugin forwards the upstream tile cancellation signal to entry reads',async()=>{
 const plugin=new StreamingArchivePlugin(),base='https://cdn.example/a.3tz/';
 const controller=new AbortController();
 let received;
 plugin.archives.set(base,Promise.resolve({read:async(path,signal)=>{assert.equal(path,'tile.glb');received=signal;signal.throwIfAborted();return new Uint8Array([1]);}}));
 const response=await plugin.fetchData(base+'tile.glb',{signal:controller.signal});
 assert.equal(response.status,200);assert.equal(received,controller.signal);
 controller.abort();
 await assert.rejects(plugin.fetchData(base+'tile.glb',{signal:controller.signal}),{name:'AbortError'});
 plugin.dispose();
});

test('entry-level cancellation propagates to the actual HTTP range signal',async()=>{
 const data=make3tz([{path:'tileset.json',data:'{}'},{path:'tile.glb',data:new Uint8Array(1024*1024) }]);
 const normal=host(data,{rangeHeader:true});
 const archiveController=new AbortController(),tileController=new AbortController();
 let entered,readStarted=new Promise(resolve=>{entered=resolve;});
 let block=false,requestSignal;
 const source=rangeSource('https://cdn.example/tile.3tz',{signal:archiveController.signal,cacheBytes:0,fetch:async(url,init)=>{
  if(block&&init.headers?.Range){
   requestSignal=init.signal;
   const body=new ReadableStream({start(c){init.signal.addEventListener('abort',()=>c.error(init.signal.reason),{once:true});}});
   entered();return new Response(body,{status:206});
  }
  return normal.fetch(url,init);
 }});
 const archive=await Archive3tz.open(source);block=true;
 const rejected=assert.rejects(archive.read('tile.glb',tileController.signal),{name:'AbortError'});
 await readStarted;tileController.abort();await rejected;
 assert.equal(requestSignal.aborted,true);assert.equal(archiveController.signal.aborted,false);
 assert.equal(source.stats().pending,0);
 block=false;assert.equal((await archive.read('tile.glb')).length,1024*1024);
});
