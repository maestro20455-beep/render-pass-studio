// Finds the plane of a selected surface (floor, wall, front) from the WorldPosition element and the exact
// projective mapping from image pixels to millimetres-on-the-surface. A fitted mapping is used instead of the raw
// per-pixel positions: it is free of bevels, displacement and blended edge pixels of the old covering.

// Selections with several faces (a wall corner, a cabinet) are split into planes that share one unfolded coordinate
// system, so the pattern continues around the corner.

/** Line where this face meets another one: a*u + b*v + c is the distance to it, positive inside this face. */
export interface SurfaceEdge {
  a: number;
  b: number;
  c: number;
  to: number;
}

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
  edges: SurfaceEdge[];
}

export interface Surface {
  /** Faces, the largest first. */
  planes: SurfaceGeo[];
  /** Face number per pixel; null when there is only one. */
  index: Uint8Array | null;
  /** Share of the selection that does not lie on any face. */
  curved: number;
}

export const MAX_PLANES = 6;
export const MAX_EDGES = 4;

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

interface Plane {
  N: V3;
  D: number;
  idx: number[];
  U: V3;
  V: V3;
  ou: number;
  ov: number;
  placed: boolean;
}

const median = (v: number[]) => [...v].sort((a, b) => a - b)[v.length >> 1];
const range = (v: number[], q = 0.002): [number, number] => {
  const s = [...v].sort((a, b) => a - b);
  return [s[Math.floor(s.length * q)], s[Math.max(0, Math.ceil(s.length * (1 - q)) - 1)]];
};

/** Least-squares plane through the points, starting from an approximate normal. */
function refine(pts: V3[], N: V3): [V3, number] {
  const c: V3 = [0, 0, 0];
  for (const p of pts) for (let k = 0; k < 3; k++) c[k] += p[k] / pts.length;
  const C = [0, 1, 2].map(() => [0, 0, 0]);
  for (const p of pts) for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) C[i][j] += ((p[i] - c[i]) * (p[j] - c[j])) / pts.length;
  const tr = C[0][0] + C[1][1] + C[2][2];
  for (let i = 0; i < 3; i++) C[i][i] += tr * 1e-7;
  for (let it = 0; it < 4; it++) {
    const x = solve(C, N);
    if (!x || !x.every(Number.isFinite)) break;
    N = norm(x as V3);
  }
  // walls and floors are exactly vertical / horizontal, keep them so
  if (Math.abs(N[2]) > 0.999) N = [0, 0, 1];
  else if (Math.abs(N[2]) < 0.02) N = norm([N[0], N[1], 0]);
  return [N, median(pts.map((p) => dot(N, p)))];
}

