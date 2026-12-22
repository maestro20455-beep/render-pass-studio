// Finds the plane of a selected surface (floor, wall, front) from the WorldPosition element and the exact
// projective mapping from image pixels to millimetres-on-the-surface. A fitted mapping is used instead of the raw
// per-pixel positions: it is free of bevels, displacement and blended edge pixels of the old covering.

export interface SurfaceGeo {
  /** Row-major 3x3: (x - cx, y - cy, 1) -> (u*w, v*w, w), u and v in scene units measured on the surface. */
  h: number[];
  cx: number;
  cy: number;
  /** Size of the visible part of the surface, scene units. */
  size: [number, number];
  /** Typical error of the mapping, scene units. */
  rms: number;
  horizontal: boolean;
}

type V3 = [number, number, number];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3): V3 => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

/** Solves A x = b (dense, partial pivoting). Returns null for a singular system. */
function solve(a: number[][], b: number[]): number[] | null {
  const n = b.length;
  const m = a.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
    if (Math.abs(m[p][c]) < 1e-14) return null;
    [m[c], m[p]] = [m[p], m[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = m[r][c] / m[c][c];
      if (f) for (let k = c; k <= n; k++) m[r][k] -= f * m[c][k];
    }
  }
  return m.map((r, i) => r[n] / r[i]);
}

export function fitSurface(mask: Uint8Array, width: number, pos: (i: number) => V3): SurfaceGeo | null {
  const core: number[] = [];
  for (let i = 0; i < mask.length; i++) if (mask[i] >= 254) core.push(i);
  if (core.length < 50) return null;
  const step = Math.max(1, Math.floor(core.length / 20000));
  const px: [number, number][] = [];
  const pw: V3[] = [];
  for (let k = 0; k < core.length; k += step) {
    const p = pos(core[k]);
    if (!p.every(Number.isFinite)) continue;
    px.push([core[k] % width, Math.floor(core[k] / width)]);
    pw.push(p);
  }
  const n = pw.length;
  if (n < 50) return null;
  const lo: V3 = [Infinity, Infinity, Infinity];
  const hi: V3 = [-Infinity, -Infinity, -Infinity];
  for (const p of pw) for (let k = 0; k < 3; k++) {
    lo[k] = Math.min(lo[k], p[k]);
    hi[k] = Math.max(hi[k], p[k]);
  }
  const extent = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  if (!(extent > 0)) return null;

  // dominant plane (RANSAC with a fixed seed, so the result is repeatable)
  let seed = 12345;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const tol = extent * 0.003;
  let best = 0;
  let N: V3 = [0, 0, 1];
  let D = 0;
  for (let it = 0; it < 150; it++) {
    const [a, b, c] = [0, 0, 0].map(() => pw[Math.min(n - 1, Math.floor(rnd() * n))]);
    const nn = cross([b[0] - a[0], b[1] - a[1], b[2] - a[2]], [c[0] - a[0], c[1] - a[1], c[2] - a[2]]);
    if (Math.hypot(...nn) < extent * extent * 1e-4) continue;
    const u = norm(nn);
    const d = dot(u, a);
    let cnt = 0;
    for (let k = 0; k < n; k += 5) if (Math.abs(dot(u, pw[k]) - d) < tol) cnt++;
    if (cnt > best) [best, N, D] = [cnt, u, d];
  }
  if (!best) return null;
  const horizontal = Math.abs(N[2]) > 0.9;
  if (Math.abs(N[2]) > 0.999) N = [0, 0, 1];
  const U: V3 = horizontal ? norm([1 - N[0] * N[0], -N[0] * N[1], -N[0] * N[2]]) : norm(cross([0, 0, 1], N));
  const V: V3 = horizontal ? cross(N, U) : norm(cross(N, U));
  if (!horizontal && V[2] < 0) for (let k = 0; k < 3; k++) V[k] = -V[k];

  let idx: number[] = [];
  // distance is measured to the fitted plane; when N was snapped to vertical, re-measure the height as a median
  const heights = pw.map((p) => dot(N, p));
  if (Math.abs(N[2]) === 1) D = [...heights].sort((a, b) => a - b)[n >> 1];
  for (let k = 0; k < n; k++) if (Math.abs(heights[k] - D) < tol) idx.push(k);
  if (idx.length < 50) return null;

  const uv = pw.map((p) => [dot(U, p), dot(V, p)]);
  const mm = (c: number) => {
    const s = idx.map((k) => uv[k][c]).sort((a, b) => a - b);
    return [s[Math.floor(s.length * 0.002)], s[Math.ceil(s.length * 0.998) - 1]];
  };
  const [u0, u1] = mm(0);
  const [v0, v1] = mm(1);
  let cx = 0;
  let cy = 0;
  for (const k of idx) {
    cx += px[k][0];
    cy += px[k][1];
  }
  cx /= idx.length;
  cy /= idx.length;

  const S = width; // pixel scale, keeps the system well conditioned
  let h: number[] | null = null;
  let rms = Infinity;
  for (let round = 0; round < 4; round++) {
    const A = Array.from({ length: 8 }, () => new Array<number>(8).fill(0));
    const B = new Array<number>(8).fill(0);
    const add = (r: number[], t: number, w: number) => {
      for (let i = 0; i < 8; i++) {
        B[i] += w * r[i] * t;
        for (let j = 0; j < 8; j++) A[i][j] += w * r[i] * r[j];
      }
    };
    for (const k of idx) {
      const x = (px[k][0] - cx) / S;
      const y = (px[k][1] - cy) / S;
      const u = (uv[k][0] - u0) / extent;
      const v = (uv[k][1] - v0) / extent;
      const den = h ? h[6] * x + h[7] * y + 1 : 1;
      const w = 1 / Math.max(den * den, 1e-6);
      add([x, y, 1, 0, 0, 0, -u * x, -u * y], u, w);
      add([0, 0, 0, x, y, 1, -v * x, -v * y], v, w);
    }
    const s = solve(A, B);
    if (!s) return null;
    h = s;
    const err = idx.map((k) => {
      const x = (px[k][0] - cx) / S;
      const y = (px[k][1] - cy) / S;
      const den = s[6] * x + s[7] * y + 1;
      return Math.hypot(((s[0] * x + s[1] * y + s[2]) / den) * extent - (uv[k][0] - u0), ((s[3] * x + s[4] * y + s[5]) / den) * extent - (uv[k][1] - v0));
    });
    const sorted = [...err].sort((a, b) => a - b);
    rms = sorted[Math.floor(sorted.length * 0.7)];
    const lim = Math.max(rms * 4, extent * 1e-5);
    const keep = idx.filter((_, i) => err[i] <= lim);
    if (keep.length > 50) idx = keep;
  }
  const q = h!;
  return {
    h: [(q[0] / S) * extent, (q[1] / S) * extent, q[2] * extent, (q[3] / S) * extent, (q[4] / S) * extent, q[5] * extent, q[6] / S, q[7] / S, 1],
    cx,
    cy,
    size: [u1 - u0, v1 - v0],
    rms,
    horizontal,
  };
}

/** Surface coordinates (scene units) of an image pixel. */
export function surfaceAt(g: SurfaceGeo, x: number, y: number): [number, number] {
  const [a, b] = [x - g.cx, y - g.cy];
  const w = g.h[6] * a + g.h[7] * b + g.h[8];
  return [(g.h[0] * a + g.h[1] * b + g.h[2]) / w, (g.h[3] * a + g.h[4] * b + g.h[5]) / w];
}
