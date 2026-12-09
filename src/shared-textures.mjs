import {TextureLoader} from 'three';

// Share image sources across independently parsed glTF tiles. Source sharing lets
// Three.js reuse GPU textures while preserving each material's UV/sampler state.
// HTML images also remain valid when a neighbouring tile is disposed.
export class SharedTextures{
  constructor(tiles){
    this.tiles=tiles;this.sources=new Map();this.records=new Map();this.closed=false;
    this.onDispose=({tile})=>{this.records.delete(tile);queueMicrotask(()=>{if(!this.closed)tiles.recalculateBytesUsed();});};
    tiles.addEventListener('dispose-model',this.onDispose);
    tiles.calculateBytesUsed=(tile,scene)=>this.bytes(tile,scene);
  }
  plugin(parser){
    return {name:'MESHSTREAM_SHARED_IMAGES',
      beforeRoot:()=>{
        if(parser.textureLoader?.isImageBitmapLoader)parser.textureLoader=new TextureLoader(parser.options.manager).setCrossOrigin(parser.options.crossOrigin||'anonymous');
      },
      afterRoot:result=>{
        const seen=new Set();
        for(const scene of result.scenes||[result.scene])scene?.traverse(object=>{
          for(const material of object.material?(Array.isArray(object.material)?object.material:[object.material]):[]){
            for(const texture of Object.values(material)){
              if(!texture?.isTexture||seen.has(texture))continue;seen.add(texture);
              const index=parser.associations.get(texture)?.textures;
              const def=parser.json.textures?.[index];
              const imageIndex=def?.extensions?.KHR_texture_basisu?.source??def?.source;
              const image=parser.json.images?.[imageIndex],uri=image?.__meshstreamURI||image?.uri;
              if(!uri||/^(blob:|data:)/.test(uri))continue;
              const key=new URL(uri,parser.options.path||location.href).href;
              const existing=this.sources.get(key)?.deref();
              if(existing)texture.source=existing;else this.sources.set(key,new WeakRef(texture.source));
              if(this.sources.size>2048)this.sources.delete(this.sources.keys().next().value);
            }
          }
        });
      }
    };
  }
  bytes(tile,scene){
    if(!this.records.has(tile)&&scene){
      let geometryBytes=0;const geometries=new Set(),attributes=new Set(),textures=new Map();
      scene.traverse(object=>{
        if(object.geometry&&!geometries.has(object.geometry)){
          const g=object.geometry;geometries.add(g);
          for(const a of [...Object.values(g.attributes),g.index,...Object.values(g.morphAttributes).flat()]){
            if(!a)continue;const data=a.isInterleavedBufferAttribute?a.data:a;
            if(!attributes.has(data)){attributes.add(data);geometryBytes+=data.array?.byteLength||0;}
          }
        }
        for(const material of object.material?(Array.isArray(object.material)?object.material:[object.material]):[]){
          for(const t of Object.values(material)){
            if(!t?.isTexture||textures.has(t.source))continue;
            const image=t.image;
            let size;
            if(t.isCompressedTexture)size=t.mipmaps.reduce((n,m)=>n+(m.data?.byteLength||0),0);
            else size=(image?.width||0)*(image?.height||0)*4*(t.generateMipmaps?4/3:1);
            textures.set(t.source,size);
          }
        }
      });
      this.records.set(tile,{geometryBytes,textures});
    }
    const current=this.records.get(tile);if(!current)return 0;
    const accounted=new Set();let own=current.geometryBytes;
    for(const [other,r] of this.records){
      for(const [source,size] of r.textures)if(!accounted.has(source)){accounted.add(source);if(other===tile)own+=size;}
    }
    return Math.ceil(own);
  }
  dispose(){this.closed=true;this.tiles.removeEventListener('dispose-model',this.onDispose);this.records.clear();this.sources.clear();}
}