export function fitSurface(mask: Uint8Array, width: number, pos: (i: number) => V3): Surface | null {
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

  // faces one after another (RANSAC with a fixed seed, so the result is repeatable)
  let seed = 12345;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const tol = extent * 0.003;
  const planes: Plane[] = [];
  let rest = pw.map((_, i) => i);
  while (planes.length < MAX_PLANES && rest.length > Math.max(40, n * 0.02)) {
    const m = rest.length;
    const skip = Math.max(1, Math.floor(m / 4000));
    let best = 0;
    let N: V3 = [0, 0, 1];
    let D = 0;
    for (let it = 0; it < 200; it++) {
      // the points of a triple are taken close to each other half of the time: finds small faces too
      const i0 = Math.min(m - 1, Math.floor(rnd() * m));
      const near = it % 2 ? m : Math.max(60, m * 0.1);
      const pick = () => pw[rest[Math.min(m - 1, Math.max(0, Math.floor(i0 + (rnd() - 0.5) * near * 2)))]];
      const [a, b, c] = [pw[rest[i0]], pick(), pick()];
      const e1: V3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
      const e2: V3 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      const nn = cross(e1, e2);
      if (Math.hypot(...nn) < Math.max(Math.hypot(...e1) * Math.hypot(...e2) * 0.1, tol * tol)) continue;
      const u = norm(nn);
      const d = dot(u, a);
      let cnt = 0;
      for (let k = 0; k < m; k += skip) if (Math.abs(dot(u, pw[rest[k]]) - d) < tol) cnt++;
      if (cnt > best) [best, N, D] = [cnt, u, d];
    }
    if (!best) break;
    let idx: number[] = [];
    for (let r = 0; r < 3; r++) {
      idx = rest.filter((k) => Math.abs(dot(N, pw[k]) - D) < tol);
      if (idx.length < 30) break;
      [N, D] = refine(idx.map((k) => pw[k]), N);
    }
    if (idx.length < Math.max(30, n * 0.015)) break;
    const own = new Set(idx);
    rest = rest.filter((k) => !own.has(k));
    // leftovers next to a face already found (bevel, relief) are not a new face
    if (planes.some((q) => Math.abs(dot(q.N, N)) > 0.995 && idx.every((k, i) => i % 7 || Math.abs(dot(q.N, pw[k]) - q.D) < tol * 3))) continue;
    planes.push({ N, D, idx, U: [1, 0, 0], V: [0, 1, 0], ou: 0, ov: 0, placed: false });
  }
  if (!planes.length) return null;
  planes.sort((a, b) => b.idx.length - a.idx.length);

  // axes: u goes to the right in the picture along walls, v goes up
  const isH = (p: Plane) => Math.abs(p.N[2]) > 0.9;
  const P0 = planes[0];
  for (const p of planes) {
    if (isH(p)) continue;
    p.U = norm(cross([0, 0, 1], p.N));
    const mx = p.idx.reduce((s, k) => s + px[k][0], 0) / p.idx.length;
    const mu = p.idx.reduce((s, k) => s + dot(p.U, pw[k]), 0) / p.idx.length;
    if (p.idx.reduce((s, k) => s + (px[k][0] - mx) * (dot(p.U, pw[k]) - mu), 0) < 0) p.U = p.U.map((v) => -v) as V3;
    p.V = norm(cross(p.N, p.U));
    if (p.V[2] < 0) p.V = p.V.map((v) => -v) as V3;
  }
  for (const p of planes) {
    if (!isH(p)) continue;
    const ref: V3 = isH(P0) ? [1, 0, 0] : P0.U;
    const d = dot(ref, p.N);
    p.U = norm([ref[0] - d * p.N[0], ref[1] - d * p.N[1], ref[2] - d * p.N[2]]);
    p.V = cross(p.N, p.U);
    if (p === P0 || isH(P0)) continue;
    // top of a cabinet: v (the direction of upright grain) along its longer side
    const size = [p.U, p.V].map((a) => range(p.idx.map((k) => dot(a, pw[k])))).map(([a, b]) => b - a);
    if (size[0] > size[1]) [p.U, p.V] = [p.V, p.U];
  }

  // corners: lines where two faces really meet and end
  type Raw = { a: number; b: number; c: number; to: number; at: V3 };
  const raw: Raw[][] = planes.map(() => []);
  const side = (i: number, j: number) => {
    const [p, q] = [planes[i], planes[j]];
    const sin = Math.sqrt(Math.max(0, 1 - dot(p.N, q.N) ** 2));
    if (sin < 0.25) return null;
    const s = p.idx.map((k) => (dot(q.N, pw[k]) - q.D) / sin);
    const plus = s.filter((v) => v > 0).length / s.length;
    const deep = Math.abs(median(s));
    const sg = plus > 0.5 ? 1 : -1;
    // relief around the corner may stick out a little
    if (s.filter((v) => v * sg < -Math.min(tol, deep * 0.2)).length > s.length * 0.03) return null;
    const near = p.idx.filter((_, k) => Math.abs(s[k]) < extent * 0.02);
    if (near.length < 3) return null;
    return { sin, sg, near };
  };
  for (let i = 0; i < planes.length; i++) for (let j = i + 1; j < planes.length; j++) {
    const [A, B] = [side(i, j), side(j, i)];
    if (!A || !B) continue;
    const t = norm(cross(planes[i].N, planes[j].N));
    const [a0, a1] = range(A.near.map((k) => dot(t, pw[k])), 0.02);
    const [b0, b1] = range(B.near.map((k) => dot(t, pw[k])), 0.02);
    if (Math.min(a1, b1) - Math.max(a0, b0) < 0.1 * Math.min(a1 - a0, b1 - b0)) continue;
    // a point on the corner line
    const m = (Math.max(a0, b0) + Math.min(a1, b1)) / 2;
    const at = solve([planes[i].N, planes[j].N, t], [planes[i].D, planes[j].D, m]) as V3 | null;
    if (!at) continue;
    for (const [x, y, S] of [[i, j, A], [j, i, B]] as const) {
      const [p, q] = [planes[x], planes[y]];
      const f = S.sg / S.sin;
      raw[x].push({ a: dot(q.N, p.U) * f, b: dot(q.N, p.V) * f, c: (p.D * dot(p.N, q.N) - q.D) * f, to: y, at });
    }
  }

  // origins: unfold the walls around the corners; a corner of the main face is where the first tiles start
  const uvRange = (p: Plane, a: V3) => range(p.idx.map((k) => dot(a, pw[k])));
  const upright = planes.filter((p) => !isH(p));
  const floorV = upright.length ? Math.min(...upright.map((p) => uvRange(p, p.V)[0])) : 0;
  const corner = !isH(P0) ? raw[0].find((e) => !isH(planes[e.to])) : undefined;
  P0.ou = corner ? dot(P0.U, corner.at) : uvRange(P0, P0.U)[0];
  P0.ov = isH(P0) ? uvRange(P0, P0.V)[0] : floorV;
  P0.placed = true;
  for (let queue = [0]; queue.length; ) {
    const i = queue.shift()!;
    for (const e of raw[i]) {
      const [p, q] = [planes[i], planes[e.to]];
      if (q.placed) continue;
      if (isH(p) || isH(q)) {
        q.ou = Math.abs(dot(q.U, p.U)) > 0.9 ? p.ou * Math.sign(dot(q.U, p.U)) : dot(q.U, e.at);
        q.ov = isH(q) ? (Math.abs(dot(q.V, p.U)) > 0.9 ? p.ou * Math.sign(dot(q.V, p.U)) : dot(q.V, e.at)) : floorV;
      } else {
        q.ou = dot(q.U, e.at) - (dot(p.U, e.at) - p.ou);
        q.ov = floorV;
      }
      q.placed = true;
      queue.push(e.to);
    }
  }
  for (const q of planes) {
    if (q.placed) continue;
    const twin = planes.find((p) => p.placed && dot(p.U, q.U) > 0.99); // parallel wall, niche
    q.ou = twin ? twin.ou : uvRange(q, q.U)[0];
    q.ov = isH(q) ? (twin && isH(twin) ? twin.ov : uvRange(q, q.V)[0]) : floorV;
    q.placed = true;
  }

  const out: SurfaceGeo[] = [];
  for (const [i, p] of planes.entries()) {
    const g = mapping(p, px, pw, width, extent);
    if (!g) {
      if (i === 0) return null;
      out.push({ ...out[0], edges: [] });
      continue;
    }
    g.horizontal = isH(p);
    g.edges = raw[i].slice(0, MAX_EDGES).map((e) => ({ a: e.a, b: e.b, c: e.c + e.a * p.ou + e.b * p.ov, to: e.to }));
    out.push(g);
  }
  const onFace = planes.reduce((s, p) => s + p.idx.length, 0) / n;
  return { planes: out, index: planes.length > 1 ? faceIndex(mask, width, pos, planes) : null, curved: 1 - onFace };
}

