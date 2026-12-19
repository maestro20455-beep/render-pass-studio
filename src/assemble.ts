// Combines several files of one render (e.g. 3ds Max "Save All": one file per render element) into one document.
import type { Doc, PassLayer } from './doc';
import { guessRoles } from './doc';

export interface Part {
  fileName: string;
  doc: Doc;
}

export interface AssembleResult {
  doc: Doc;
  /** Files skipped because their size differs from the beauty. */
  skipped: string[];
}

const stem = (name: string) => name.replace(/\.[^.]+$/, '');

function commonPrefix(names: string[]): string {
  if (!names.length) return '';
  let p = names[0];
  for (const n of names) {
    let i = 0;
    while (i < p.length && i < n.length && p[i] === n[i]) i++;
    p = p.slice(0, i);
  }
  return p;
}

/** Element name of a file relative to the shared prefix, e.g. "render_CShading_SourceColor.exr" -> "CShading_SourceColor". */
export function elementSuffixes(fileNames: string[]): string[] {
  const stems = fileNames.map(stem);
  let prefix = commonPrefix(stems);
  // Do not cut inside an element name: keep the prefix up to its last separator, unless a file equals the prefix.
  if (!stems.includes(prefix)) {
    const m = /^(.*[._\- ])/.exec(prefix);
    prefix = m ? m[1] : '';
  }
  return stems.map((s) => s.slice(prefix.length).replace(/^[._\- ]+/, '').replace(/[._\- ]+$/, ''));
}

const BEAUTY_RE = /^(|beauty|rgba?|rgb_color|main|image)$/i;

export function assemble(parts: Part[]): AssembleResult {
  if (!parts.length) throw new Error('NO_FILES');
  if (parts.length === 1) return { doc: parts[0].doc, skipped: [] };
  const suffixes = elementSuffixes(parts.map((p) => p.fileName));
  let beautyIdx = suffixes.findIndex((s) => BEAUTY_RE.test(s));
  if (beautyIdx < 0) beautyIdx = suffixes.findIndex((s) => /beauty/i.test(s));
  if (beautyIdx < 0) {
    // the file with the most layers is most likely the main render
    beautyIdx = parts.reduce((best, p, i) => (p.doc.layers.length > parts[best].doc.layers.length ? i : best), 0);
  }
  const base = parts[beautyIdx];
  const layers: PassLayer[] = [...base.doc.layers];
  const crypto = [...base.doc.crypto];
  const skipped: string[] = [];
  const used = new Set(layers.map((l) => l.name));
  const unique = (name: string) => {
    let n = name;
    for (let k = 2; used.has(n); k++) n = `${name} (${k})`;
    used.add(n);
    return n;
  };
  parts.forEach((p, i) => {
    if (i === beautyIdx) return;
    if (p.doc.width !== base.doc.width || p.doc.height !== base.doc.height) {
      skipped.push(p.fileName);
      return;
    }
    const suffix = suffixes[i] || stem(p.fileName);
    for (const l of p.doc.layers) {
      // A single-layer file is named after the element; multilayer files keep their layer names.
      const name = l.name === '' ? suffix : p.doc.layers.length === 1 || used.has(l.name) ? `${suffix}.${l.name}` : l.name;
      layers.push({ ...l, name: unique(name) });
    }
    for (const c of p.doc.crypto) if (!crypto.some((x) => x.name === c.name)) crypto.push(c);
  });
  const doc: Doc = {
    ...base.doc,
    fileName: base.fileName,
    fileSize: parts.reduce((a, p) => a + p.doc.fileSize, 0),
    layers,
    crypto,
    roles: guessRoles(layers),
  };
  return { doc, skipped };
}
