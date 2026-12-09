import {decompress} from 'fzstd';
const table = Uint32Array.from({length:256},(_,n)=>{let c=n;for(let k=0;k<8;k++)c=c&1?0xedb88320^(c>>>1):c>>>1;return c>>>0;});
export function crc32(data){let c=0xffffffff;for(const b of data)c=table[(c^b)&255]^(c>>>8);return (c^0xffffffff)>>>0;}
export async function decodeBytes(data,method,size,crc,limit){
  if(!Number.isSafeInteger(size)||size<0||size>limit)throw new Error('ZIP entry exceeds its decoded byte limit');
  let out;
  if(method===0)out=data;
  else if(method===8){
    out=new Uint8Array(size);let offset=0;
    const reader=new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    for(;;){const {done,value}=await reader.read();if(done)break;if(offset+value.length>size){await reader.cancel();throw new Error('ZIP entry has an invalid decompressed size');}out.set(value,offset);offset+=value.length;}
    if(offset!==size)throw new Error('ZIP entry has an invalid decompressed size');
  }else if(method===93)out=decompress(data,new Uint8Array(size));
  else throw new Error('Unsupported ZIP compression method '+method);
  if(out.length!==size)throw new Error('ZIP entry size mismatch');
  if(crc32(out)!==crc)throw new Error('ZIP entry CRC32 mismatch');
  return out;
}
