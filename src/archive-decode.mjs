import {decodeBytes} from './archive-codec.mjs';
let slots=[],queue=[],nextId=1;
function pump(){
  for(const slot of slots){
    if(slot.job||!queue.length)continue;
    const job=queue.shift();slot.job=job;
    slot.worker.postMessage({id:job.id,bytes:job.bytes,method:job.method,size:job.size,crc:job.crc,limit:job.limit},[job.bytes.buffer]);
  }
}
export function decodeEntry(data,method,size,crc,limit){
  if(typeof Worker==='undefined'||typeof window==='undefined')return decodeBytes(data,method,size,crc,limit);
  if(!slots.length){
    slots=Array.from({length:Math.min(2,navigator.hardwareConcurrency||2)},()=>{
      const slot={worker:new Worker(new URL('./archive-decode.worker.mjs',import.meta.url),{type:'module'}),job:null};
      slot.worker.onmessage=({data})=>{const job=slot.job;slot.job=null;if(job){if(data.error)job.reject(new Error(data.error));else job.resolve(data.bytes);}pump();};
      slot.worker.onerror=()=>{slot.job?.reject(new Error('Archive decoder worker failed'));slot.job=null;pump();};
      return slot;
    });
  }
  return new Promise((resolve,reject)=>{queue.push({id:nextId++,bytes:data.slice(),method,size,crc,limit,resolve,reject});pump();});
}
export function disposeArchiveDecoders(){
  for(const slot of slots){slot.worker.terminate();slot.job?.reject(new DOMException('Viewer closed','AbortError'));}
  for(const job of queue)job.reject(new DOMException('Viewer closed','AbortError'));
  slots=[];queue=[];
}
