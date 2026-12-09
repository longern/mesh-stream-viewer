// A screen-space policy over the upstream tile traversal, not a custom LOD
// hierarchy. All targets are framebuffer pixels and apply equally to arbitrary
// 3D Tiles / 3TZ data. No inspection of tile depth, content type or asset layout.
const TARGETS=[1,2,4,8,16];
const FAST_BYTES_PER_SECOND=4_000_000;
const SLOW_BYTES_PER_SECOND=2_000_000;

export class AdaptiveQuality{
  constructor({downlink=0,saveData=false}={}){
    this.target=16;this.floor=1;this.saveData=saveData;this.rate=null;
    this.fast=!saveData&&downlink>=FAST_BYTES_PER_SECOND*8/1_000_000;
    this.jobs=this.fast?8:1;
    if(this.fast)this.target=1;
    this.anchor=null;this.slowFrames=0;this.shown=false;
  }
  // The archive source counts bytes as they arrive, not just completed tiles.
  // Idle time is excluded; do not infer low bandwidth from missing API support.
  observe(now,{bytes=0,pending=0}={}){
    if(!this.anchor){this.anchor={now,bytes};return;}
    const elapsed=now-this.anchor.now,received=bytes-this.anchor.bytes;
    if(received>=128*1024&&elapsed>=16){
      const measured=received*1000/elapsed;
      this.rate=this.rate===null?measured:0.5*this.rate+0.5*measured;
      if(!this.saveData){
        if(this.rate>=FAST_BYTES_PER_SECOND)this.fast=true;
        else if(this.rate<=SLOW_BYTES_PER_SECOND)this.fast=false;
      }
      this.anchor={now,bytes};
    }else if(!pending){
      this.anchor={now,bytes};
    }
  }
  // A different viewpoint can be cheap again. Do not immediately discard the
  // currently displayed detail when interaction starts.
  interact(){this.floor=1;this.slowFrames=0;}
  idle(){this.anchor=null;}
  update({now,transport,visible=false,busy=false,rootReady=false,moving=false,fading=false,refused=0,frameMs=0}){
    const before=this.target,wasFast=this.fast;
    this.observe(now,transport);
    this.shown ||= visible;
    // Correct an overly optimistic network hint before the first picture,
    // without discarding already displayed detail if the connection changes.
    if(wasFast&&!this.fast&&!this.shown)this.target=16;
    // Small range responses (e.g. implicit subtrees or point-cloud tiles)
    // may be latency-bound rather than bandwidth-bound. Keep the native
    // queue fed in that case without flooding large geometry downloads.
    const completed=(transport?.requests||0)-(transport?.pending||0);
    const smallRanges=completed>=8&&transport.bytes/completed<128*1024;
    this.jobs=this.fast?8:visible?(smallRanges?12:3):1;
    // Only back off for sustained render pressure (not loading stalls or tab
    // suspension), or if the native LRU cannot admit requested tiles.
    if(visible&&!busy&&!fading&&frameMs>=40&&frameMs<250)this.slowFrames++;
    else this.slowFrames=0;
    if((refused>0&&!busy||this.slowFrames>=8)&&this.target<16){
      this.target=TARGETS[TARGETS.indexOf(this.target)+1];
      this.floor=this.target;this.slowFrames=0;
    }else if(rootReady&&!moving&&!fading&&this.target>this.floor){
      // A fast connection can go directly to the final quality. Otherwise
      // tighten the SSE only once current useful work has finished. Traversal
      // and priorities remain the renderer's (including contentless roots).
      if(this.fast)this.target=this.floor;
      else if(!busy)this.target=TARGETS[TARGETS.indexOf(this.target)-1];
    }
    return this.target!==before;
  }
  get canRefine(){return this.target>this.floor;}
}
