import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readExr } from '../src/exr/reader';
import { buildDoc } from '../src/doc';
import { computeMask, cryptoNameAt } from '../src/masks';
import { emptyMask, History, initialState, createLayer } from '../src/state';
import { parseProject, serializeProject } from '../src/project';

function loadDoc() {
  const b = readFileSync(join(__dirname, 'fixtures', 'scene_zip.exr'));
  const img = readExr(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  return buildDoc(img, 'scene_zip.exr', b.byteLength);
}

describe('doc', () => {
  it('groups Corona passes and guesses roles', () => {
    const d = loadDoc();
    expect(d.roles).toEqual({
      beauty: '',
      albedo: 'CShading_SourceColor',
      lighting: 'CShading_RawComponent',
      reflect: 'CESSENTIAL_Reflect',
      mtlid: 'CMasking_ID',
      wire: null,
    });
    expect(d.crypto.map((c) => c.name).sort()).toEqual(['CryptoMaterial', 'CryptoObject']);
    expect(d.crypto[0].ranks.length).toBe(6);
    // crypto channel layers are hidden from the pass list
    expect(d.layers.some((l) => l.name.startsWith('Crypto'))).toBe(false);
  });
});

describe('masks', () => {
  it('selects a Cryptomatte material with antialiased edges', () => {
    const d = loadDoc();
    const c = d.crypto.find((x) => x.name === 'CryptoMaterial')!;
    const x = Math.floor(d.width * 0.2), y = Math.floor(d.height * 0.5);
    expect(cryptoNameAt(c, x, y, d.width)).toBe('Шкаф_фасад');
    const spec = { ...emptyMask({ kind: 'crypto', layer: 'CryptoMaterial' }), items: ['Шкаф_фасад'] };
    const m = computeMask(d, spec)!;
    expect(m[y * d.width + x]).toBe(255);
    expect(m[5 * d.width + 5]).toBe(0);
    const partial = [...m].filter((v) => v > 0 && v < 255).length;
    expect(partial).toBeGreaterThan(0);
    const inv = computeMask(d, { ...spec, invert: true })!;
    expect(inv[y * d.width + x]).toBe(0);
  });

  it('selects by ID color', () => {
    const d = loadDoc();
    const spec = { ...emptyMask({ kind: 'color', layer: 'CMasking_ID' }), colors: [[0, 0, 1] as [number, number, number]] };
    const m = computeMask(d, spec)!;
    const x = Math.floor(d.width * 0.2), y = Math.floor(d.height * 0.5);
    expect(m[y * d.width + x]).toBe(255);
    expect(m[5 * d.width + 5]).toBe(0);
  });
});

describe('state and project', () => {
  it('undo/redo and project round trip', () => {
    const d = loadDoc();
    const h = new History(initialState());
    const l = createLayer('A', { kind: 'crypto', layer: 'CryptoMaterial' });
    h.state.layers.push(l);
    h.commit();
    h.state.layers[0].adjust.hue = 40;
    h.commit();
    expect(h.undo()).toBe(true);
    expect(h.state.layers[0].adjust.hue).toBe(0);
    expect(h.redo()).toBe(true);
    expect(h.state.layers[0].adjust.hue).toBe(40);
    const p = parseProject(serializeProject(d, h.state));
    expect(p.state.layers[0].name).toBe('A');
    expect(p.source.width).toBe(d.width);
    expect(() => parseProject('{"app":"x"}')).toThrow();
  });
});
