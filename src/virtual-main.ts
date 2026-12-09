import './virtual.css';
import {modelUrl, virtualModel} from './model-source.mjs';

const canvas = document.querySelector<HTMLCanvasElement>('canvas')!;
const root = document.documentElement;
root.dataset.viewerState = 'loading';

async function openModel() {
  const url = modelUrl(location.search, location.href);
  if (!url) {root.dataset.viewerState = 'idle'; return;}
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Model manifest HTTP ${response.status}`);
  const model = virtualModel(await response.json(), response.url);
  const {showVirtualMesh} = await import('./virtual-viewer.ts');
  await showVirtualMesh(canvas, model);
  root.dataset.viewerState = 'ready';
}

// No visible loading/error UI. Integrations and QA can inspect the DOM dataset.
openModel().catch(error => {
  root.dataset.viewerState = 'error';
  console.error('MeshStream Viewer could not open this model.', error);
});
