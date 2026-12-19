// Builds selection masks from Cryptomatte or ID-color passes.
import { Doc, CryptoLayer, getLayer, sampleLayer } from './doc';
import type { MaskSpec } from './state';

export function cryptoById(doc: Doc, name: string): CryptoLayer | undefined {
  return doc.crypto.find((c) => c.name === name);
}

/** Name of the dominant Cryptomatte object at a pixel. */
export function cryptoNameAt(c: CryptoLayer, x: number, y: number, width: number): string | null {
  const i = y * width + x;
  let best = -1;
  let bestCov = 0;
  for (const r of c.ranks) {
    if (r.cov[i] > bestCov) {
      bestCov = r.cov[i];
      best = r.id[i];
    }
  }
  if (best < 0 || bestCov <= 0) return null;
  return c.names.get(best >>> 0) ?? idToHex(best >>> 0);
}

export function idToHex(id: number) {
  return id.toString(16).padStart(8, '0');
}

function idFromName(c: CryptoLayer, name: string): number | undefined {
  const id = c.manifest.get(name);
  if (id !== undefined) return id;
  if (/^[0-9a-f]{8}$/.test(name)) return parseInt(name, 16) >>> 0;
  return undefined;
}

/** Returns an 8-bit mask (0..255) for the spec, or null when the spec selects nothing. */
export function computeMask(doc: Doc, spec: MaskSpec): Uint8Array | null {
  const n = doc.width * doc.height;
  const out = new Float32Array(n);
  const src = spec.source;
  let any = false;
  if (src?.kind === 'crypto') {
    const c = cryptoById(doc, src.layer);
    if (c) {
      const ids = new Set<number>();
      for (const it of spec.items) {
        const id = idFromName(c, it);
        if (id !== undefined) ids.add(id);
      }
      if (ids.size) {
        any = true;
        const list = [...ids];
        const single = list.length === 1 ? list[0] : -1;
        for (const r of c.ranks) {
          const id = r.id;
          const cov = r.cov;
          if (single >= 0) {
            for (let i = 0; i < n; i++) if (id[i] === single) out[i] += cov[i];
          } else {
            for (let i = 0; i < n; i++) if (ids.has(id[i])) out[i] += cov[i];
          }
        }
      }
    }
  } else if (src?.kind === 'color') {
    const pl = getLayer(doc, src.layer);
    if (pl && pl.r && spec.colors.length) {
      any = true;
      const w = doc.width;
      const tol = Math.max(1e-4, spec.tolerance);
      const cols = spec.colors;
      for (let y = 0, i = 0; y < doc.height; y++) {
        for (let x = 0; x < w; x++, i++) {
          const [r, g, b] = sampleLayer(pl, x, y, w);
          for (const c of cols) {
            const d = Math.max(Math.abs(r - c[0]), Math.abs(g - c[1]), Math.abs(b - c[2]));
            if (d <= tol) {
              out[i] = 1;
              break;
            }
          }
        }
      }
    }
  }
  if (!any && !spec.invert) return null;
  if (spec.feather > 0) blur(out, doc.width, doc.height, spec.feather);
  const res = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    let v = Math.min(1, Math.max(0, out[i]));
    if (spec.invert) v = 1 - v;
    res[i] = Math.round(v * 255);
  }
  return res;
}

/** Approximate gaussian blur: three box blurs per axis. */
function blur(data: Float32Array, w: number, h: number, radius: number) {
  const r = Math.max(1, Math.round(radius / 2));
  const tmp = new Float32Array(data.length);
  for (let pass = 0; pass < 3; pass++) {
    boxH(data, tmp, w, h, r);
    boxV(tmp, data, w, h, r);
  }
}

function boxH(src: Float32Array, dst: Float32Array, w: number, h: number, r: number) {
  const k = 1 / (2 * r + 1);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let acc = 0;
    for (let x = -r; x <= r; x++) acc += src[row + Math.min(w - 1, Math.max(0, x))];
    for (let x = 0; x < w; x++) {
      dst[row + x] = acc * k;
      acc += src[row + Math.min(w - 1, x + r + 1)] - src[row + Math.max(0, x - r)];
    }
  }
}

function boxV(src: Float32Array, dst: Float32Array, w: number, h: number, r: number) {
  const k = 1 / (2 * r + 1);
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let y = -r; y <= r; y++) acc += src[Math.min(h - 1, Math.max(0, y)) * w + x];
    for (let y = 0; y < h; y++) {
      dst[y * w + x] = acc * k;
      acc += src[Math.min(h - 1, y + r + 1) * w + x] - src[Math.max(0, y - r) * w + x];
    }
  }
}

/** Mask-weighted mean of a pass (used to keep texture when replacing a color). */
export function maskedMean(doc: Doc, layerName: string | null, mask: Uint8Array | null): [number, number, number] {
  const pl = getLayer(doc, layerName);
  if (!pl || !mask) return [0.5, 0.5, 0.5];
  let r = 0, g = 0, b = 0, wsum = 0;
  const w = doc.width;
  const step = Math.max(1, Math.floor(Math.sqrt((doc.width * doc.height) / 400000)));
  for (let y = 0; y < doc.height; y += step) {
    for (let x = 0; x < w; x += step) {
      const m = mask[y * w + x];
      if (!m) continue;
      const c = sampleLayer(pl, x, y, w);
      r += c[0] * m;
      g += c[1] * m;
      b += c[2] * m;
      wsum += m;
    }
  }
  if (!wsum) return [0.5, 0.5, 0.5];
  return [r / wsum, g / wsum, b / wsum];
}

/** Cache of computed masks keyed by spec. */
export class MaskCache {
  private map = new Map<string, Uint8Array | null>();
  constructor(private doc: Doc) {}
  get(spec: MaskSpec): Uint8Array | null {
    const key = JSON.stringify(spec);
    if (!this.map.has(key)) {
      if (this.map.size > 40) this.map.delete(this.map.keys().next().value!);
      this.map.set(key, computeMask(this.doc, spec));
    }
    return this.map.get(key)!;
  }
  clear() {
    this.map.clear();
  }
}

/** A point inside the object, near its centre of mass, for placing a marker. Null if not visible. */
export function objectAnchor(c: CryptoLayer, name: string, width: number, height: number): [number, number] | null {
  const id = idFromName(c, name);
  const r0 = c.ranks[0];
  if (id === undefined || !r0) return null;
  const n = width * height;
  let sx = 0, sy = 0, cnt = 0;
  for (let i = 0; i < n; i++) {
    if (r0.id[i] === id && r0.cov[i] > 0.5) {
      sx += i % width;
      sy += (i / width) | 0;
      cnt++;
    }
  }
  if (!cnt) return null;
  const cx = sx / cnt, cy = sy / cnt;
  const ci = Math.round(cy) * width + Math.round(cx);
  if (r0.id[ci] === id) return [cx, cy];
  // centre falls outside (e.g. an L-shaped object): take the object pixel nearest to it
  let best = -1, bd = Infinity;
  for (let i = 0; i < n; i++) {
    if (r0.id[i] !== id || r0.cov[i] <= 0.5) continue;
    const dx = (i % width) - cx, dy = ((i / width) | 0) - cy;
    const d = dx * dx + dy * dy;
    if (d < bd) { bd = d; best = i; }
  }
  return [best % width, (best / width) | 0];
}
