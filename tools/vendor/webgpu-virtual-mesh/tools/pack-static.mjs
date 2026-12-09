#!/usr/bin/env node
/**
 * Offline Static Site Packager for `webgpu-virtual-mesh` (`VGS1` / `VMS1` / `WMT1`).
 *
 * Transforms all compiled `.vgm` assets into a 100% server-free static deployment in `dist-static/`:
 *   - `static-assets/catalog.json`            (replaces `/api/assets`)
 *   - `static-assets/meta/<id>.vmt3.gz`       (VMS1: VMT3 + 3D-Hilbert page map + K static rANS codebooks + inline tiny assets)
 *   - `static-assets/meta/world_<wid>.wmeta.gz` (WMT1: 1-request bundled meta for all assets in a multi-asset world!)
 *   - `static-assets/vgs/<id>.vgs`            (3D-Hilbert-ordered, EM multi-codebook single-bitstream interleaved rANS4 + Order-1 pages)
 *   - `assets/*.jpg`                          (PBR textures copied cleanly)
 *   - `index.html`, `assets/*.js`, `*.css`    (production Vite bundle from `dist/`)
 *   - `_headers`                              (Netlify / NeuralColumn immutable CDN cache & CORS headers)
 *
 * ZERO server code required — works on NeuralColumn, Cloudflare Pages/R2, Netlify, GitHub Pages, S3, etc.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import module from 'node:module';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildVmt3MetaBuffer, listAssets } from './vgm-meta.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ASSETS_DIR = path.join(ROOT, 'assets');
const DIST_DIR = path.join(ROOT, 'dist');
const OUT_DIR = path.join(ROOT, 'dist-static');
const STATIC_DIR = path.join(OUT_DIR, 'static-assets');
const META_DIR = path.join(STATIC_DIR, 'meta');
const VGS_DIR = path.join(STATIC_DIR, 'vgs');
const TEX_DIR = path.join(STATIC_DIR, 'tex');
const TEX_CACHE_DIR = path.join(ROOT, '.cache', 'tex-avif');

const VMS1_MAGIC = 0x31534d56; // "VMS1"
const WMT1_MAGIC = 0x31544d57; // "WMT1"
const WTX1_MAGIC = 0x31585457; // "WTX1"
const VMZ8_MAGIC = 0x385a4d56; // "VMZ8"

const RANS4_BITS = 11;
const RANS4_M = 1 << RANS4_BITS; // 2048
const RANS4_L = 1 << 20;         // 1048576
const RANS1_BITS = 8;
const RANS1_M = 1 << RANS1_BITS; // 256
const RANS1_L = 1 << 20;         // 1048576
const RANS1_ALPHA = 6;
const R4_CHUNKS = [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18];
const INLINE_VGS_THRESHOLD = 64 * 1024; // inline entire .vgs inside VMS1 if <= 64 KB!

const VERIFY_ALL = process.argv.includes('--verify');

let _encScratch = new Uint8Array(2 * 1024 * 1024);
function ensureEncScratch(n) {
  if (_encScratch.length < n) _encScratch = new Uint8Array(n * 2);
  return _encScratch;
}

function hilbert3D(x, y, z, bits = 8) {
  const X = [x, y, z];
  const M = 1 << (bits - 1);
  for (let Q = M; Q > 1; Q >>= 1) {
    const P = Q - 1;
    for (let i = 0; i < 3; i++) {
      if (X[i] & Q) {
        X[0] ^= P;
      } else {
        const t = (X[0] ^ X[i]) & P;
        X[0] ^= t;
        X[i] ^= t;
      }
    }
  }
  for (let i = 1; i < 3; i++) X[i] ^= X[i - 1];
  let t = 0;
  for (let Q = M; Q > 1; Q >>= 1) {
    if (X[2] & Q) t ^= Q - 1;
  }
  for (let i = 0; i < 3; i++) X[i] ^= t;
  let idx = 0;
  for (let b = bits - 1; b >= 0; b--) {
    idx = (idx << 3) | (((X[0] >> b) & 1) << 2) | (((X[1] >> b) & 1) << 1) | ((X[2] >> b) & 1);
  }
  return idx;
}

function normalizeFreqs(counts, countOff, alpha, total, M) {
  const freqs = new Uint16Array(alpha);
  if (total === 0) {
    freqs[0] = M;
    return freqs;
  }
  let sum = 0;
  let maxS = 0;
  const scale = M / total;
  for (let s = 0; s < alpha; s++) {
    const c = counts[countOff + s];
    if (c > 0) {
      let f = (c * scale + 0.5) | 0;
      if (f < 1) f = 1;
      freqs[s] = f;
      sum += f;
      if (f > freqs[maxS]) maxS = s;
    }
  }
  while (sum > M) {
    let best = maxS;
    let bestScore = 1e30;
    for (let s = 0; s < alpha; s++) {
      const f = freqs[s];
      if (f > 1) {
        const sc = counts[countOff + s] / (f * (f - 1));
        if (sc < bestScore) {
          bestScore = sc;
          best = s;
        }
      }
    }
    freqs[best]--;
    sum--;
  }
  while (sum < M) {
    let best = maxS;
    let bestScore = -1;
    for (let s = 0; s < alpha; s++) {
      const f = freqs[s];
      if (f > 0) {
        const sc = counts[countOff + s] / (f * (f + 1));
        if (sc > bestScore) {
          bestScore = sc;
          best = s;
        }
      }
    }
    freqs[best]++;
    sum++;
  }
  return freqs;
}

function buildCodebook(pagesSubset) {
  const shiftLim4 = (RANS4_L >>> RANS4_BITS) << 8;
  const shiftLim1 = (RANS1_L >>> RANS1_BITS) << 8;

  const r4Freqs = new Array(19).fill(null);
  const r4Cum = new Array(19).fill(null);
  const r4InvF = new Array(19).fill(null);
  const r4Lim = new Array(19).fill(null);
  const r4Costs = new Array(19).fill(null);

  for (const k of R4_CHUNKS) {
    const counts = new Uint32Array(256);
    let total = 0;
    for (const pg of pagesSubset) {
      const ch = pg.chunks[k];
      for (let i = 0; i < ch.length; i++) {
        counts[ch[i]]++;
        total++;
      }
    }
    if (total === 0) continue;
    const freqs = normalizeFreqs(counts, 0, 256, total, RANS4_M);
    const cum = new Uint16Array(256);
    const invF = new Float64Array(256);
    const lim = new Uint32Array(256);
    const costs = new Float64Array(256);
    let acc = 0;
    for (let s = 0; s < 256; s++) {
      const f = freqs[s];
      cum[s] = acc;
      acc += f;
      if (f > 0) {
        invF[s] = 1.0 / f;
        lim[s] = shiftLim4 * f;
        costs[s] = Math.log2(RANS4_M / f);
      } else {
        costs[s] = 1e9;
      }
    }
    r4Freqs[k] = freqs;
    r4Cum[k] = cum;
    r4InvF[k] = invF;
    r4Lim[k] = lim;
    r4Costs[k] = costs;
  }

  const c1 = new Uint32Array(36);
  const tot = new Uint32Array(6);
  for (const pg of pagesSubset) {
    const ch = pg.chunks[1];
    let prev = 0;
    for (let i = 0; i < ch.length; i++) {
      const s = ch[i];
      c1[prev * 6 + s]++;
      tot[prev]++;
      prev = s;
    }
  }
  const r1Freqs = new Uint16Array(36);
  const r1Cum = new Uint16Array(36);
  const r1InvF = new Float64Array(36);
  const r1Lim = new Uint32Array(36);
  const r1Costs = new Float64Array(36);
  for (let c = 0; c < 6; c++) {
    const fArr = normalizeFreqs(c1, c * 6, 6, tot[c], RANS1_M);
    let acc = 0;
    for (let s = 0; s < 6; s++) {
      const idx = c * 6 + s;
      const f = fArr[s];
      r1Freqs[idx] = f;
      r1Cum[idx] = acc;
      acc += f;
      if (f > 0) {
        r1InvF[idx] = 1.0 / f;
        r1Lim[idx] = shiftLim1 * f;
        r1Costs[idx] = Math.log2(RANS1_M / f);
      } else {
        r1Costs[idx] = 1e9;
      }
    }
  }

  return { r4Freqs, r4Cum, r4InvF, r4Lim, r4Costs, r1Freqs, r1Cum, r1InvF, r1Lim, r1Costs };
}

function estimatePageCost(pg, cb) {
  let r4Bits = 0;
  for (const k of R4_CHUNKS) {
    const ch = pg.chunks[k];
    if (ch.length === 0) continue;
    const costs = cb.r4Costs[k];
    if (!costs) return 1e15;
    for (let i = 0; i < ch.length; i++) {
      const c = costs[ch[i]];
      if (c > 1e8) return 1e15;
      r4Bits += c;
    }
  }
  let r1Bits = 0;
  const eb = pg.chunks[1];
  let prev = 0;
  for (let i = 0; i < eb.length; i++) {
    const s = eb[i];
    const c = cb.r1Costs[prev * 6 + s];
    if (c > 1e8) return 1e15;
    r1Bits += c;
    prev = s;
  }
  return r4Bits + r1Bits;
}

function serializeCodebooks(cbs) {
  const bytes = [];
  for (const cb of cbs) {
    for (const k of R4_CHUNKS) {
      const freqs = cb.r4Freqs[k];
      if (!freqs) {
        bytes.push(0);
        continue;
      }
      let nSym = 0;
      for (let s = 0; s < 256; s++) if (freqs[s] > 0) nSym++;
      bytes.push(1, nSym - 1);
      for (let s = 0; s < 256; s++) {
        const f = freqs[s];
        if (f > 0) {
          bytes.push(s);
          if (f < 128) bytes.push(f);
          else bytes.push((f & 0x7f) | 0x80, f >>> 7);
        }
      }
    }
    for (let c = 0; c < 6; c++) {
      let mask = 0;
      for (let s = 0; s < 6; s++) if (cb.r1Freqs[c * 6 + s] > 0) mask |= 1 << s;
      bytes.push(mask);
      for (let s = 0; s < 6; s++) {
        const f = cb.r1Freqs[c * 6 + s];
        if (f > 0) bytes.push(f - 1);
      }
    }
  }
  return Buffer.from(bytes);
}

function writeUvarint(arr, v) {
  while (v >= 0x80) {
    arr.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  arr.push(v & 0x7f);
}

function encodeVgs1Page(pg, cbIdx, cb) {
  // 1. Interleaved 4-way rANS4 across all R4_CHUNKS in REVERSE order!
  let r4TotalSyms = 0;
  for (const k of R4_CHUNKS) r4TotalSyms += pg.chunks[k].length;

  let r4StateBuf = null;
  let r4PaySlice = null;
  if (r4TotalSyms > 0) {
    const scratch = ensureEncScratch(r4TotalSyms * 2 + 256);
    let wPos = scratch.length;
    let x0 = RANS4_L, x1 = RANS4_L, x2 = RANS4_L, x3 = RANS4_L;
    let gIdx = r4TotalSyms - 1;

    for (let ci = R4_CHUNKS.length - 1; ci >= 0; ci--) {
      const k = R4_CHUNKS[ci];
      const ch = pg.chunks[k];
      if (ch.length === 0) continue;
      const freqs = cb.r4Freqs[k];
      const cum = cb.r4Cum[k];
      const invF = cb.r4InvF[k];
      const limArr = cb.r4Lim[k];

      for (let j = ch.length - 1; j >= 0; j--) {
        const sym = ch[j];
        const f = freqs[sym];
        const c = cum[sym];
        const lim = limArr[sym];
        const iv = invF[sym];
        const lane = gIdx & 3;
        let x = lane === 0 ? x0 : lane === 1 ? x1 : lane === 2 ? x2 : x3;
        while (x >= lim) {
          scratch[--wPos] = x & 0xff;
          x >>>= 8;
        }
        let q = (x * iv) | 0;
        let r = x - Math.imul(q, f);
        if (r >= f) {
          q++;
          r -= f;
        }
        x = (q << RANS4_BITS) + r + c;
        if (lane === 0) x0 = x;
        else if (lane === 1) x1 = x;
        else if (lane === 2) x2 = x;
        else x3 = x;
        gIdx--;
      }
    }

    r4StateBuf = Buffer.allocUnsafe(16);
    r4StateBuf.writeUInt32LE(x0 >>> 0, 0);
    r4StateBuf.writeUInt32LE(x1 >>> 0, 4);
    r4StateBuf.writeUInt32LE(x2 >>> 0, 8);
    r4StateBuf.writeUInt32LE(x3 >>> 0, 12);
    r4PaySlice = Buffer.from(scratch.subarray(wPos));
  }

  // 2. Order-1 rANS for chunk 1 (sEb) in REVERSE order!
  const eb = pg.chunks[1];
  let r1StateBuf = null;
  let r1PaySlice = null;
  if (eb.length > 0) {
    const scratch = ensureEncScratch(eb.length * 2 + 256);
    let wPos = scratch.length;
    let x = RANS1_L;
    for (let i = eb.length - 1; i >= 0; i--) {
      const ctx = i === 0 ? 0 : eb[i - 1];
      const sym = eb[i];
      const idx = ctx * 6 + sym;
      const f = cb.r1Freqs[idx];
      const lim = cb.r1Lim[idx];
      while (x >= lim) {
        scratch[--wPos] = x & 0xff;
        x >>>= 8;
      }
      let q = (x * cb.r1InvF[idx]) | 0;
      let r = x - Math.imul(q, f);
      if (r >= f) {
        q++;
        r -= f;
      }
      x = (q << RANS1_BITS) + r + cb.r1Cum[idx];
    }
    r1StateBuf = Buffer.allocUnsafe(4);
    r1StateBuf.writeUInt32LE(x >>> 0, 0);
    r1PaySlice = Buffer.from(scratch.subarray(wPos));
  }

  // 3. Assemble compact VGS1 page record!
  const hdr = [cbIdx];
  for (let k = 0; k < 20; k++) writeUvarint(hdr, pg.chunks[k].length);
  writeUvarint(hdr, r4PaySlice ? r4PaySlice.length : 0);
  writeUvarint(hdr, r1PaySlice ? r1PaySlice.length : 0);

  const parts = [Buffer.from(hdr)];
  if (r4StateBuf) parts.push(r4StateBuf, r4PaySlice);
  if (r1StateBuf) parts.push(r1StateBuf, r1PaySlice);
  if (pg.chunks[19].length > 0) parts.push(pg.chunks[19]);
  return Buffer.concat(parts);
}

// Self-verifying exact decoder check matching `src/engine/vgs-codec.ts` byte-for-byte!
function verifyEncodedPage(record, pg, cb) {
  let p = 0;
  p++; // cbIdx
  const lens = new Uint32Array(20);
  let r4Total = 0;
  for (let k = 0; k < 20; k++) {
    let v = 0, sh = 0, b;
    do { b = record[p++]; v |= (b & 0x7f) << sh; sh += 7; } while (b & 0x80);
    lens[k] = v;
    if (v !== pg.chunks[k].length) throw new Error(`Len mismatch stream ${k}`);
    if (k !== 1 && k !== 19) r4Total += v;
  }
  let r4PayLen = 0, sh = 0, b;
  do { b = record[p++]; r4PayLen |= (b & 0x7f) << sh; sh += 7; } while (b & 0x80);
  let r1PayLen = 0; sh = 0;
  do { b = record[p++]; r1PayLen |= (b & 0x7f) << sh; sh += 7; } while (b & 0x80);

  // Build quick LUTs on cb if not cached
  if (!cb._vLuts) {
    cb._vLuts = new Array(19).fill(null);
    for (const k of R4_CHUNKS) {
      if (!cb.r4Freqs[k]) continue;
      const lut = new Uint32Array(RANS4_M);
      let acc = 0;
      for (let s = 0; s < 256; s++) {
        const f = cb.r4Freqs[k][s];
        for (let j = 0; j < f; j++) lut[acc + j] = s | (f << 8) | (j << 20);
        acc += f;
      }
      cb._vLuts[k] = lut;
    }
    const r1 = new Uint32Array(6 * 256);
    for (let c = 0; c < 6; c++) {
      let acc = 0;
      for (let s = 0; s < 6; s++) {
        const f = cb.r1Freqs[c * 6 + s];
        for (let j = 0; j < f; j++) r1[(c << 8) + acc + j] = s | (f << 4) | (j << 16);
        acc += f;
      }
    }
    cb._vR1 = r1;
  }

  if (r4Total > 0) {
    let x0 = record.readUInt32LE(p);
    let x1 = record.readUInt32LE(p + 4);
    let x2 = record.readUInt32LE(p + 8);
    let x3 = record.readUInt32LE(p + 12);
    p += 16;
    const r4End = p + r4PayLen;
    let gIdx = 0;
    for (const k of R4_CHUNKS) {
      const ch = pg.chunks[k];
      if (ch.length === 0) continue;
      const lut = cb._vLuts[k];
      for (let j = 0; j < ch.length; j++) {
        const lane = gIdx & 3;
        let x = lane === 0 ? x0 : lane === 1 ? x1 : lane === 2 ? x2 : x3;
        const e = lut[x & 2047];
        const sym = e & 0xff;
        if (sym !== ch[j]) throw new Error(`rANS4 byte mismatch stream=${k} j=${j}: got ${sym} expected ${ch[j]}`);
        x = (Math.imul((e >>> 8) & 0xfff, x >>> 11) + (e >>> 20)) | 0;
        if (x < RANS4_L) {
          x = (x << 8) | record[p++];
          if (x < RANS4_L) x = (x << 8) | record[p++];
        }
        if (lane === 0) x0 = x; else if (lane === 1) x1 = x; else if (lane === 2) x2 = x; else x3 = x;
        gIdx++;
      }
    }
    if (p !== r4End || x0 !== RANS4_L || x1 !== RANS4_L || x2 !== RANS4_L || x3 !== RANS4_L) {
      throw new Error(`rANS4 end-state mismatch: p=${p}/${r4End} x=[${x0},${x1},${x2},${x3}]`);
    }
  }

  const eb = pg.chunks[1];
  if (eb.length > 0) {
    let x = record.readUInt32LE(p);
    p += 4;
    const r1End = p + r1PayLen;
    let ctx = 0;
    for (let i = 0; i < eb.length; i++) {
      const e = cb._vR1[(ctx << 8) | (x & 0xff)];
      const sym = e & 0xf;
      if (sym !== eb[i]) throw new Error(`rANS1 byte mismatch i=${i}`);
      ctx = sym;
      x = (Math.imul((e >>> 4) & 0x1ff, x >>> 8) + (e >>> 16)) | 0;
      if (x < RANS1_L) {
        x = (x << 8) | record[p++];
        if (x < RANS1_L) x = (x << 8) | record[p++];
      }
    }
    if (p !== r1End || x !== RANS1_L) throw new Error(`rANS1 end-state mismatch: p=${p}/${r1End} x=${x}`);
  }
  const rb = pg.chunks[19];
  for (let i = 0; i < rb.length; i++) {
    if (record[p + i] !== rb[i]) throw new Error(`RawBits mismatch at ${i}`);
  }
}

function packSingleAsset(assetId, writeStandaloneMeta = false) {
  const vgmPath = path.join(ASSETS_DIR, `${assetId}.vgm`);
  const buf = fs.readFileSync(vgmPath);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  const flags = dv.getUint32(8, true);
  const totalPages = dv.getUint32(16, true);
  const rootPages = dv.getUint32(20, true);
  const cmOff = Number(dv.getBigUint64(80, true));
  const ptOff = Number(dv.getBigUint64(88, true));

  const hasUvs = (flags & 8) !== 0;
  const posBits = (flags >>> 8) & 31;
  const vgsFlags = (hasUvs ? 1 : 0) | (posBits === 15 ? 2 : 0) | 16; // 16 = VMZ8

  // 1. Build VMT3 metadata prefix + root pages
  const lastRootOff = Number(dv.getBigUint64(ptOff + (rootPages - 1) * 32, true));
  const lastRootSz = dv.getUint32(ptOff + (rootPages - 1) * 32 + 8, true);
  const vmt3Buf = buildVmt3MetaBuffer(buf.subarray(0, lastRootOff + lastRootSz));

  // 2. Parse all non-root VMZ8 pages + compute centroids for 3D-Hilbert layout!
  const nonRoot = [];
  let minX = 1e9, minY = 1e9, minZ = 1e9, maxX = -1e9, maxY = -1e9, maxZ = -1e9;
  for (let p = rootPages; p < totalPages; p++) {
    const po = ptOff + p * 32;
    const byteOff = Number(dv.getBigUint64(po, true));
    const byteSize = dv.getUint32(po + 8, true);
    const cStart = dv.getUint32(po + 16, true);
    const cCnt = dv.getUint32(po + 20, true);
    const lod = dv.getUint32(po + 28, true);
    const blob = buf.subarray(byteOff, byteOff + byteSize);
    if (blob.readUInt32LE(0) !== VMZ8_MAGIC) {
      throw new Error(`Expected VMZ8 in ${assetId} page ${p}`);
    }
    const chunks = new Array(20);
    const clHdrLen = cCnt * 2;
    chunks[0] = blob.subarray(92, 92 + clHdrLen);
    let off = 92 + clHdrLen;
    for (let s = 0; s < 19; s++) {
      const slen = blob.readUInt32LE(16 + s * 4);
      chunks[1 + s] = blob.subarray(off, off + slen);
      off += slen;
    }
    let sx = 0, sy = 0, sz = 0;
    for (let c = cStart; c < cStart + cCnt; c++) {
      const o = cmOff + c * 80;
      sx += dv.getFloat32(o, true);
      sy += dv.getFloat32(o + 4, true);
      sz += dv.getFloat32(o + 8, true);
    }
    const cx = sx / Math.max(1, cCnt);
    const cy = sy / Math.max(1, cCnt);
    const cz = sz / Math.max(1, cCnt);
    if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
    if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
    if (cz < minZ) minZ = cz; if (cz > maxZ) maxZ = cz;
    nonRoot.push({ pid: p, lod, cx, cy, cz, chunks });
  }

  // 3. Compute 3D-Hilbert physical ordering: (LOD descending, Hilbert3D(centroid) ascending)!
  const extX = Math.max(1e-5, maxX - minX);
  const extY = Math.max(1e-5, maxY - minY);
  const extZ = Math.max(1e-5, maxZ - minZ);
  for (const pg of nonRoot) {
    const ix = Math.min(255, Math.max(0, Math.floor(((pg.cx - minX) / extX) * 255)));
    const iy = Math.min(255, Math.max(0, Math.floor(((pg.cy - minY) / extY) * 255)));
    const iz = Math.min(255, Math.max(0, Math.floor(((pg.cz - minZ) / extZ) * 255)));
    pg.hilbert = hilbert3D(ix, iy, iz, 8);
  }
  nonRoot.sort((a, b) => (b.lod - a.lod) || (a.hilbert - b.hilbert) || (a.pid - b.pid));

  // 4. Train K = 1..5 EM-refined static codebooks (codebook 0 = global fallback covering 100% alphabet!)
  const cbs = [];
  if (nonRoot.length > 0) {
    const cbGlobal = buildCodebook(nonRoot);
    cbs.push(cbGlobal);
    if (nonRoot.length >= 64) {
      const seeds = [
        nonRoot.filter((p) => p.lod === 0),
        nonRoot.filter((p) => p.lod === 1),
        nonRoot.filter((p) => p.lod >= 2 && p.lod <= 3),
        nonRoot.filter((p) => p.lod >= 4),
      ];
      for (const s of seeds) {
        if (s.length >= 8) cbs.push(buildCodebook(s));
      }
      // 2 iterations of EM refinement on specialized codebooks 1..K-1
      for (let iter = 0; iter < 2; iter++) {
        const groups = cbs.map(() => []);
        for (const pg of nonRoot) {
          let best = 0;
          let bestC = 1e18;
          for (let c = 0; c < cbs.length; c++) {
            const cst = estimatePageCost(pg, cbs[c]);
            if (cst < bestC) {
              bestC = cst;
              best = c;
            }
          }
          groups[best].push(pg);
        }
        for (let c = 1; c < cbs.length; c++) {
          if (groups[c].length >= 8) cbs[c] = buildCodebook(groups[c]);
        }
      }
    }
  } else {
    cbs.push(buildCodebook([]));
  }

  // 5. Encode every non-root page in physical 3D-Hilbert order into `.vgs`!
  const physRecords = new Array(nonRoot.length);
  const physToPid = new Uint32Array(nonRoot.length);
  const physBytes = new Uint32Array(nonRoot.length);
  let totalVgsBytes = 0;
  for (let i = 0; i < nonRoot.length; i++) {
    const pg = nonRoot[i];
    let bestC = 0;
    let bestCost = 1e18;
    for (let c = 0; c < cbs.length; c++) {
      const cst = estimatePageCost(pg, cbs[c]);
      if (cst < bestCost) {
        bestCost = cst;
        bestC = c;
      }
    }
    const rec = encodeVgs1Page(pg, bestC, cbs[bestC]);
    if (VERIFY_ALL || i === 0 || i === nonRoot.length - 1 || i % 37 === 0) {
      verifyEncodedPage(rec, pg, cbs[bestC]);
    }
    physRecords[i] = rec;
    physToPid[i] = pg.pid;
    physBytes[i] = rec.length;
    totalVgsBytes += rec.length;
  }

  const vgsBuf = Buffer.concat(physRecords);
  const cbBlob = serializeCodebooks(cbs);
  const shouldInline = vgsBuf.length <= INLINE_VGS_THRESHOLD;

  // 6. Build VMS1 container: Header(32B) + VMT3 + physToPid + physBytes + cbBlob + [optional inlineVgs]
  const hdr = Buffer.allocUnsafe(32);
  hdr.writeUInt32LE(VMS1_MAGIC, 0);
  hdr.writeUInt32LE(vmt3Buf.length, 4);
  hdr.writeUInt32LE(vgsFlags, 8);
  hdr.writeUInt32LE(totalPages, 12);
  hdr.writeUInt32LE(rootPages, 16);
  hdr.writeUInt32LE(cbs.length, 20);
  hdr.writeUInt32LE(shouldInline ? vgsBuf.length : 0, 24);
  hdr.writeUInt32LE(cbBlob.length, 28);

  const vmsParts = [
    hdr,
    vmt3Buf,
    Buffer.from(physToPid.buffer, physToPid.byteOffset, physToPid.byteLength),
    Buffer.from(physBytes.buffer, physBytes.byteOffset, physBytes.byteLength),
    cbBlob,
  ];
  if (shouldInline) vmsParts.push(vgsBuf);
  const vms1Buf = Buffer.concat(vmsParts);
  const vms1Gz = writeStandaloneMeta ? zlib.gzipSync(vms1Buf, { level: 9 }) : null;

  if (vms1Gz) {
    fs.writeFileSync(path.join(META_DIR, `${assetId}.vmt3.gz`), vms1Gz);
  }
  if (!shouldInline) {
    fs.writeFileSync(path.join(VGS_DIR, `${assetId}.vgs`), vgsBuf);
  }

  return {
    assetId,
    rawVgmBytes: buf.length,
    vgsBytes: vgsBuf.length,
    inlined: shouldInline,
    metaGzBytes: vms1Gz ? vms1Gz.length : 0,
    vms1Buf,
    numCodebooks: cbs.length,
    pages: nonRoot.length,
  };
}

function extractWorldAssets(sceneFile) {
  const txt = fs.readFileSync(path.join(ROOT, 'src/world', sceneFile), 'utf8');
  const ids = [];
  const seen = new Set();
  for (const m of txt.matchAll(/\bid:\s*'([a-z0-9_]+)'/g)) {
    const id = m[1];
    if (id.includes('_') && fs.existsSync(path.join(ASSETS_DIR, `${id}.vgm`)) && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

function buildWmt1Bundle(worldId, assetIds, vmsMap) {
  const parts = [];
  const top = Buffer.allocUnsafe(8);
  top.writeUInt32LE(WMT1_MAGIC, 0);
  top.writeUInt32LE(assetIds.length, 4);
  parts.push(top);

  for (const id of assetIds) {
    const vms1Buf = vmsMap.get(id);
    if (!vms1Buf) throw new Error(`Missing VMS1 for ${id} in world ${worldId}`);
    const idBuf = Buffer.from(id, 'utf8');
    const idPad = (idBuf.length + 3) & ~3;
    const eh = Buffer.alloc(4 + idPad + 4);
    eh.writeUInt16LE(idBuf.length, 0);
    idBuf.copy(eh, 4);
    eh.writeUInt32LE(vms1Buf.length, 4 + idPad);
    parts.push(eh, vms1Buf);
    const vPad = (4 - (vms1Buf.length & 3)) & 3;
    if (vPad > 0) parts.push(Buffer.alloc(vPad));
  }
  const raw = Buffer.concat(parts);
  const gz = zlib.gzipSync(raw, { level: 9 });
  fs.writeFileSync(path.join(META_DIR, `world_${worldId}.wmeta.gz`), gz);
  return gz.length;
}

async function copyDirRecursive(src, dst) {
  await fsp.mkdir(dst, { recursive: true });
  for (const entry of await fsp.readdir(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) await copyDirRecursive(s, d);
    else if (!entry.name.endsWith('.map')) await fsp.copyFile(s, d);
  }
}

function extractWorldTextures(sceneFile) {
  const src = fs.readFileSync(path.join(ROOT, 'src/world', sceneFile), 'utf8');
  const urls = new Set();
  for (const m of src.matchAll(/(\/assets\/[a-zA-Z0-9_.-]+\.(?:jpg|jpeg|png|webp))/g)) {
    urls.add(m[1]);
  }
  const floorNorMatch = src.match(/floorNorUrl:\s*['"](\/assets\/[^'"]+)['"]/);
  return {
    urls: Array.from(urls).sort(),
    floorNorUrl: floorNorMatch ? floorNorMatch[1] : null,
  };
}

function buildWtx1Bundle(worldId, urls, compressedMap) {
  const parts = [];
  const hdr = Buffer.alloc(12);
  hdr.writeUInt32LE(WTX1_MAGIC, 0);
  hdr.writeUInt32LE(urls.length, 4);
  hdr.writeUInt32LE(0, 8);
  parts.push(hdr);
  for (const url of urls) {
    const fname = path.basename(url);
    const info = compressedMap[fname];
    if (!info) throw new Error(`Missing compressed texture for ${url} in world ${worldId}`);
    const urlBuf = Buffer.from(url, 'utf8');
    const dataBuf = fs.readFileSync(info.outPath);
    const eh = Buffer.alloc(8);
    eh.writeUInt16LE(urlBuf.length, 0);
    eh.writeUInt16LE(info.mimeCode, 2);
    eh.writeUInt32LE(dataBuf.length, 4);
    parts.push(eh, urlBuf, dataBuf);
  }
  const buf = Buffer.concat(parts);
  fs.writeFileSync(path.join(TEX_DIR, `world_${worldId}.wtex`), buf);
  return buf.length;
}

let sceneHooksRegistered = false;
async function loadWorldSceneMetrics(sceneFile) {
  if (!sceneHooksRegistered) {
    module.registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier.endsWith('?raw')) {
          return { url: 'data:text/javascript,export default "";', shortCircuit: true };
        }
        if (specifier.includes('../engine/')) {
          return { url: 'data:text/javascript,export const evaluateKeyframedTour = () => ({});', shortCircuit: true };
        }
        return nextResolve(specifier, context);
      },
    });
    sceneHooksRegistered = true;
  }
  const mod = await import(pathToFileURL(path.join(ROOT, 'src/world', sceneFile)).href);
  const buildFn = Object.values(mod).find((v) => typeof v === 'function' && v.name.startsWith('build'));
  if (!buildFn) throw new Error(`No build*Scene() export found in src/world/${sceneFile}`);
  const scene = buildFn();
  const instCounts = new Map();
  for (const inst of scene.instances) {
    instCounts.set(inst.assetId, (instCounts.get(inst.assetId) || 0) + 1);
  }
  let sourceTriangleCount = 0;
  let sourceVertexCount = 0;
  let totalDagTriangles = 0;
  let totalClusters = 0;
  let totalPages = 0;
  for (const a of scene.assets) {
    const hdr = Buffer.alloc(64);
    const fd = fs.openSync(path.join(ASSETS_DIR, `${a.id}.vgm`), 'r');
    fs.readSync(fd, hdr, 0, 64, 0);
    fs.closeSync(fd);
    const nInst = instCounts.get(a.id) || 0;
    totalClusters += hdr.readUInt32LE(12);
    totalPages += hdr.readUInt32LE(16);
    sourceVertexCount += hdr.readUInt32LE(24) * nInst;
    sourceTriangleCount += hdr.readUInt32LE(28) * nInst;
    totalDagTriangles += hdr.readUInt32LE(32) * nInst;
  }
  return {
    assetIds: scene.assets.map((a) => a.id),
    sourceTriangleCount,
    sourceVertexCount,
    totalDagTriangles,
    totalClusters,
    totalPages,
  };
}

async function main() {
  const t0 = Date.now();
  await fsp.rm(OUT_DIR, { recursive: true, force: true });
  await fsp.mkdir(META_DIR, { recursive: true });
  await fsp.mkdir(VGS_DIR, { recursive: true });
  await fsp.mkdir(TEX_DIR, { recursive: true });
  await fsp.mkdir(path.join(OUT_DIR, 'assets'), { recursive: true });

  // 1. Copy production Vite bundle from dist/ (excluding source maps to keep static deploy lean!)
  if (fs.existsSync(DIST_DIR)) {
    await copyDirRecursive(DIST_DIR, OUT_DIR);
  }

  // 2. Load base asset catalog (populated with exact scene tris & hosted static sizes after packing!)
  const catalog = await listAssets();

  // 3. Discover exact referenced assets, instance-weighted tri counts & textures across all 5 worlds + 2 Studio assets
  const worldDefs = [
    ['sanctum_canyon', 'canyon-scene.ts'],
    ['rimefrost_fjord', 'fjord-scene.ts'],
    ['emerald_cloister', 'cloister-scene.ts'],
    ['spire_archipelago', 'archipelago-scene.ts'],
    ['amberwood_forest', 'amberwood-scene.ts'],
  ];
  const studioIds = new Set(['basalt_citadel', 'obsidian_reliquary']);
  const worldAssetMap = new Map();
  const worldMetricsMap = new Map();
  const worldTexMap = new Map();
  const floorNorFiles = new Set();
  const neededTexFiles = new Set();
  const neededIds = new Set(studioIds);
  for (const [wid, sceneFile] of worldDefs) {
    const metrics = await loadWorldSceneMetrics(sceneFile);
    worldMetricsMap.set(wid, metrics);
    worldAssetMap.set(wid, metrics.assetIds);
    for (const id of metrics.assetIds) neededIds.add(id);
    const texInfo = extractWorldTextures(sceneFile);
    worldTexMap.set(wid, texInfo.urls);
    if (texInfo.floorNorUrl) floorNorFiles.add(path.basename(texInfo.floorNorUrl));
    for (const u of texInfo.urls) neededTexFiles.add(path.basename(u));
  }

  // 4. Compress ONLY active PBR textures to artifact-minimized BT.709 AVIF 4:4:4 (+ Cb-nulling on 2-ch nor/arm)
  //    and pack 1-request immutable `world_<id>.wtex` bundles (cached in `.cache/tex-avif/`)!
  const texItems = Array.from(neededTexFiles).sort().map((file) => {
    let kind = 'diff';
    if (file.includes('_arm')) kind = 'arm_xy';
    else if (file.includes('_nor')) kind = floorNorFiles.has(file) ? 'nor_xyz' : 'nor_xy';
    return { file, kind };
  });
  console.log(`[pack-static] Compressing ${texItems.length} active PBR textures (BT.709 AVIF 4:4:4, cached)...`);
  const compJson = execFileSync(
    'python3',
    [path.join(__dirname, 'compress-textures.py')],
    {
      input: JSON.stringify({ assetsDir: ASSETS_DIR, cacheDir: TEX_CACHE_DIR, items: texItems }),
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    }
  );
  const compressedMap = JSON.parse(compJson);
  let origTexBytes = 0;
  let compTexBytes = 0;
  const psnrByKind = { diff: [], nor_xy: [], nor_xyz: [], arm_xy: [] };
  const angVals = [];
  let cacheHits = 0;
  for (const [fname, info] of Object.entries(compressedMap)) {
    origTexBytes += info.origBytes;
    compTexBytes += info.outBytes;
    if (info.cached) cacheHits++;
    if (psnrByKind[info.kind]) psnrByKind[info.kind].push(info.psnrDb);
    if (typeof info.angMeanDeg === 'number') angVals.push(info.angMeanDeg);
  }
  const avgArr = (a) => (a.length ? (a.reduce((s, x) => s + x, 0) / a.length).toFixed(2) : 'n/a');
  console.log(
    `[pack-static] PBR AVIF 4:4:4: ${(origTexBytes / 1048576).toFixed(2)} MB -> ${(compTexBytes / 1048576).toFixed(2)} MB ` +
      `(-${((1 - compTexBytes / origTexBytes) * 100).toFixed(1)}%, ${cacheHits}/${texItems.length} cached) | ` +
      `PSNR diff=${avgArr(psnrByKind.diff)}dB nor=${avgArr(psnrByKind.nor_xy)}dB(ang=${avgArr(angVals)}°) floorNor=${avgArr(psnrByKind.nor_xyz)}dB arm=${avgArr(psnrByKind.arm_xy)}dB`
  );

  let texBytes = 0;
  const texCount = worldDefs.length;
  console.log('[pack-static] World-Level 1-Request Texture Bundles (WTX1, AVIF 4:4:4):');
  for (const [wid] of worldDefs) {
    const urls = worldTexMap.get(wid);
    const b = buildWtx1Bundle(wid, urls, compressedMap);
    texBytes += b;
    console.log(`  world_${wid}.wtex : ${(b / 1048576).toFixed(2)} MB (${urls.length} textures bundled)`);
  }

  const assetList = Array.from(neededIds).sort();
  const vmsMap = new Map();
  const packedAssetStats = new Map();
  let sumRaw = 0, sumVgs = 0, sumMeta = 0, inlinedCount = 0, maxVgs = 0, maxVgsName = '';

  for (const id of assetList) {
    const res = packSingleAsset(id, studioIds.has(id));
    vmsMap.set(id, res.vms1Buf);
    packedAssetStats.set(id, res);
    sumRaw += res.rawVgmBytes;
    sumVgs += res.inlined ? 0 : res.vgsBytes;
    sumMeta += res.metaGzBytes;
    if (res.inlined) inlinedCount++;
    if (!res.inlined && res.vgsBytes > maxVgs) {
      maxVgs = res.vgsBytes;
      maxVgsName = `${id}.vgs`;
    }
  }

  // 5. Build 1-request World-Level Meta Bundles (WMT1) for all 5 showcase worlds!
  let sumWmeta = 0;
  const worldWmetaBytes = new Map();
  console.log('\n[pack-static] World-Level 1-Request Meta Bundles (WMT1 + gzip-9):');
  for (const [wid] of worldDefs) {
    const ids = worldAssetMap.get(wid);
    const bytes = buildWmt1Bundle(wid, ids, vmsMap);
    worldWmetaBytes.set(wid, bytes);
    sumWmeta += bytes;
    console.log(`  world_${wid}.wmeta.gz : ${(bytes / 1048576).toFixed(2)} MB (${ids.length} assets bundled)`);
  }

  // 5b. Populate catalog.json with exact scene triangle counts and actual hosted static pack sizes (VGS1 + meta.gz)!
  for (const entry of catalog) {
    if (worldMetricsMap.has(entry.id)) {
      const m = worldMetricsMap.get(entry.id);
      let vgsPackBytes = 0;
      let rawVgmBytes = 0;
      for (const id of m.assetIds) {
        const ps = packedAssetStats.get(id);
        if (!ps) continue;
        if (!ps.inlined) vgsPackBytes += ps.vgsBytes;
        rawVgmBytes += ps.rawVgmBytes;
      }
      const metaPackBytes = worldWmetaBytes.get(entry.id) || 0;
      entry.sourceTriangleCount = m.sourceTriangleCount;
      entry.sourceVertexCount = m.sourceVertexCount;
      entry.totalDagTriangles = m.totalDagTriangles;
      entry.totalClusters = m.totalClusters;
      entry.totalPages = m.totalPages;
      entry.vgsPackBytes = vgsPackBytes;
      entry.metaPackBytes = metaPackBytes;
      entry.rawVgmBytes = rawVgmBytes;
      entry.fileSizeBytes = vgsPackBytes + metaPackBytes;
    } else if (packedAssetStats.has(entry.id)) {
      const ps = packedAssetStats.get(entry.id);
      const vgsPackBytes = ps.inlined ? 0 : ps.vgsBytes;
      const metaPackBytes = ps.metaGzBytes;
      entry.vgsPackBytes = vgsPackBytes;
      entry.metaPackBytes = metaPackBytes;
      entry.rawVgmBytes = ps.rawVgmBytes;
      entry.fileSizeBytes = vgsPackBytes + metaPackBytes;
    }
  }
  fs.writeFileSync(path.join(STATIC_DIR, 'catalog.json'), JSON.stringify(catalog, null, 2));

  // 6. Copy linked autoresearch report sub-page (`report/` -> `dist-static/report/`)
  const reportSrc = path.join(ROOT, 'report');
  if (fs.existsSync(reportSrc)) {
    const reportDst = path.join(OUT_DIR, 'report');
    fs.rmSync(reportDst, { recursive: true, force: true });
    fs.cpSync(reportSrc, reportDst, { recursive: true });
  }

  // 7. Write Netlify / NeuralColumn `_headers` for immutable CDN edge & browser caching + CORS
  const headersTxt = `/static-assets/vgs/*
  Cache-Control: public, max-age=31536000, immutable
  Access-Control-Allow-Origin: *
  Access-Control-Allow-Headers: Range

/static-assets/meta/*
  Cache-Control: public, max-age=31536000, immutable
  Access-Control-Allow-Origin: *

/static-assets/tex/*
  Cache-Control: public, max-age=31536000, immutable
  Access-Control-Allow-Origin: *

/static-assets/catalog.json
  Cache-Control: public, max-age=60
  Access-Control-Allow-Origin: *

/assets/*
  Cache-Control: public, max-age=31536000, immutable
  Access-Control-Allow-Origin: *
`;
  fs.writeFileSync(path.join(OUT_DIR, '_headers'), headersTxt);

  const sec = ((Date.now() - t0) / 1000).toFixed(2);
  console.log(`\n[pack-static] Done in ${sec}s! (${VERIFY_ALL ? '100% ALL PAGES BIT-EXACT VERIFIED' : 'sampled pages verified'})`);
  console.log(`  Source .vgm total : ${(sumRaw / 1048576).toFixed(2)} MB (${assetList.length} active assets)`);
  console.log(`  Static .vgs total : ${(sumVgs / 1048576).toFixed(2)} MB (${assetList.length - inlinedCount} files, ${inlinedCount} tiny assets inlined in meta, max=${(maxVgs / 1048576).toFixed(2)} MB ${maxVgsName})`);
  console.log(`  Studio meta.gz    : ${(sumMeta / 1048576).toFixed(2)} MB (2 studio assets)`);
  console.log(`  World wmeta.gz    : ${(sumWmeta / 1048576).toFixed(2)} MB (5 worlds)`);
  console.log(`  PBR textures      : ${(texBytes / 1048576).toFixed(2)} MB (${texCount} files)`);
  console.log(`  Total dist-static : ${((sumVgs + sumMeta + sumWmeta + texBytes) / 1048576).toFixed(2)} MB (output -> dist-static/)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
