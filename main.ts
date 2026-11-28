// Squeeze screenshots into the smallest PNG, 27 November 2026.
//
// Reads /input/<id>/image.png (1280x720 RGBA, stored PNG) and writes the same
// image losslessly as /output/<id>/image.png, as small as possible:
//   - colour-type reduction: palette (<=256 colours), grey, grey+alpha, RGB,
//     RGBA, or a tRNS key when the image has a single transparent value;
//   - per-row filter choice: fixed filters, minimum-sum, fewest-pairs, and
//     brute force (each filter weighed by a real zlib run with dictionary);
//   - every form/filter choice screened by zlib level 6, the winner written
//     at zlib level 9 (best of default / filtered / RLE strategy) or by the
//     optimal-parse deflater below, whichever is smallest;
//   - optimal-parse deflate (zopfli-lite): hash-chain LZ77 with the longest
//     match overall and at near/close distances, shortest-path parse with a
//     bit-cost model refined on the real Huffman lengths, length-limited
//     (package-merge) dynamic Huffman, 128 KiB blocks, wrapped as a zlib
//     stream. Deterministic: no clock, no environment, no randomness.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- PNG codec

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s: string): Uint8Array => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks: Array<[string, Uint8Array]>): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++)
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Decode a PNG to RGBA (8-bit, any accepted colour type, any filter). */
function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header: { width: number; height: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (header === null) throw new Error('no IHDR');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), {
    maxOutputLength: expected + 1,
  });
  if (raw.length !== expected) throw new Error(`inflated ${raw.length} bytes, expected ${expected}`);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++)
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    if (palette === null) throw new Error('palette image without PLTE');
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ------------------------------------------------------------- image analysis

interface Colour {
  rgba: [number, number, number, number];
  word: number;
  count: number;
}

function wordsOf(rgba: Uint8Array): Uint32Array {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]] as [number, number, number, number], word: c, count: counts.get(c)! };
      });
  return { opaque, grey, colours };
}

/** The one fully transparent value the image may key by tRNS instead of alpha. */
function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ------------------------------------------------------------------- palette

function paletteOrder(colours: Colour[], order: string): Colour[] {
  if (order === 'first') return [...colours];
  const lum = (c: Colour): number => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(
  rgba: Uint8Array,
  colours: Colour[],
  order: string,
): { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array } {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns =
    transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i])!;
  return { plte, trns, indices };
}

// ------------------------------------------------------------------- filters

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

/** Filtered data for samples, by choice: fixed type, minsum, pairs or brute force. */
function filtered(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: FilterChoice,
  raw: Uint8Array,
): Uint8Array {
  const stride = width * bpp;
  const trial: Uint8Array[] = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else
        cost = deflateSync(trial[t], {
          level: BRUTE_LEVEL,
          memLevel: 9,
          ...(before.length === 0 ? {} : { dictionary: before }),
        }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// -------------------------------------------------------------------- screen

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: FilterChoice[];
}

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0 as FilterChoice]],
      ['first', [0 as FilterChoice]],
      ['luminance', [0 as FilterChoice, 'minsum' as FilterChoice, 'brute' as FilterChoice]],
    ] as Array<[string, FilterChoice[]]>) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = ({ 0: 1, 2: 3, 4: 2, 6: 4 })[ct]!;
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'] as FilterChoice[],
  });
  return forms;
}

const chunkBytes = (form: Form): number =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** Screen every form/filter choice at zlib level 9 (memLevel 8); the winner is
 *  written at level 9, best of the default and filtered strategies. */
