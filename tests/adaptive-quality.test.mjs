import {test} from 'node:test';
import assert from 'node:assert/strict';
import {AdaptiveQuality} from '../src/adaptive-quality.mjs';

test('slow startup gives first visible content bandwidth and refines on screen-space demand',()=>{
 const q=new AdaptiveQuality();
 assert.equal(q.target,16);assert.equal(q.jobs,1);
 q.update({now:0,transport:{bytes:0,pending:1},busy:true,rootReady:true});
 q.update({now:500,transport:{bytes:500_000,pending:1},busy:true,rootReady:true});
 assert.equal(q.rate,1_000_000);assert.equal(q.target,16);assert.equal(q.jobs,1);
 q.update({now:600,transport:{bytes:600_000,pending:1},visible:true,busy:true,rootReady:true});
 assert.equal(q.jobs,3);assert.equal(q.target,16);
 for(const target of [8,4,2,1]){
  q.update({now:700,transport:{bytes:600_000,pending:0},visible:true,rootReady:true});
  assert.equal(q.target,target);
 }
 assert.equal(q.canRefine,false);
});

test('fast measured transfer permits the final SSE without waiting for intermediate contents',()=>{
 const q=new AdaptiveQuality();
 q.update({now:0,transport:{bytes:0,pending:1},busy:true});
 q.update({now:40,transport:{bytes:500_000,pending:1},busy:true,rootReady:true});
 assert.equal(q.target,1);assert.equal(q.jobs,8);
});

test('no archive transfer measurements work with plain tilesets and contentless roots',()=>{
 const q=new AdaptiveQuality();
 for(const target of [8,4,2,1]){
  q.update({now:100,rootReady:true,visible:false});
  assert.equal(q.target,target);
 }
 assert.equal(q.rate,null);
});

test('motion and fading defer optional refinement but do not reduce existing detail',()=>{
 const q=new AdaptiveQuality();
 q.update({now:100,rootReady:true,visible:true,moving:true});assert.equal(q.target,16);
 q.update({now:110,rootReady:true,visible:true,fading:true});assert.equal(q.target,16);
 q.update({now:120,rootReady:true,visible:true});assert.equal(q.target,8);
 q.interact();assert.equal(q.target,8);
});

test('sustained rendering pressure and cache refusals back off without oscillating',()=>{
 const q=new AdaptiveQuality({downlink:50});
 assert.equal(q.target,1);
 for(let i=0;i<8;i++)q.update({now:i*50,rootReady:true,visible:true,frameMs:50});
 assert.equal(q.target,2);assert.equal(q.floor,2);
 for(let i=0;i<10;i++)q.update({now:500+i*16,rootReady:true,visible:true,frameMs:16});
 assert.equal(q.target,2);
 q.update({now:800,rootReady:true,visible:true,refused:1});assert.equal(q.target,4);
 q.interact();q.update({now:900,rootReady:true,visible:true});assert.equal(q.target,1);
});

test('loading jank and time spent offscreen do not trigger quality backoff',()=>{
 const q=new AdaptiveQuality({downlink:50});
 for(let i=0;i<20;i++)q.update({now:i*100,rootReady:true,visible:true,frameMs:100,busy:true});
 for(let i=0;i<10;i++)q.update({now:3000+i*1000,rootReady:true,visible:true,frameMs:1000});
 assert.equal(q.target,1);
});

test('data saver keeps progressive refinement even with high observed throughput',()=>{
 const q=new AdaptiveQuality({downlink:100,saveData:true});
 q.update({now:0,transport:{bytes:0,pending:1},busy:true});
 q.update({now:50,transport:{bytes:1_000_000,pending:1},busy:true,rootReady:true});
 assert.equal(q.target,16);assert.equal(q.fast,false);
});

test('actual slow transfer overrides optimistic browser hint before first paint',()=>{
 const q=new AdaptiveQuality({downlink:100});
 q.update({now:0,transport:{bytes:0,pending:1},busy:true});
 q.update({now:500,transport:{bytes:500_000,pending:1},busy:true,rootReady:true});
 assert.equal(q.target,16);assert.equal(q.jobs,1);
});

test('idle intervals are excluded from the next bandwidth sample',()=>{
 const q=new AdaptiveQuality();
 q.update({now:0,transport:{bytes:0,pending:1},busy:true});
 q.update({now:100,transport:{bytes:1_000_000,pending:0},rootReady:true});
 assert.equal(q.rate,10_000_000);
 q.idle();
 q.update({now:10000,transport:{bytes:1_000_000,pending:1},busy:true,rootReady:true});
 q.update({now:10100,transport:{bytes:2_000_000,pending:0},rootReady:true});
 assert.equal(q.rate,10_000_000);
});

test('latency-bound small ranges use greater native concurrency after first paint',()=>{
 const q=new AdaptiveQuality();
 q.update({now:0,transport:{bytes:0,pending:1,requests:1},busy:true});
 q.update({now:3000,transport:{bytes:400_000,pending:2,requests:14},busy:true,visible:true,rootReady:true});
 assert.equal(q.jobs,12);
 const large=new AdaptiveQuality();
 large.update({now:0,transport:{bytes:0,pending:1,requests:1},busy:true});
 large.update({now:3000,transport:{bytes:3_000_000,pending:2,requests:14},busy:true,visible:true,rootReady:true});
 assert.equal(large.jobs,3);
});
