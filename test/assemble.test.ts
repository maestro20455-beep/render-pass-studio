import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readExr } from '../src/exr/reader';
import { buildDoc, Doc } from '../src/doc';
import { assemble, elementSuffixes } from '../src/assemble';

function loadDoc(): Doc {
  const b = readFileSync(join(__dirname, 'fixtures', 'scene_zip.exr'));
  return buildDoc(readExr(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)), 'scene_zip.exr', b.byteLength);
}

/** Splits a multilayer doc into Save All-style single-layer files. */
function split(d: Doc, sep: string) {
  return d.layers.map((l) => {
    const fileName = l.name === '' ? 'kitchen_cam01.exr' : `kitchen_cam01${sep}${l.name}.exr`;
    const part: Doc = { ...d, layers: [{ ...l, name: '' }], crypto: [], fileName };
    return { fileName, doc: part };
  });
}

describe('assemble', () => {
  it('finds element names from file names', () => {
    expect(elementSuffixes(['a_cam.exr', 'a_cam_CShading_Albedo.exr', 'a_cam_CESSENTIAL_Reflect.exr'])).toEqual(['', 'CShading_Albedo', 'CESSENTIAL_Reflect']);
    expect(elementSuffixes(['r.CMasking_ID.exr', 'r.CShading_SourceColor.exr'])).toEqual(['CMasking_ID', 'CShading_SourceColor']);
  });

  for (const sep of ['_', '.']) {
    it(`combines Save All files (separator "${sep}") and assigns roles`, () => {
      const d = loadDoc();
      const parts = split(d, sep);
      const cryptoPart = { fileName: `kitchen_cam01${sep}CMasking_Cryptomatte.exr`, doc: { ...d, layers: [], crypto: d.crypto } };
      const { doc, skipped } = assemble([...parts.reverse(), cryptoPart]);
      expect(skipped).toEqual([]);
      expect(doc.fileName).toBe('kitchen_cam01.exr');
      expect(doc.roles).toEqual({
        beauty: '',
        albedo: 'CShading_SourceColor',
        lighting: 'CShading_RawComponent',
        reflect: 'CESSENTIAL_Reflect',
        mtlid: 'CMasking_ID',
        wire: null,
      });
      expect(doc.crypto.length).toBe(2);
    });
  }

  it('skips files of another size', () => {
    const d = loadDoc();
    const parts = split(d, '_').slice(0, 3);
    parts[2] = { ...parts[2], doc: { ...parts[2].doc, width: 10 } };
    expect(assemble(parts).skipped).toEqual([parts[2].fileName]);
  });
});
