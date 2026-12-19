// Light components of a Corona render whose strength can be changed for the whole picture.
import { Doc, getLayer } from './doc';

export const COMPONENTS = ['direct', 'indirect', 'reflect', 'refract', 'translucency', 'emission', 'volumetrics', 'caustics'] as const;
export type Component = (typeof COMPONENTS)[number];

const PATTERN: Record<Component, RegExp> = {
  direct: /^(denoised)?cessential_direct$/i,
  indirect: /^(denoised)?cessential_indirect$/i,
  reflect: /^(denoised)?cessential_reflect$/i,
  refract: /^(denoised)?cessential_refract$/i,
  translucency: /^(denoised)?cessential_translucency$/i,
  emission: /^(denoised)?cessential_emission$/i,
  volumetrics: /^(denoised)?cessential_volumetrics$/i,
  caustics: /^(denoised)?cshading_caustics$/i,
};

/** Layer name of a component, the denoised version when there is one; null when absent or empty. */
export function componentLayer(doc: Doc, c: Component): string | null {
  const found = doc.layers.filter((l) => PATTERN[c].test(l.name) && l.r && l.g && l.b);
  found.sort((a, b) => Number(/^denoised/i.test(b.name)) - Number(/^denoised/i.test(a.name)));
  const name = found[0]?.name ?? null;
  return name && !isEmpty(doc, name) ? name : null;
}

/** AO / dirt pass: the RPS_AO element of the RPS button, or any layer named like ao / dirt / occlusion. */
export function aoLayer(doc: Doc): string | null {
  const l = doc.layers.find((l) => /(^|[_\s.])(ao|dirt|occlusion|ambientocclusion)([_\s.]|$)/i.test(l.name) && !/^sqr/i.test(l.name));
  return l?.name ?? null;
}

const emptyCache = new WeakMap<Doc, Map<string, boolean>>();
function isEmpty(doc: Doc, name: string): boolean {
  let m = emptyCache.get(doc);
  if (!m) emptyCache.set(doc, (m = new Map()));
  if (!m.has(name)) {
    const l = getLayer(doc, name)!;
    const n = doc.width * doc.height;
    let max = 0;
    for (const ch of [l.r, l.g, l.b]) {
      const d = ch!.data;
      for (let i = 0; i < n; i += 3) if (d[i] > max) max = d[i];
    }
    m.set(name, max < 1e-4);
  }
  return m.get(name)!;
}

/** Components that are always listed for a layer (Reflect has its own slider in the layer). */
export const LAYER_COMPONENTS: Component[] = ['direct', 'indirect', 'refract', 'translucency', 'emission', 'volumetrics', 'caustics'];
