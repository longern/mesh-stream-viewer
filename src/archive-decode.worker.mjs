import {decodeBytes} from './archive-codec.mjs';
self.onmessage=async({data})=>{try{const bytes=await decodeBytes(data.bytes,data.method,data.size,data.crc,data.limit);self.postMessage({id:data.id,bytes},[bytes.buffer]);}catch(error){self.postMessage({id:data.id,error:error.message});}};
