/**
 * VGS1 — Static Shared-Codebook Interleaved-rANS Virtualized Geometry Codec & Index Parser.
 *
 * Designed specifically for zero-server static hosting (CDN / HTTP/2 Range requests):
 *   - Eliminates per-batch frequency table headers (~1.5 KB/packet -> 42 B/page) by storing
 *     K = 1..5 EM-trained static rANS4 + Order-1 rANS codebooks once in the asset's gzipped
 *     VMS1 metadata index.
 *   - Encodes all 18 rANS4 VMZ8 streams per page into ONE single 4-way interleaved rANS4
 *     bitstream (16 bytes total state per page) + ONE 6-context Order-1 rANS bitstream (4 bytes)
 *     + verbatim sRawBits, achieving wire sizes 0.7%–2.8% SMALLER than dynamic 16-page server
 *     batches at strict 1.00x single-page granularity!
 *   - Physically orders pages in `<assetId>.vgs` along `(LOD desc, 3D Hilbert curve)` so
 *     spatial camera frustums coalesce into 11–17 contiguous HTTP/2 Range requests.
 */

export const VMS1_MAGIC = 0x31534d56; // "VMS1" Static asset meta wrapper (VMT3 + VGS1 index + codebooks)
export const WMT1_MAGIC = 0x31544d57; // "WMT1" Multi-asset world meta bundle

const RANS4_BITS = 11;
const RANS4_M = 1 << RANS4_BITS; // 2048
const RANS4_MASK = RANS4_M - 1;
const RANS4_L = 1 << 20;         // 1048576

const RANS1_BITS = 8;
const RANS1_M = 1 << RANS1_BITS; // 256
const RANS1_L = 1 << 20;         // 1048576
const RANS1_ALPHA = 6;

// Chunk order in VGS1:
//   chunk 0      = clHdr (rANS4)
//   chunk 1      = sEb   (Order-1 rANS, 6-symbol Edgebreaker)
//   chunks 2..18 = 17 VMZ8 predictive streams (rANS4)
//   chunk 19     = sRawBits (verbatim passthrough)
export const VGS1_R4_CHUNKS = [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18] as const;

export interface VgsAssetIndex {
  assetId: string;
  vgsFlags: number;
  totalPages: number;
  rootPages: number;
  numCodebooks: number;
  /** Physical byte offset in `<assetId>.vgs` indexed by logical `pageId` (`0` for root pages). */
  pageOffsets: Uint32Array;
  /** Exact compressed VGS1 byte length indexed by logical `pageId` (`0` for root pages). */
  pageBytes: Uint32Array;
  /** Physical order table (length = totalPages - rootPages): `physToPid[rank] = pageId`. */
  physToPid: Uint32Array;
  /** Physical start offset table sorted ascending (length = totalPages - rootPages). */
  physOffsets: Uint32Array;
  /** Physical compressed byte size table matching `physToPid`. */
  physBytes: Uint32Array;
  /** Inverse rank: `pidToPhys[pageId] = rank` (`-1` for root pages). */
  pidToPhys: Int32Array;
  /** Serialized K static codebooks blob to transfer/broadcast once to decode workers. */
  codebookBlob: Uint8Array;
  /** Optional complete `.vgs` payload inlined inside VMS1 for tiny assets (< 64 KB). */
  inlineVgs: Uint8Array | null;
}

export interface ParsedVms1Meta {
  vmt3Buf: ArrayBuffer;
  vgsIndex: VgsAssetIndex;
}

export interface VgsCodebook {
  /** 19 entries (indices 0, 2..18 valid; index 1 null), each a 2048-entry L1-resident LUT. */
  r4Luts: Array<Uint32Array | null>;
  /** 6 x 256 Order-1 rANS LUT for Edgebreaker stream `sEb` (chunk 1). */
  r1Lut: Uint32Array;
}

export interface VgsCodebookSet {
  vgsFlags: number;
  codebooks: VgsCodebook[];
}

export async function gunzipArrayBuffer(gzBuf: ArrayBuffer): Promise<ArrayBuffer> {
  // Check gzip magic 0x1f 0x8b; if already raw VMS1/WMT1 (e.g. transparent CDN Content-Encoding), pass through!
  const u8 = new Uint8Array(gzBuf);
  if (u8.length >= 2 && u8[0] === 0x1f && u8[1] === 0x8b) {
    const ds = new DecompressionStream('gzip');
    const stream = new Blob([gzBuf]).stream().pipeThrough(ds);
    return new Response(stream).arrayBuffer();
  }
  return gzBuf;
}

