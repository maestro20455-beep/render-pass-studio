// Which channels of a render are decoded when a file is opened. Heavy passes that are rarely needed
// (geometry, variance, shadows, light select ...) are skipped and loaded on demand.
import type { ChannelFilter } from './reader';

const SUFFIX = /^(r|red|x|u|y|v|g|green|b|blue|z|w|a|alpha)$/i;

/** Layer a channel belongs to ("" is the main RGBA); matches the grouping in doc.ts. */
export function channelLayer(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot >= 0) return name.slice(0, dot);
  return SUFFIX.test(name) ? '' : name;
}

const DEFER = /^(cgeometry_|sqr|optixnormals$|corona_fb_weights$|cinfo_|cmasking_(mask|aienhancer)|cshading_(shadows|lightselect|components|alpha|albedo)|denoisedcshading_(shadows|lightselect|components)|denoisedvisiblediffuse|visiblediffuse|rest__)/i;

export type LoadMode = 'default' | 'all' | { only: string[] };

export function filterFor(mode: LoadMode): ChannelFilter | undefined {
  if (mode === 'all') return undefined;
  if (mode === 'default') return (name) => !DEFER.test(channelLayer(name));
  const set = new Set(mode.only);
  return (name) => set.has(channelLayer(name));
}
