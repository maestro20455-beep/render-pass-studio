// Document: an opened render with its passes grouped into layers, roles and Cryptomatte data.
import type { ExrChannel, ExrImage } from './exr/reader';
import { halfTable, toHalfFloat } from './exr/half.js';

export type Role = 'beauty' | 'albedo' | 'lighting' | 'reflect' | 'mtlid' | 'wire';
export const ROLES: Role[] = ['beauty', 'albedo', 'lighting', 'reflect', 'mtlid', 'wire'];

export interface PassLayer {
  /** Layer name ("" is the main RGBA). */
  name: string;
  /** Up to four channels mapped to R, G, B, A. Single-channel layers use r only. */
  r?: ExrChannel;
  g?: ExrChannel;
  b?: ExrChannel;
  a?: ExrChannel;
}

export interface CryptoLayer {
  name: string;
  /** name -> uint32 id */
  manifest: Map<string, number>;
  /** id -> name */
  names: Map<number, string>;
  /** Pairs of (id bits, coverage) per rank. */
  ranks: { id: Uint32Array; cov: Float32Array }[];
}

export interface Doc {
  fileName: string;
  filePath?: string;
  fileSize: number;
  width: number;
  height: number;
  compression: string;
  layers: PassLayer[];
  crypto: CryptoLayer[];
  roles: Record<Role, string | null>;
  /** Layers that exist in the file but were not decoded yet (loaded on demand). */
  unloaded?: string[];
  /** Where the file can be read again to load more layers. */
  source?: { file?: File; path?: string };
}

const SUFFIX: Record<string, 'r' | 'g' | 'b' | 'a'> = {
  r: 'r', red: 'r', x: 'r', u: 'r', y: 'g', v: 'g',
  g: 'g', green: 'g', b: 'b', blue: 'b', z: 'b', w: 'b',
  a: 'a', alpha: 'a',
};

export function layerLabel(name: string): string {
  return name === '' ? 'RGBA' : name;
}

export function groupLayers(channels: ExrChannel[]): PassLayer[] {
  const map = new Map<string, PassLayer>();
  const extra: ExrChannel[] = [];
  for (const ch of channels) {
    const dot = ch.name.lastIndexOf('.');
    // A channel without a dot is part of the main RGBA only if it is R, G, B, A (or similar);
    // otherwise (e.g. Corona "CGeometry_ZDepth") it is a single-channel pass of its own.
    if (dot < 0 && !SUFFIX[ch.name.toLowerCase()]) {
      map.set(ch.name, { name: ch.name, r: ch });
      continue;
    }
    const layer = dot >= 0 ? ch.name.slice(0, dot) : '';
    const suffix = (dot >= 0 ? ch.name.slice(dot + 1) : ch.name).toLowerCase();
    let slot = SUFFIX[suffix];
    if (!map.has(layer)) map.set(layer, { name: layer });
    const pl = map.get(layer)!;
    // Corona writes single-channel passes like ZDepth as ".R" or with custom suffixes.
    if (!slot) slot = !pl.r ? 'r' : !pl.g ? 'g' : !pl.b ? 'b' : !pl.a ? 'a' : (undefined as never);
    if (!slot || pl[slot]) {
      extra.push(ch);
      continue;
    }
    pl[slot] = ch;
  }
  for (const ch of extra) map.set(ch.name, { name: ch.name, r: ch });
  return [...map.values()].sort((a, b) => (a.name === '' ? -1 : b.name === '' ? 1 : a.name.localeCompare(b.name)));
}

function parseCrypto(img: ExrImage, layers: PassLayer[]): { crypto: CryptoLayer[]; used: Set<string> } {
  const crypto: CryptoLayer[] = [];
  const used = new Set<string>();
  const keys = new Map<string, Record<string, string>>();
  for (const [k, v] of Object.entries(img.header)) {
    const m = /^cryptomatte\/([^/]+)\/(.+)$/.exec(k);
    if (!m || typeof v !== 'string') continue;
    if (!keys.has(m[1])) keys.set(m[1], {});
    keys.get(m[1])![m[2]] = v;
  }
  for (const meta of keys.values()) {
    const name = meta.name;
    if (!name) continue;
    const manifest = new Map<string, number>();
    const names = new Map<number, string>();
    try {
      const obj = JSON.parse(meta.manifest || '{}') as Record<string, string>;
      for (const [n, hex] of Object.entries(obj)) {
        const id = parseInt(hex, 16) >>> 0;
        manifest.set(n, id);
        names.set(id, n);
      }
    } catch {
      /* manifest may be in a sidecar file; names will be shown as ids */
    }
    const ranks: CryptoLayer['ranks'] = [];
    for (let i = 0; ; i++) {
      const lname = `${name}${String(i).padStart(2, '0')}`;
      const pl = layers.find((l) => l.name === lname);
      if (!pl || !pl.r || !pl.g) break;
      used.add(lname);
      const asFloat = (c?: ExrChannel) => (c && c.type === 'float' ? (c.data as Float32Array) : null);
      const rf = asFloat(pl.r), gf = asFloat(pl.g), bf = asFloat(pl.b), af = asFloat(pl.a);
      if (!rf || !gf) break;
      ranks.push({ id: new Uint32Array(rf.buffer), cov: gf });
      if (bf && af) ranks.push({ id: new Uint32Array(bf.buffer), cov: af });
    }
    if (ranks.length) crypto.push({ name, manifest, names, ranks });
  }
  return { crypto, used };
}