export function parseVms1Meta(buf: ArrayBuffer, assetId: string, byteOffset = 0): ParsedVms1Meta {
  const dv = new DataView(buf, byteOffset);
  const magic = dv.getUint32(0, true);
  if (magic !== VMS1_MAGIC) {
    throw new Error(`Invalid VMS1 magic for ${assetId}: 0x${magic.toString(16)}`);
  }
  const vmt3Bytes = dv.getUint32(4, true);
  const vgsFlags = dv.getUint32(8, true);
  const totalPages = dv.getUint32(12, true);
  const rootPages = dv.getUint32(16, true);
  const numCodebooks = dv.getUint32(20, true);
  const inlineBytes = dv.getUint32(24, true);
  const cbBlobBytes = dv.getUint32(28, true);

  let off = 32;
  const vmt3Buf = buf.slice(byteOffset + off, byteOffset + off + vmt3Bytes);
  off += vmt3Bytes;

  const nonRootCount = Math.max(0, totalPages - rootPages);
  const physToPid = new Uint32Array(nonRootCount);
  const physBytes = new Uint32Array(nonRootCount);
  const physOffsets = new Uint32Array(nonRootCount);
  const pageOffsets = new Uint32Array(totalPages);
  const pageBytes = new Uint32Array(totalPages);
  const pidToPhys = new Int32Array(totalPages);
  pidToPhys.fill(-1);

  for (let i = 0; i < nonRootCount; i++) {
    physToPid[i] = dv.getUint32(off + i * 4, true);
  }
  off += nonRootCount * 4;

  let curOff = 0;
  for (let i = 0; i < nonRootCount; i++) {
    const sz = dv.getUint32(off + i * 4, true);
    const pid = physToPid[i];
    physBytes[i] = sz;
    physOffsets[i] = curOff;
    pageOffsets[pid] = curOff;
    pageBytes[pid] = sz;
    pidToPhys[pid] = i;
    curOff += sz;
  }
  off += nonRootCount * 4;

  const codebookBlob = new Uint8Array(buf.slice(byteOffset + off, byteOffset + off + cbBlobBytes));
  off += cbBlobBytes;

  let inlineVgs: Uint8Array | null = null;
  if (inlineBytes > 0) {
    inlineVgs = new Uint8Array(buf.slice(byteOffset + off, byteOffset + off + inlineBytes));
  }

  return {
    vmt3Buf,
    vgsIndex: {
      assetId,
      vgsFlags,
      totalPages,
      rootPages,
      numCodebooks,
      pageOffsets,
      pageBytes,
      physToPid,
      physOffsets,
      physBytes,
      pidToPhys,
      codebookBlob,
      inlineVgs,
    },
  };
}

export function parseWmt1Bundle(buf: ArrayBuffer): Map<string, ParsedVms1Meta> {
  const dv = new DataView(buf);
  const magic = dv.getUint32(0, true);
  if (magic !== WMT1_MAGIC) {
    throw new Error(`Invalid WMT1 bundle magic: 0x${magic.toString(16)}`);
  }
  const assetCount = dv.getUint32(4, true);
  const td = new TextDecoder();
  const out = new Map<string, ParsedVms1Meta>();
  let off = 8;
  for (let i = 0; i < assetCount; i++) {
    const idLen = dv.getUint16(off, true);
    off += 4;
    const assetId = td.decode(new Uint8Array(buf, off, idLen));
    off += (idLen + 3) & ~3;
    const vms1Bytes = dv.getUint32(off, true);
    off += 4;
    out.set(assetId, parseVms1Meta(buf, assetId, off));
    off += (vms1Bytes + 3) & ~3;
  }
  return out;
}

/**
 * Parse K serialized static codebooks ONCE per asset inside each decode worker,
 * constructing L1-resident rANS4 (2048-entry) and Order-1 rANS (6x256-entry) decode LUTs.
 */