function squeeze(rgba: Uint8Array, width: number, height: number): Uint8Array {
  let best: { form: Form; data: Uint8Array; bytes: number } | null = null;
  let spare: Uint8Array | null = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(
        form.samples,
        width,
        height,
        form.bpp,
        choice,
        spare !== null && spare.length === size ? spare : new Uint8Array(size),
      );
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, data, bytes };
      } else {
        spare = data;
      }
    }
  }
  if (best === null) throw new Error('no form screened');
  const cands: Uint8Array[] = [
    deflateSync(best.data, { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY }),
    deflateSync(best.data, { level: 9, memLevel: 8, strategy: constants.Z_FILTERED }),
    deflateSync(best.data, { level: 9, memLevel: 8, strategy: constants.Z_RLE }),
  ];
  try {
    cands.push(deflateOptimal(best.data));
  } catch {
    // fall back to the zlib candidates
  }
  let idat = cands[0];
  for (const c of cands) if (c.length < idat.length) idat = c;
  const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(idat)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ------------------------------------------- optimal-parse deflate (zopfli-lite)
//
// A small optimal-parsing DEFLATE encoder: hash-chain LZ77 match finding,
// shortest-path parse with a bit-cost model iterated on the real Huffman
// lengths, length-limited (package-merge) dynamic Huffman, block splitting.
// Pure data-driven decisions only (no clock), so output is deterministic.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenSymbol(len: number): number {
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function distSymbol(dist: number): number {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Length-limited Huffman code lengths by package-merge (maxBits <= 15). */
function huffmanLengths(freqs: ArrayLike<number>, maxBits: number): Uint8Array {
  const n = freqs.length;
  const out = new Uint8Array(n);
  const present: number[] = [];
  for (let s = 0; s < n; s++) if (freqs[s] > 0) present.push(s);
  if (present.length === 0) return out;
  if (present.length === 1) {
    out[present[0]] = 1;
    return out;
  }
  const singletons = present.map((s) => ({ freq: freqs[s], syms: [s] }));
  singletons.sort((a, b) => a.freq - b.freq || a.syms[0] - b.syms[0]);
  const cap = 2 * present.length - 2;
  let prev: Array<{ freq: number; syms: number[] }> = singletons;
  for (let level = 1; level < maxBits; level++) {
    const packages: Array<{ freq: number; syms: number[] }> = [];
    for (let i = 0; i + 1 < prev.length; i += 2) {
      packages.push({ freq: prev[i].freq + prev[i + 1].freq, syms: prev[i].syms.concat(prev[i + 1].syms) });
    }
    const merged = packages.concat(singletons);
    merged.sort((a, b) => a.freq - b.freq);
    prev = merged.slice(0, cap);
  }
  for (const item of prev) for (const s of item.syms) out[s]++;
  return out;
}

/** Canonical Huffman codes from lengths: returns [code, length] per symbol. */
function canonicalCodes(lengths: Uint8Array): Array<[number, number]> {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Array<number>(maxLen + 1).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Array<number>(maxLen + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const out: Array<[number, number]> = new Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    out[s] = l === 0 ? [0, 0] : [nextCode[l]++, l];
  }
  return out;
}

function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

class BitWriter {
  bytes: number[] = [];
  private acc = 0;
  private nbits = 0;
  write(code: number, len: number): void {
    this.acc |= code << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeHuff(code: number, len: number): void {
    this.write(reverseBits(code, len), len);
  }
  align(): void {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  result(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

interface MatchInfo {
  len: Uint16Array;
  dist: Uint32Array;
  nearLen: Uint16Array; // longest match with dist <= 4096
  nearDist: Uint32Array;
  closeLen: Uint16Array; // longest match with dist <= 256
  closeDist: Uint32Array;
}

/** Longest match (overall, near <=4096, close <=256) at every position. */
function findMatches(data: Uint8Array, maxChain: number): MatchInfo {
  const n = data.length;
  const len = new Uint16Array(n);
  const dist = new Uint32Array(n);
  const nearLen = new Uint16Array(n);
  const nearDist = new Uint32Array(n);
  const closeLen = new Uint16Array(n);
  const closeDist = new Uint32Array(n);
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    if (i + 2 >= n) break;
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & 0x7fff;
    let cand = head[h];
    head[h] = i;
    prev[i] = cand;
    const maxLen = Math.min(258, n - i);
    if (maxLen < 3) continue;
    let best = 0;
    let bestDist = 0;
    let near = 0;
    let nearD = 0;
    let close = 0;
    let closeD = 0;
    let chain = maxChain;
    let depth = 0;
    while (cand >= 0 && depth < chain) {
      const d = i - cand;
      if (d > 32768) break;
      depth++;
      // Probe with the smallest best among the classes this candidate qualifies for.
      let probe = best;
      if (d <= 4096 && near < probe) probe = near;
      if (d <= 256 && close < probe) probe = close;
      if (probe < maxLen && data[cand + probe] === data[i + probe]) {
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l > best) {
          best = l;
          bestDist = d;
          if (best >= 32) chain = maxChain >> 2;
          if (best === maxLen) {
            // Candidates come nearest-first, so no later one can beat this
            // length at a smaller distance; but a close match of the same
            // length is already covered since d is the smallest so far.
            if (d <= 4096 && near < best) {
              near = best;
              nearD = d;
            }
            if (d <= 256 && close < best) {
              close = best;
              closeD = d;
            }
            break;
          }
        }
        if (d <= 4096 && l > near) {
          near = l;
          nearD = d;
        }
        if (d <= 256 && l > close) {
          close = l;
          closeD = d;
        }
      }
      cand = prev[cand];
    }
    len[i] = best;
    dist[i] = bestDist;
    nearLen[i] = near;
    nearDist[i] = nearD;
    closeLen[i] = close;
    closeDist[i] = closeD;
  }
  return { len, dist, nearLen, nearDist, closeLen, closeDist };
}

interface CostModel {
  litCost: Float64Array; // 288: per literal/length symbol bit cost
  distCost: Float64Array; // 30: per distance symbol bit cost
  lenExtra: (len: number) => number;
  distExtra: (d: number) => number;
}

function fixedModel(): CostModel {
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  const distCost = new Float64Array(30).fill(5);
  return {
    litCost,
    distCost,
    lenExtra: (len: number) => LEN_EXTRA[lenSymbol(len)],
    distExtra: (d: number) => DIST_EXTRA[distSymbol(d)],
  };
}

function modelFromLengths(litLengths: Uint8Array, distLengths: Uint8Array): CostModel {
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = litLengths[s] > 0 ? litLengths[s] : 12;
  const distCost = new Float64Array(30);
  for (let s = 0; s < 30; s++) distCost[s] = distLengths[s] > 0 ? distLengths[s] : 12;
  return {
    litCost,
    distCost,
    lenExtra: (len: number) => LEN_EXTRA[lenSymbol(len)],
    distExtra: (d: number) => DIST_EXTRA[distSymbol(d)],
  };
}

interface Parse {
  choiceLen: Uint16Array; // 1 = literal, else match length
  choiceDist: Uint32Array;
}

/** Shortest-path parse: edges literal / longest match / near match (+ length 3). */
function optimalParse(data: Uint8Array, m: MatchInfo, model: CostModel): Parse {
  const n = data.length;
  const cost = new Float64Array(n + 1);
  const choiceLen = new Uint16Array(n + 1);
  const choiceDist = new Uint32Array(n + 1);
  const litCost = model.litCost;
  const distCost = model.distCost;
  cost[n] = 0;
  for (let i = n - 1; i >= 0; i--) {
    let best = litCost[data[i]] + cost[i + 1];
    let bl = 1;
    let bd = 0;
    const L0 = m.len[i];
    if (L0 >= 3) {
      const D0 = m.dist[i];
      // longest match edge
      let L = L0;
      let c = litCost[257 + lenSymbol(L)] + LEN_EXTRA[lenSymbol(L)] + distCost[distSymbol(D0)] + DIST_EXTRA[distSymbol(D0)] + cost[i + L];
      if (c < best) {
        best = c;
        bl = L;
        bd = D0;
      }
      // a length-3 edge at the same distance can chain into a better follow-up
      if (L0 > 3) {
        L = 3;
        c = litCost[257 + lenSymbol(L)] + distCost[distSymbol(D0)] + DIST_EXTRA[distSymbol(D0)] + cost[i + L];
        if (c < best) {
          best = c;
          bl = L;
          bd = D0;
        }
      }
      // longest match at a nearby distance is often cheaper overall
      const NL = m.nearLen[i];
      const ND = m.nearDist[i];
      if (NL >= 3 && ND !== D0) {
        L = NL;
        c = litCost[257 + lenSymbol(L)] + LEN_EXTRA[lenSymbol(L)] + distCost[distSymbol(ND)] + DIST_EXTRA[distSymbol(ND)] + cost[i + L];
        if (c < best) {
          best = c;
          bl = L;
          bd = ND;
        }
      }
      // longest match at a very close distance (cheapest distance code)
      const CL = m.closeLen[i];
      const CD = m.closeDist[i];
      if (CL >= 3 && CD !== D0 && CD !== ND) {
        L = CL;
        c = litCost[257 + lenSymbol(L)] + LEN_EXTRA[lenSymbol(L)] + distCost[distSymbol(CD)] + DIST_EXTRA[distSymbol(CD)] + cost[i + L];
        if (c < best) {
          best = c;
          bl = L;
          bd = CD;
        }
        if (CL > 3) {
          L = 3;
          c = litCost[257 + lenSymbol(L)] + distCost[distSymbol(CD)] + DIST_EXTRA[distSymbol(CD)] + cost[i + L];
          if (c < best) {
            best = c;
            bl = L;
            bd = CD;
          }
        }
      }
    }
    cost[i] = best;
    choiceLen[i] = bl;
    choiceDist[i] = bd;
  }
  return { choiceLen, choiceDist };
}

function parseFrequencies(data: Uint8Array, parse: Parse, from = 0, to = data.length): { litFreq: Uint32Array; distFreq: Uint32Array } {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  let i = from;
  while (i < to) {
    const L = parse.choiceLen[i];
    if (L === 1) {
      litFreq[data[i]]++;
      i++;
    } else {
      litFreq[257 + lenSymbol(L)]++;
      distFreq[distSymbol(parse.choiceDist[i])]++;
      i += L;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

/** Encode one block of filtered data as a single dynamic-Huffman deflate block. */
function encodeBlock(data: Uint8Array, parse: Parse, from: number, to: number, litLengths: Uint8Array, distLengths: Uint8Array, last: boolean, w: BitWriter): void {
  const litCodes = canonicalCodes(litLengths);
  const distCodes = canonicalCodes(distLengths);
  // Build the code-length code over lit+dist lengths (RLE with 16/17/18).
  let hlit = 29;
  while (hlit > 0 && litLengths[256 + hlit] === 0) hlit--;
  hlit += 257;
  let hdist = 30;
  while (hdist > 0 && distLengths[hdist - 1] === 0) hdist--;
  if (hdist === 0) hdist = 1;
  const all = new Array<number>(hlit + hdist);
  for (let i = 0; i < hlit; i++) all[i] = litLengths[i];
  for (let i = 0; i < hdist; i++) all[hlit + i] = distLengths[i];
  // RLE encode the lengths.
  const clSyms: number[] = [];
  const clExtra: number[] = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        clSyms.push(18);
        clExtra.push(take - 11);
        left -= take;
      }
      if (left >= 3) {
        clSyms.push(17);
        clExtra.push(left - 3);
        left = 0;
      }
      while (left-- > 0) {
        clSyms.push(0);
        clExtra.push(0);
      }
    } else {
      clSyms.push(v);
      clExtra.push(0);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        clSyms.push(16);
        clExtra.push(take - 3);
        left -= take;
      }
      while (left-- > 0) {
        clSyms.push(v);
        clExtra.push(0);
      }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const s of clSyms) clFreq[s]++;
  const clLengths = huffmanLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLengths);
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  w.write(last ? 1 : 0, 1);
  w.write(2, 2); // dynamic Huffman
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLengths[CL_ORDER[k]], 3);
  for (let k = 0; k < clSyms.length; k++) {
    const s = clSyms[k];
    w.writeHuff(clCodes[s][0], clCodes[s][1]);
    if (s === 16) w.write(clExtra[k], 2);
    else if (s === 17) w.write(clExtra[k], 3);
    else if (s === 18) w.write(clExtra[k], 7);
  }
  // Symbol stream.
  let p = from;
  while (p < to) {
    const L = parse.choiceLen[p];
    if (L === 1) {
      const b = data[p];
      w.writeHuff(litCodes[b][0], litCodes[b][1]);
      p++;
    } else {
      const ls = lenSymbol(L);
      w.writeHuff(litCodes[257 + ls][0], litCodes[257 + ls][1]);
      const le = LEN_EXTRA[ls];
      if (le > 0) w.write(L - LEN_BASE[ls], le);
      const D = parse.choiceDist[p];
      const ds = distSymbol(D);
      w.writeHuff(distCodes[ds][0], distCodes[ds][1]);
      const de = DIST_EXTRA[ds];
      if (de > 0) w.write(D - DIST_BASE[ds], de);
      p += L;
    }
  }
  w.writeHuff(litCodes[256][0], litCodes[256][1]);
}

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  const MOD = 65521;
  let i = 0;
  while (i < data.length) {
    const end = Math.min(i + 5552, data.length);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= MOD;
    b %= MOD;
  }
  return ((b << 16) | a) >>> 0;
}