export function guessRoles(layers: PassLayer[]): Record<Role, string | null> {
  const find = (...tests: ((n: string) => boolean)[]) => {
    for (const test of tests) {
      const l = layers.find((x) => test(x.name.toLowerCase()));
      if (l) return l.name;
    }
    return null;
  };
  const hasRGB = (n: string) => {
    const l = layers.find((x) => x.name.toLowerCase() === n);
    return !!(l && l.r && l.g && l.b);
  };
  return {
    beauty: hasRGB('denoised') ? layers.find((x) => x.name.toLowerCase() === 'denoised')!.name : hasRGB('') ? '' : find((n) => n.includes('beauty'), (n) => n === 'rgba' || n === 'rgb'),
    albedo: find((n) => n.includes('sourcecolor') && n.includes('diff'), (n) => n.includes('sourcecolor'), (n) => n.includes('albedo'), (n) => n.includes('diffusefilter')),
    // Corona CXR stores denoised copies ("Denoised<element>"): prefer them so recolored areas stay clean.
    lighting: find((n) => n === 'denoisedcshading_rawcomponent', (n) => n.includes('rawcomponent') && n.includes('diff') && !n.startsWith('sqr'), (n) => n.includes('rawcomponent') && !n.startsWith('sqr'), (n) => n.includes('rawlighting')),
    reflect: find((n) => n === 'denoisedcessential_reflect', (n) => n.includes('cessential_reflect') && !n.startsWith('sqr'), (n) => (n.endsWith('reflect') || n.includes('reflection')) && !n.startsWith('sqr')),
    mtlid: find((n) => n.includes('cmasking_id'), (n) => n.includes('mtlid') || n.includes('materialid')),
    wire: find((n) => n.includes('wirecolor')),
  };
}

export function buildDoc(img: ExrImage, fileName: string, fileSize: number, filePath?: string, file?: File): Doc {
  const all = groupLayers(img.channels);
  const { crypto, used } = parseCrypto(img, all);
  // Hide Cryptomatte ranks and Corona's internal denoiser/variance data.
  const internal = (n: string) => /^(sqr|optixnormals$|corona_fb_weights$|cinfo_)/i.test(n);
  const layers = all.filter((l) => !used.has(l.name) && !internal(l.name));
  let unloaded: string[] | undefined;
  if (img.skipped?.length) {
    const stub = img.skipped.map((name) => ({ name, type: 'half' as const, data: new Uint16Array(0) }));
    unloaded = groupLayers(stub).map((l) => l.name).filter((n) => !internal(n) && !layers.some((l) => l.name === n));
  }
  return {
    unloaded,
    source: { file, path: filePath },
    fileName,
    filePath,
    fileSize,
    width: img.width,
    height: img.height,
    compression: img.compression,
    layers,
    crypto,
    roles: guessRoles(layers),
  };
}

export function isLossy(compression: string) {
  return /B44|DWA|PXR24/.test(compression);
}

export function getLayer(doc: Doc, name: string | null | undefined): PassLayer | undefined {
  if (name === null || name === undefined) return undefined;
  return doc.layers.find((l) => l.name === name);
}

// ---- pixel access -------------------------------------------------------

const HT = halfTable();

export function sampleChannel(ch: ExrChannel | undefined, i: number): number {
  if (!ch) return 0;
  const v = ch.data[i];
  return ch.type === 'half' ? HT[v] : v;
}

export function sampleLayer(pl: PassLayer | undefined, x: number, y: number, width: number): [number, number, number] {
  if (!pl) return [0, 0, 0];
  const i = y * width + x;
  const r = sampleChannel(pl.r, i);
  if (!pl.g && !pl.b) return [r, r, r];
  return [r, sampleChannel(pl.g, i), sampleChannel(pl.b, i)];
}

/** Interleaves a layer into RGBA half-float data for a GPU texture. */
export function layerToRGBA16(pl: PassLayer, n: number): Uint16Array {
  const out = new Uint16Array(n * 4);
  const one = 0x3c00;
  const chans = [pl.r, pl.g ?? (pl.b ? undefined : pl.r), pl.b ?? (pl.g ? undefined : pl.r), pl.a];
  for (let c = 0; c < 4; c++) {
    const ch = chans[c];
    if (!ch) {
      if (c === 3) for (let i = 0; i < n; i++) out[i * 4 + 3] = one;
      continue;
    }
    if (ch.type === 'half') {
      const d = ch.data as Uint16Array;
      for (let i = 0; i < n; i++) out[i * 4 + c] = d[i];
    } else {
      const d = ch.data as Float32Array | Uint32Array;
      const f = ch.type === 'float' ? (d as Float32Array) : Float32Array.from(d as Uint32Array);
      for (let i = 0; i < n; i++) out[i * 4 + c] = floatToHalfFast(f[i]);
    }
  }
  return out;
}

const cvt = new Float32Array(1);
const cvtU = new Uint32Array(cvt.buffer);
function floatToHalfFast(v: number): number {
  cvt[0] = v;
  const x = cvtU[0];
  const e = (x >>> 23) & 0xff;
  if (e > 112 && e < 143) {
    // normal range: round to nearest
    return (((x >>> 16) & 0x8000) | ((e - 112) << 10) | ((x >>> 13) & 0x3ff)) + ((x >>> 12) & 1);
  }
  return toHalfFloat(v);
}

/** Converts an 8-bit sRGB image into a pass layer (linear half floats). */
export function imageToLayer(name: string, rgba: Uint8ClampedArray, n: number, linearize: boolean): PassLayer {
  const lut = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    const lin = linearize ? (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)) : c;
    lut[i] = toHalfFloat(lin);
  }
  const mk = (off: number): ExrChannel => {
    const d = new Uint16Array(n);
    for (let i = 0; i < n; i++) d[i] = lut[rgba[i * 4 + off]];
    return { name: `${name}.${'RGBA'[off]}`, type: 'half', data: d };
  };
  return { name, r: mk(0), g: mk(1), b: mk(2) };
}
