import './virtual.css';
import {modelUrl} from './model-source.mjs';
const root=document.documentElement;
root.dataset.viewerState='loading';
async function open(){
  const url=modelUrl(location.search,location.href);
  if(!url){root.dataset.viewerState='idle';return;}
  const {showTiles}=await import('./tiles-viewer.ts');
  await showTiles(document.querySelector<HTMLCanvasElement>('canvas')!,url.href);
}
open().catch(error=>{root.dataset.viewerState='error';console.error('MeshStream Viewer could not open this tileset.',error);});