export function parseVgsCodebooks(
  cbBlob: Uint8Array,
  numCodebooks: number,
  vgsFlags: number
): VgsCodebookSet {
  let p = 0;
  const codebooks: VgsCodebook[] = new Array(numCodebooks);

  for (let cbi = 0; cbi < numCodebooks; cbi++) {
    const r4Luts: Array<Uint32Array | null> = new Array(19).fill(null);

    for (let idx = 0; idx < VGS1_R4_CHUNKS.length; idx++) {
      const k = VGS1_R4_CHUNKS[idx];
      const tag = cbBlob[p++];
      if (tag === 0) {
        // Empty stream (never appears in this asset)
        r4Luts[k] = null;
        continue;
      }
      const nSym = tag === 1 ? cbBlob[p++] + 1 : tag; // tag=1 -> next byte is nSym-1 (supports 1..256!)
      const lut = new Uint32Array(RANS4_M);
      let acc = 0;
      for (let m = 0; m < nSym; m++) {
        const s = cbBlob[p++];
        let f = cbBlob[p++];
        if ((f & 0x80) !== 0) {
          f = (f & 0x7f) | (cbBlob[p++] << 7);
        }
        const base = s | (f << 8);
        for (let j = 0; j < f; j++) {
          lut[acc + j] = base | (j << 20);
        }
        acc += f;
      }
      if (acc !== RANS4_M) {
        throw new Error(`Corrupt VGS1 rANS4 codebook ${cbi} stream ${k}: sum=${acc}`);
      }
      r4Luts[k] = lut;
    }

    const r1Lut = new Uint32Array(RANS1_ALPHA * RANS1_M);
    for (let ctx = 0; ctx < RANS1_ALPHA; ctx++) {
      const mask = cbBlob[p++];
      const cBase = ctx << RANS1_BITS;
      let acc = 0;
      for (let s = 0; s < RANS1_ALPHA; s++) {
        if ((mask & (1 << s)) !== 0) {
          const f = cbBlob[p++] + 1; // 1..256
          const entryBase = s | (f << 4);
          for (let j = 0; j < f; j++) {
            r1Lut[cBase + acc + j] = entryBase | (j << 16);
          }
          acc += f;
        }
      }
      if (acc !== RANS1_M) {
        throw new Error(`Corrupt VGS1 Order-1 codebook ${cbi} ctx ${ctx}: sum=${acc}`);
      }
    }

    codebooks[cbi] = { r4Luts, r1Lut };
  }

  return { vgsFlags, codebooks };
}

// Reusable thread-local scratch buffers for zero-GC VGS1 page decoding (20 chunks)
const _vgsOutBufs: Uint8Array[] = Array.from({ length: 19 }, () => new Uint8Array(8192));
const _vgsRawLens = new Uint32Array(20);
const _vgsCursors: Array<{ bytes: Uint8Array; pos: number }> = Array.from({ length: 18 }, (_, i) => ({
  bytes: _vgsOutBufs[i + 1],
  pos: 0,
}));
const _vgsRb: { bytes: Uint8Array; pos: number; bitAcc: number; bitCnt: number } = {
  bytes: new Uint8Array(0),
  pos: 0,
  bitAcc: 0,
  bitCnt: 0,
};

function ensureScratch(k: number, minLen: number): Uint8Array {
  let b = _vgsOutBufs[k];
  if (b.length < minLen) {
    b = new Uint8Array(Math.max(minLen, b.length * 2));
    _vgsOutBufs[k] = b;
  }
  return b;
}

export interface DecodedVgs1PageStreams {
  clHdr: Uint8Array;
  cursors: Array<{ bytes: Uint8Array; pos: number }>;
  rb: { bytes: Uint8Array; pos: number; bitAcc: number; bitCnt: number };
  rawLens: Uint32Array;
}

/**
 * Decode ONE self-contained VGS1 page record `src[srcOff .. srcOff+srcLen)` using pre-cached
 * static codebooks into reusable zero-GC VMZ8 stream buffers (`clHdr`, `cursors[0..17]`, `rb`).
 */
