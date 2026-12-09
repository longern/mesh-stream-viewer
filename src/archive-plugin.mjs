import {Tiles3tzPlugin} from './vendor/3tz/Tiles3tzPlugin.js';
import {Archive3tz} from './vendor/3tz/Archive3tz.js';
import {rangeSource} from './range-source.mjs';

const mime=path=>/\.ktx2$/i.test(path)?'image/ktx2':/\.png$/i.test(path)?'image/png':/\.jpe?g$/i.test(path)?'image/jpeg':/\.webp$/i.test(path)?'image/webp':/\.avif$/i.test(path)?'image/avif':'application/octet-stream';
export class StreamingArchivePlugin extends Tiles3tzPlugin{
  constructor(){super();this.sources=[];this.blobs=new Map();this.blobBytes=0;this.controller=new AbortController();}
  addURL(value){
    const url=new URL(value,location.href).href,base=url.split(/[?#]/)[0]+'/';
    if(!this.archives.has(base)){const source=rangeSource(url,{signal:this.controller.signal});this.sources.push(source);this.archives.set(base,Archive3tz.open(source));}
    return base+'tileset.json';
  }
  preprocessURL(url,tile){return tile===null&&/\.(3tz|3dtiles\.zip)$/i.test(String(url).split(/[?#]/)[0])?this.addURL(url):url;}
  async bytes(url,signal){
    const base=this.baseFor(url);if(!base)return null;
    const path=decodeURIComponent(url.slice(base.length).split(/[?#]/)[0]);
    return (await this.archives.get(base)).read(path,signal);
  }
  // Let upstream tile eviction/queued cancellation reach the actual HTTP
  // Range body. Shared glTF resources retain the archive-wide signal because
  // several live tiles may be awaiting the same resource.
  fetchData(url,options){
    if(!this.baseFor(url))return super.fetchData(url,options);
    return this.bytes(url,options?.signal).then(data=>{
      options?.signal?.throwIfAborted();
      return data===null?new Response(null,{status:404}):new Response(data,{status:200});
    });
  }
  async resource(url){
    if(!this.baseFor(url))return url;
    let item=this.blobs.get(url);
    if(!item){
      item={refs:0,size:0,promise:null};
      item.promise=this.bytes(url).then(data=>{if(!data)throw new Error('Missing archive resource '+new URL(url).pathname);item.size=data.length;this.blobBytes+=data.length;return URL.createObjectURL(new Blob([data],{type:mime(url)}));});
      this.blobs.set(url,item);
    }else{this.blobs.delete(url);this.blobs.set(url,item);}
    item.refs++;
    return item.promise;
  }
  release(url){
    const item=this.blobs.get(url);if(item)item.refs=Math.max(0,item.refs-1);
    for(const [key,value] of this.blobs){
      if(this.blobBytes<=64*1024*1024)break;
      if(value.refs)continue;
      this.blobBytes-=value.size;this.blobs.delete(key);value.promise.then(URL.revokeObjectURL,()=>{});
    }
  }
  gltfPlugin(parser){
    const used=[];
    return {name:'MESHSTREAM_ARCHIVE_RESOURCES',beforeRoot:async()=>{
      await Promise.all([...(parser.json.images||[]),...(parser.json.buffers||[])].map(async item=>{
        if(!item.uri||/^(data:|blob:)/i.test(item.uri))return;
        const url=new URL(item.uri,parser.options.path||location.href).href;
        item.__meshstreamURI=url;
        if(this.baseFor(url)){used.push(url);item.uri=await this.resource(url);}
      }));
    },afterRoot:()=>{for(const url of used)this.release(url);}};
  }
  attachLoader(loader){
    const original=loader.load.bind(loader),self=this;
    loader.load=function(url,onLoad,onProgress,onError){
      const absolute=new URL(url,location.href).href;
      if(!self.baseFor(absolute))return original(url,onLoad,onProgress,onError);
      this.manager.itemStart(absolute);
      self.bytes(absolute).then(data=>{
        if(!data)throw new Error('Missing archive glTF '+new URL(absolute).pathname);
        return this.parseAsync(data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength),new URL('./',absolute).href);
      }).then(onLoad,error=>{this.manager.itemError(absolute);onError?.(error);}).finally(()=>this.manager.itemEnd(absolute));
    };
  }
  stats(){return this.sources.reduce((sum,s)=>{const t=s.stats();sum.requests+=t.requests;sum.bytes+=t.bytes;sum.pending+=t.pending;return sum;},{requests:0,bytes:0,pending:0});}
  dispose(){
    this.controller.abort();for(const s of this.sources)s.dispose();
    for(const item of this.blobs.values())item.promise.then(URL.revokeObjectURL,()=>{});
    this.blobs.clear();this.blobBytes=0;super.dispose();
  }
}
