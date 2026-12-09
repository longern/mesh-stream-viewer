// Use the browser's signal composition when available (older WebKit needs
// the small fallback). Release listeners for a completed individual read.
function combineSignals(a,b){
  if(!a||!b||a===b)return {signal:a||b,release:()=>{}};
  if(AbortSignal.any)return {signal:AbortSignal.any([a,b]),release:()=>{}};
  const controller=new AbortController(),relay=e=>controller.abort(e.target.reason);
  for(const s of [a,b]){if(s.aborted)controller.abort(s.reason);else s.addEventListener('abort',relay,{once:true});}
  return {signal:controller.signal,release:()=>{a.removeEventListener('abort',relay);b.removeEventListener('abort',relay);}};
}

// Only explicit single ranges: suffix ranges cause CORS preflights on some CDNs.
export function rangeSource(url,{fetch:request=globalThis.fetch,signal,maxReadBytes=256*1024*1024,cacheBytes=8*1024*1024}={}){
  let sizePromise,requests=0,bytes=0,pending=0,cacheSize=0;
  const cache=new Map();
  // A request remains pending until its body is consumed or cancelled.
  const checked=async(init,consume,requestSignal=signal)=>{requestSignal?.throwIfAborted();requests++;pending++;try{return await consume(await request(url,{...init,signal:requestSignal}));}finally{pending--;}};
  const payload=async(res,length)=>{
    const advertised=res.headers.get('Content-Length');
    if(advertised!==null&&Number(advertised)!==length){await res.body?.cancel();throw new Error('Archive response has the wrong byte count');}
    if(!res.body)throw new Error('Missing archive response body');
    const reader=res.body.getReader(),out=new Uint8Array(length);let at=0;
    for(;;){const {done,value}=await reader.read();if(done)break;bytes+=value.length;if(at+value.length>length){await reader.cancel();throw new Error('Archive response exceeds the requested interval');}out.set(value,at);at+=value.length;}
    if(at!==length)throw new Error('Truncated archive byte range');
    return out;
  };
  const discover=async()=>{
    const n=await checked({method:'HEAD'},head=>{
      const value=Number(head.headers.get('Content-Length'));
      return head.ok&&head.headers.has('Content-Length')&&Number.isSafeInteger(value)&&value>0?value:null;
    }).catch(error=>{if(signal?.aborted)throw error;return null;});
    if(n!==null)return n;
    return checked({headers:{Range:'bytes=0-0'}},async probe=>{
      const match=/^bytes 0-0\/(\d+)$/.exec(probe.headers.get('Content-Range')||'');
      const total=Number(match?.[1]);
      if(probe.status!==206||!Number.isSafeInteger(total)||total<=0){await probe.body?.cancel();throw new Error('The archive host must support HEAD with Content-Length, or expose Content-Range');}
      await payload(probe,1);return total;
    });
  };
  const size=()=>sizePromise??=discover();
  const read=async(offset,length,tileSignal)=>{
    const {signal:requestSignal,release}=combineSignals(signal,tileSignal);
    try{
      requestSignal?.throwIfAborted();
      // Size discovery is shared across tiles: never cancel another tile's HEAD.
      const total=await size();requestSignal?.throwIfAborted();
      if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(length)||length<0||offset>=total)throw new Error('Invalid archive byte range');
      length=Math.min(length,total-offset);
      if(length>maxReadBytes)throw new Error('Archive read exceeds the per-entry byte limit');
      if(!length)return new Uint8Array();
      for(const [key,c] of cache){if(offset>=c.start&&offset+length<=c.start+c.data.length){cache.delete(key);cache.set(key,c);return c.data.slice(offset-c.start,offset-c.start+length);}}
      const end=offset+length-1,range='bytes='+offset+'-'+end;
      const out=await checked({headers:{Range:range}},async res=>{
        if(res.status!==206){await res.body?.cancel();throw new Error('Archive streaming requires HTTP 206; this host returned '+res.status+' (the viewer will not download the whole archive)');}
        const cr=res.headers.get('Content-Range');
        if(cr&&cr!=='bytes '+offset+'-'+end+'/'+total){await res.body?.cancel();throw new Error('Archive Content-Range does not match the requested interval');}
        return payload(res,length);
      },requestSignal);
      requestSignal?.throwIfAborted();
      if(length<=cacheBytes){const old=cache.get(range);if(old)cacheSize-=old.data.length;cache.delete(range);cache.set(range,{start:offset,data:out});cacheSize+=length;while(cacheSize>cacheBytes){const key=cache.keys().next().value;cacheSize-=cache.get(key).data.length;cache.delete(key);}}
      return out.slice();
    }finally{release();}
  };
  return {async tail(n){const total=await size();const count=Math.min(n,total);return {bytes:await read(total-count,count),size:total};},read,stats:()=>({kind:'http',ranges:true,requests,bytes,pending,cachedBytes:cacheSize}),dispose(){cache.clear();cacheSize=0;}};
}
