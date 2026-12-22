import { expect, test } from 'vitest';
import { fitSurface, surfaceAt } from '../src/surface';

// pinhole camera above a floor z=20, looking down and forward; a few pixels belong to a raised plinth
function scene(noise: number) {
  const [w, h] = [300, 200];
  const cam = [100, -500, 1600];
  const pos = new Float64Array(w * h * 3);
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    const d = [(x - w / 2) / 200, 1, -(y - h / 2) / 200 - 0.6];
    if (d[2] > -0.15) continue;
    const top = x > 280 ? 120 : 20;
    const k = (top - cam[2]) / d[2];
    pos.set([cam[0] + d[0] * k, cam[1] + d[1] * k, top + (i % 7 === 0 ? noise : 0)], i * 3);
    mask[i] = 255;
  }
  return { w, mask, at: (i: number): [number, number, number] => [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]] };
}

test('floor mapping keeps real distances', () => {
  const s = scene(2);
  const g = fitSurface(s.mask, s.w, s.at)!.planes[0];
  expect(g.horizontal).toBe(true);
  expect(g.rms).toBeLessThan(1);
  for (const [a, b] of [[[50, 120], [200, 190]], [[20, 199], [250, 90]]]) {
    const [p, q] = [a, b].map(([x, y]) => s.at(y * s.w + x));
    const [u, v] = [a, b].map(([x, y]) => surfaceAt(g, x, y));
    expect(Math.hypot(u[0] - v[0], u[1] - v[1])).toBeCloseTo(Math.hypot(p[0] - q[0], p[1] - q[1]), -1);
    expect(v[0] - u[0]).toBeCloseTo(q[0] - p[0], -1);
  }
});

test('empty selection gives no surface', () => {
  expect(fitSurface(new Uint8Array(100), 10, () => [0, 0, 0])).toBeNull();
});

// room corner seen from inside: wall A (y = 1000) for x < 500, wall B (x = 500) coming towards the camera
function corner(gap: boolean) {
  const [w, h] = [320, 200];
  const pos = new Float64Array(w * h * 3);
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    const d = [(x - w / 2) / 160, 1, -(y - h / 2) / 160];
    const kb = d[0] > 0 ? 500 / d[0] : Infinity;
    const k = Math.min(1000, kb);
    pos.set([d[0] * k, d[1] * k, 1300 + d[2] * k], i * 3);
    if (!(gap && x > 60 && x < 100)) mask[i] = 255;
  }
  return { w, mask, at: (i: number): [number, number, number] => [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]] };
}

test('two walls: joints start at the corner and continue around it', () => {
  const s = corner(false);
  const g = fitSurface(s.mask, s.w, s.at)!;
  expect(g.planes.length).toBe(2);
  const a = g.index![100 * s.w + 100];
  const b = g.index![100 * s.w + 310];
  expect(a).not.toBe(b);
  // corner at x = 160 + 80
  const [ua, va] = surfaceAt(g.planes[a], 240, 120);
  const [ub, vb] = surfaceAt(g.planes[b], 240, 120);
  expect(ua).toBeCloseTo(0, 0);
  expect(ub).toBeCloseTo(0, 0);
  expect(va).toBeCloseTo(vb, 0);
  expect(surfaceAt(g.planes[a], 100, 100)[0]).toBeLessThan(-800);
  expect(surfaceAt(g.planes[b], 310, 100)[0]).toBeGreaterThan(300);
  for (const [k, x] of [[a, 100], [b, 310]]) {
    const e = g.planes[k].edges[0];
    const [u, v] = surfaceAt(g.planes[k], x, 100);
    expect(e.a * u + e.b * v + e.c).toBeCloseTo(Math.abs(u), 0);
  }
});

test('two piers of one wall share one plane', () => {
  const s = corner(true);
  for (let y = 0; y < 200; y++) for (let x = 230; x < s.w; x++) s.mask[y * s.w + x] = 0;
  const g = fitSurface(s.mask, s.w, s.at)!;
  expect(g.planes.length).toBe(1);
  expect(surfaceAt(g.planes[0], 200, 100)[0] - surfaceAt(g.planes[0], 40, 100)[0]).toBeCloseTo(1000, 0);
});
