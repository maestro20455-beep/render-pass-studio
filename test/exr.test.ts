import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readExr, mergeBands } from '../src/exr/reader';
import { fromHalfFloat } from '../src/exr/half.js';

const dir = join(__dirname, 'fixtures');
const samples = JSON.parse(readFileSync(join(dir, 'samples.json'), 'utf-8'));

function load(name: string) {
  const b = readFileSync(join(dir, name));
  return readExr(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
}

function value(img: ReturnType<typeof readExr>, name: string, x: number, y: number) {
  const ch = img.channels.find((c) => c.name === name);
  if (!ch) return undefined;
  const v = ch.data[y * img.width + x];
  return ch.type === 'half' ? fromHalfFloat(v) : v;
}

const cases: [string, number][] = [
  ['scene_none.exr', 0],
  ['scene_rle.exr', 0],
  ['scene_zips.exr', 0],
  ['scene_zip.exr', 0],
  ['scene_piz.exr', 0],
  ['scene_tiled.exr', 0],
  ['scene_pxr24.exr', 2e-3],
  ['scene_b44.exr', 0.05],
  ['scene_dwaa.exr', 0.08],
  ['scene_dwab.exr', 0.08],
];

describe('readExr', () => {
  for (const [file, tol] of cases) {
    it(`decodes ${file}`, () => {
      const img = load(file);
      expect(img.width).toBe(samples.width);
      expect(img.height).toBe(samples.height);
      let checked = 0;
      for (const p of samples.points) {
        for (const [name, expected] of Object.entries<number>(p.values)) {
          const got = value(img, name, p.x, p.y);
          if (got === undefined) continue;
          if (tol > 0 && name.startsWith('Crypto')) continue; // lossy codecs destroy Cryptomatte ids
          checked++;
          if (tol === 0) expect(got, `${name} @${p.x},${p.y}`).toBe(Math.fround(expected));
          else expect(Math.abs(got - expected), `${name} @${p.x},${p.y}`).toBeLessThanOrEqual(tol * Math.max(1, Math.abs(expected)));
        }
      }
      expect(checked).toBeGreaterThan(50);
    });
  }

  it('keeps cryptomatte metadata with Cyrillic names', () => {
    const img = load('scene_zip.exr');
    const keys = Object.keys(img.header).filter((k) => k.endsWith('/manifest'));
    expect(keys.length).toBe(2);
    const all = keys.map((k) => JSON.parse(img.header[k] as string));
    expect(all.some((m) => 'Шкаф_фасад' in m)).toBe(true);
  });
});

describe('channel filter', () => {
  it('skips unwanted channels, reports them and keeps the rest identical', () => {
    const b = readFileSync(join(dir, 'scene_zip.exr'));
    const buf = () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    const full = readExr(buf());
    const prefix = full.channels.find((c) => c.name.includes('.'))!.name.split('.')[0];
    const part = readExr(buf(), undefined, (n) => !n.startsWith(prefix + '.'));
    expect(part.skipped!.length).toBeGreaterThan(0);
    expect(part.skipped!.every((n) => n.startsWith(prefix + '.'))).toBe(true);
    expect(part.channels.length).toBe(full.channels.length - part.skipped!.length);
    for (const c of part.channels) expect(Buffer.from(c.data.buffer).equals(Buffer.from(full.channels.find((f) => f.name === c.name)!.data.buffer))).toBe(true);
  });
});

describe('band decoding', () => {
  for (const name of ['scene_zip.exr', 'scene_piz.exr', 'scene_tiled.exr', 'scene_none.exr', 'scene_dwab.exr']) {
    it(`bands of ${name} merge into the same image`, () => {
      const b = readFileSync(join(dir, name));
      const buf = () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      const full = readExr(buf());
      const bands = [0, 1, 2].map((i) => readExr(buf(), undefined, undefined, { index: i, count: 3 }));
      const merged = mergeBands(bands);
      expect(merged.channels.length).toBe(full.channels.length);
      for (const c of full.channels) {
        const m = merged.channels.find((x) => x.name === c.name)!;
        expect(Buffer.from(m.data.buffer).equals(Buffer.from(c.data.buffer))).toBe(true);
      }
    });
  }
});