/** Wrap a raw deflate stream as a zlib stream (CMF/FLG header + Adler-32). */
function zlibWrap(raw: Uint8Array, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(raw, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

/** Optimal-parse deflate of a whole filtered stream. The match finding and
 *  parse run once; the parse is then split into blocks (one block, or ~128 KiB
 *  blocks at symbol boundaries) so each block gets its own Huffman tables,
 *  and the smallest encoding wins. Returns a zlib stream. */
function deflateOptimal(data: Uint8Array): Uint8Array {
  const n = data.length;
  const maxChain = n > 2_000_000 ? 384 : 1024;
  const m = findMatches(data, maxChain);
  let model: CostModel = fixedModel();
  let parse = optimalParse(data, m, model);
  // One cost-model refinement on the real Huffman lengths.
  const { litFreq, distFreq } = parseFrequencies(data, parse);
  const litLengths = huffmanLengths(litFreq, 15);
  const distLengths = huffmanLengths(distFreq, 15);
  model = modelFromLengths(litLengths, distLengths);
  parse = optimalParse(data, m, model);
  let best: Uint8Array | null = null;
  for (const bs of [131072]) {
    const bounds: Array<[number, number]> = [];
    let start = 0;
    let acc = 0;
    let p = 0;
    while (p < n) {
      const L = parse.choiceLen[p];
      acc += L;
      p += L;
      if (acc >= bs) {
        bounds.push([start, p]);
        start = p;
        acc = 0;
      }
    }
    if (start < n) bounds.push([start, n]);
    const w = new BitWriter();
    for (let b = 0; b < bounds.length; b++) {
      const [from, to] = bounds[b];
      const f = parseFrequencies(data, parse, from, to);
      const ll = huffmanLengths(f.litFreq, 15);
      let dl = huffmanLengths(f.distFreq, 15);
      if (f.distFreq.every((x) => x === 0)) {
        dl = new Uint8Array(30);
        dl[0] = 1;
      }
      encodeBlock(data, parse, from, to, ll, dl, b === bounds.length - 1, w);
    }
    w.align();
    const cand = zlibWrap(w.result(), data);
    if (best === null || cand.length < best.length) best = cand;
  }
  return best;
}

// ---------------------------------------------------------------------- main

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
}