/** The nearest face for every pixel of the mask; blended border pixels follow their clean neighbours. */
function faceIndex(mask: Uint8Array, width: number, pos: (i: number) => V3, planes: Plane[]): Uint8Array {
  const idx = new Uint8Array(mask.length);
  const height = mask.length / width;
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] < 254) continue;
    const p = pos(i);
    let best = Infinity;
    for (let k = 0; k < planes.length; k++) {
      const d = Math.abs(dot(planes[k].N, p) - planes[k].D);
      if (d < best) [best, idx[i]] = [d, k];
    }
  }
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] || mask[i] >= 254) continue;
    const [x, y] = [i % width, Math.floor(i / width)];
    let best = Infinity;
    for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
      const [qx, qy] = [x + dx, y + dy];
      if (qx < 0 || qy < 0 || qx >= width || qy >= height) continue;
      const q = qy * width + qx;
      const d = dx * dx + dy * dy;
      if (mask[q] >= 254 && d < best) [best, idx[i]] = [d, idx[q]];
    }
  }
  return idx;
}

/** Exact projective mapping of one face, fitted to its own pixels. */
function mapping(p: Plane, px: [number, number][], pw: V3[], S: number, extent: number): SurfaceGeo | null {
  let idx = p.idx;
  const uv = new Map(idx.map((k) => [k, [dot(p.U, pw[k]) - p.ou, dot(p.V, pw[k]) - p.ov] as [number, number]]));
  const [u0, u1] = range([...uv.values()].map((v) => v[0]));
  const [v0, v1] = range([...uv.values()].map((v) => v[1]));
  let cx = 0;
  let cy = 0;
  for (const k of idx) {
    cx += px[k][0] / idx.length;
    cy += px[k][1] / idx.length;
  }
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
      const u = (uv.get(k)![0] - u0) / extent;
      const v = (uv.get(k)![1] - v0) / extent;
      const den = h ? h[6] * x + h[7] * y + 1 : 1;
      const w = 1 / Math.max(den * den, 1e-6);
      add([x, y, 1, 0, 0, 0, -u * x, -u * y], u, w);
      add([0, 0, 0, x, y, 1, -v * x, -v * y], v, w);
    }
    const s = solve(A, B);
    if (!s || !s.every(Number.isFinite)) return null;
    h = s;
    const err = idx.map((k) => {
      const x = (px[k][0] - cx) / S;
      const y = (px[k][1] - cy) / S;
      const den = s[6] * x + s[7] * y + 1;
      return Math.hypot(((s[0] * x + s[1] * y + s[2]) / den) * extent + u0 - uv.get(k)![0], ((s[3] * x + s[4] * y + s[5]) / den) * extent + v0 - uv.get(k)![1]);
    });
    const sorted = [...err].sort((a, b) => a - b);
    rms = sorted[Math.floor(sorted.length * 0.7)];
    const lim = Math.max(rms * 4, extent * 1e-5);
    const keep = idx.filter((_, i) => err[i] <= lim);
    if (keep.length >= 30) idx = keep;
  }
  const q = h!;
  // shift by (u0, v0): row_u += u0 * row_w
  const w = [q[6] / S, q[7] / S, 1];
  return {
    h: [(q[0] / S) * extent + u0 * w[0], (q[1] / S) * extent + u0 * w[1], q[2] * extent + u0, (q[3] / S) * extent + v0 * w[0], (q[4] / S) * extent + v0 * w[1], q[5] * extent + v0, ...w],
    cx,
    cy,
    size: [u1 - u0, v1 - v0],
    rms,
    horizontal: false,
    edges: [],
  };
}

/** Surface coordinates (scene units) of an image pixel. */
export function surfaceAt(g: SurfaceGeo, x: number, y: number): [number, number] {
  const [a, b] = [x - g.cx, y - g.cy];
  const w = g.h[6] * a + g.h[7] * b + g.h[8];
  return [(g.h[0] * a + g.h[1] * b + g.h[2]) / w, (g.h[3] * a + g.h[4] * b + g.h[5]) / w];
}