export function decodeVgs1PageStreams(
  src: Uint8Array,
  srcOff: number,
  cbSet: VgsCodebookSet
): DecodedVgs1PageStreams {
  let p = srcOff;
  const cbIdx = src[p++];
  const cb = cbSet.codebooks[cbIdx];
  if (!cb) {
    throw new Error(`Invalid VGS1 codebook index ${cbIdx}`);
  }

  // Read 20 uvarint stream lengths
  let r4TotalSyms = 0;
  for (let k = 0; k < 20; k++) {
    let v = 0;
    let shift = 0;
    let b: number;
    do {
      b = src[p++];
      v |= (b & 0x7f) << shift;
      shift += 7;
    } while ((b & 0x80) !== 0);
    _vgsRawLens[k] = v;
    if (k !== 1 && k !== 19) r4TotalSyms += v;
  }

  // Read r4PayLen & r1PayLen uvarints
  let r4PayLen = 0;
  {
    let shift = 0;
    let b: number;
    do {
      b = src[p++];
      r4PayLen |= (b & 0x7f) << shift;
      shift += 7;
    } while ((b & 0x80) !== 0);
  }
  let r1PayLen = 0;
  {
    let shift = 0;
    let b: number;
    do {
      b = src[p++];
      r1PayLen |= (b & 0x7f) << shift;
      shift += 7;
    } while ((b & 0x80) !== 0);
  }

  // 1. Decode single interleaved 4-way rANS4 bitstream across all 18 rANS4 chunks!
  if (r4TotalSyms > 0) {
    let x0 = (src[p] | (src[p + 1] << 8) | (src[p + 2] << 16) | (src[p + 3] << 24)) | 0;
    let x1 = (src[p + 4] | (src[p + 5] << 8) | (src[p + 6] << 16) | (src[p + 7] << 24)) | 0;
    let x2 = (src[p + 8] | (src[p + 9] << 8) | (src[p + 10] << 16) | (src[p + 11] << 24)) | 0;
    let x3 = (src[p + 12] | (src[p + 13] << 8) | (src[p + 14] << 16) | (src[p + 15] << 24)) | 0;
    p += 16;
    const r4End = p + r4PayLen;

    let gIdx = 0;
    for (let ci = 0; ci < VGS1_R4_CHUNKS.length; ci++) {
      const k = VGS1_R4_CHUNKS[ci];
      const len = _vgsRawLens[k];
      if (len === 0) continue;
      const out = ensureScratch(k, len);
      const lut = cb.r4Luts[k]!;
      let j = 0;

      // Unaligned head until gIdx is 4-aligned
      while (j < len && (gIdx & 3) !== 0) {
        const lane = gIdx & 3;
        if (lane === 1) {
          const e = lut[x1 & RANS4_MASK];
          out[j] = e & 0xff;
          x1 = (Math.imul((e >>> 8) & 0xfff, x1 >>> RANS4_BITS) + (e >>> 20)) | 0;
          if (x1 < RANS4_L) {
            x1 = (x1 << 8) | src[p++];
            if (x1 < RANS4_L) x1 = (x1 << 8) | src[p++];
          }
        } else if (lane === 2) {
          const e = lut[x2 & RANS4_MASK];
          out[j] = e & 0xff;
          x2 = (Math.imul((e >>> 8) & 0xfff, x2 >>> RANS4_BITS) + (e >>> 20)) | 0;
          if (x2 < RANS4_L) {
            x2 = (x2 << 8) | src[p++];
            if (x2 < RANS4_L) x2 = (x2 << 8) | src[p++];
          }
        } else {
          const e = lut[x3 & RANS4_MASK];
          out[j] = e & 0xff;
          x3 = (Math.imul((e >>> 8) & 0xfff, x3 >>> RANS4_BITS) + (e >>> 20)) | 0;
          if (x3 < RANS4_L) {
            x3 = (x3 << 8) | src[p++];
            if (x3 < RANS4_L) x3 = (x3 << 8) | src[p++];
          }
        }
        j++;
        gIdx++;
      }

      // Tight 4-way unrolled body (gIdx % 4 === 0!)
      for (; j + 3 < len; j += 4) {
        let e = lut[x0 & RANS4_MASK];
        out[j] = e & 0xff;
        x0 = (Math.imul((e >>> 8) & 0xfff, x0 >>> RANS4_BITS) + (e >>> 20)) | 0;
        if (x0 < RANS4_L) {
          x0 = (x0 << 8) | src[p++];
          if (x0 < RANS4_L) x0 = (x0 << 8) | src[p++];
        }

        e = lut[x1 & RANS4_MASK];
        out[j + 1] = e & 0xff;
        x1 = (Math.imul((e >>> 8) & 0xfff, x1 >>> RANS4_BITS) + (e >>> 20)) | 0;
        if (x1 < RANS4_L) {
          x1 = (x1 << 8) | src[p++];
          if (x1 < RANS4_L) x1 = (x1 << 8) | src[p++];
        }

        e = lut[x2 & RANS4_MASK];
        out[j + 2] = e & 0xff;
        x2 = (Math.imul((e >>> 8) & 0xfff, x2 >>> RANS4_BITS) + (e >>> 20)) | 0;
        if (x2 < RANS4_L) {
          x2 = (x2 << 8) | src[p++];
          if (x2 < RANS4_L) x2 = (x2 << 8) | src[p++];
        }

        e = lut[x3 & RANS4_MASK];
        out[j + 3] = e & 0xff;
        x3 = (Math.imul((e >>> 8) & 0xfff, x3 >>> RANS4_BITS) + (e >>> 20)) | 0;
        if (x3 < RANS4_L) {
          x3 = (x3 << 8) | src[p++];
          if (x3 < RANS4_L) x3 = (x3 << 8) | src[p++];
        }
        gIdx += 4;
      }

      // Tail (0..3 symbols)
      while (j < len) {
        const lane = gIdx & 3;
        if (lane === 0) {
          const e = lut[x0 & RANS4_MASK];
          out[j] = e & 0xff;
          x0 = (Math.imul((e >>> 8) & 0xfff, x0 >>> RANS4_BITS) + (e >>> 20)) | 0;
          if (x0 < RANS4_L) {
            x0 = (x0 << 8) | src[p++];
            if (x0 < RANS4_L) x0 = (x0 << 8) | src[p++];
          }
        } else if (lane === 1) {
          const e = lut[x1 & RANS4_MASK];
          out[j] = e & 0xff;
          x1 = (Math.imul((e >>> 8) & 0xfff, x1 >>> RANS4_BITS) + (e >>> 20)) | 0;
          if (x1 < RANS4_L) {
            x1 = (x1 << 8) | src[p++];
            if (x1 < RANS4_L) x1 = (x1 << 8) | src[p++];
          }
        } else if (lane === 2) {
          const e = lut[x2 & RANS4_MASK];
          out[j] = e & 0xff;
          x2 = (Math.imul((e >>> 8) & 0xfff, x2 >>> RANS4_BITS) + (e >>> 20)) | 0;
          if (x2 < RANS4_L) {
            x2 = (x2 << 8) | src[p++];
            if (x2 < RANS4_L) x2 = (x2 << 8) | src[p++];
          }
        } else {
          const e = lut[x3 & RANS4_MASK];
          out[j] = e & 0xff;
          x3 = (Math.imul((e >>> 8) & 0xfff, x3 >>> RANS4_BITS) + (e >>> 20)) | 0;
          if (x3 < RANS4_L) {
            x3 = (x3 << 8) | src[p++];
            if (x3 < RANS4_L) x3 = (x3 << 8) | src[p++];
          }
        }
        j++;
        gIdx++;
      }
    }
    p = r4End;
  }

  // 2. Decode Order-1 rANS for chunk 1 (sEb Edgebreaker connectivity)
  const ebLen = _vgsRawLens[1];
  if (ebLen > 0) {
    const out = ensureScratch(1, ebLen);
    const lut = cb.r1Lut;
    let x = (src[p] | (src[p + 1] << 8) | (src[p + 2] << 16) | (src[p + 3] << 24)) | 0;
    p += 4;
    const r1End = p + r1PayLen;
    let ctx = 0;
    for (let i = 0; i < ebLen; i++) {
      const e = lut[(ctx << RANS1_BITS) | (x & 0xff)];
      const sym = e & 0xf;
      out[i] = sym;
      ctx = sym;
      x = (Math.imul((e >>> 4) & 0x1ff, x >>> RANS1_BITS) + (e >>> 16)) | 0;
      if (x < RANS1_L) {
        x = (x << 8) | src[p++];
        if (x < RANS1_L) x = (x << 8) | src[p++];
      }
    }
    p = r1End;
  }

  // 3. Wire cursors[0..17] (sEb + streams 2..18) & sRawBits (zero-copy!)
  for (let s = 0; s < 18; s++) {
    const cur = _vgsCursors[s];
    cur.bytes = _vgsOutBufs[s + 1];
    cur.pos = 0;
  }
  _vgsRb.bytes = src;
  _vgsRb.pos = p;
  _vgsRb.bitAcc = 0;
  _vgsRb.bitCnt = 0;

  return {
    clHdr: _vgsOutBufs[0],
    cursors: _vgsCursors,
    rb: _vgsRb,
    rawLens: _vgsRawLens,
  };
}
