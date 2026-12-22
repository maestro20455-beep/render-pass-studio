// Editable state: adjustment layers and global settings, with undo/redo.

export type MaskSource =
  | { kind: 'crypto'; layer: string }
  | { kind: 'color'; layer: string };

export interface MaskSpec {
  source: MaskSource | null;
  /** Cryptomatte names (kind=crypto) */
  items: string[];
  /** Picked colors (kind=color), linear RGB */
  colors: [number, number, number][];
  tolerance: number;
  feather: number;
  invert: boolean;
}

export interface Adjust {
  physical: boolean;
  hue: number; // -180..180
  saturation: number; // -100..100
  lightness: number; // -100..100
  brightness: number; // -100..100
  contrast: number; // -100..100
  colorize: boolean;
  colorizeHue: number; // 0..360
  colorizeSat: number; // 0..100
  replace: boolean;
  replaceColor: string; // #rrggbb (sRGB)
  keepTexture: number; // 0..100
  reflections: number; // 0..200 (%)
  opacity: number; // 0..100
  /** Strength of light components inside this layer's mask, % (100 = as rendered). */
  passGain: Record<string, number>;
  /** AO / dirt strength inside the mask, 0..100 */
  ao: number;
  /** New covering (floor, wall, front) laid over the old one; null = as rendered. */
  cover?: Cover | null;
}

export type CoverLayout = 'sheet' | 'plank' | 'herringbone' | 'chevron' | 'tile';

export interface Cover {
  /** Empty: a plain colour instead of a texture. */
  textureId: string;
  color: string;
  /** Kept to show a readable message when the texture is missing on this computer. */
  textureName: string;
  layout: CoverLayout;
  length: number; // board, mm (tile: width along the wall)
  width: number; // board, mm (tile: height)
  /** Shift of neighbouring rows, fraction of the length; -1 = random. */
  shift: number;
  angle: number; // degrees
  offX: number; // mm
  offY: number; // mm
  gap: number; // joint, mm
  gapDark: number; // 0..100
  /** Joint colour; empty: a darker shade of the covering (gapDark). */
  gapColor: string;
  variation: number; // tone difference between boards, 0..100
  clean: number; // removal of the old covering's relief, 0..100
  /** Size of the texture picture, mm. */
  texW: number;
  texH: number;
  /** Scene units in mm: 1, 10 (cm), 1000 (m); 0 = guess. */
  unit: number;
}

export interface Layer {
  id: string;
  name: string;
  visible: boolean;
  mask: MaskSpec;
  adjust: Adjust;
}

export interface GlobalSettings {
  exposure: number; // EV -5..5
  highlights: number; // 0..100
  saturation: number; // -100..100
  contrast: number; // -100..100
  /** Strength of light components, % (100 = as rendered), by component key. */
  passGain: Record<string, number>;
  /** AO / dirt strength, 0..100 */
  ao: number;
}

export interface EditState {
  layers: Layer[];
  global: GlobalSettings;
  activeLayer: string | null;
  /** Objects shown as markers on the render (Cryptomatte names). */
  pins: string[];
}

export function defaultAdjust(): Adjust {
  return {
    physical: true,
    hue: 0,
    saturation: 0,
    lightness: 0,
    brightness: 0,
    contrast: 0,
    colorize: false,
    colorizeHue: 30,
    colorizeSat: 50,
    replace: false,
    replaceColor: '#b08a64',
    keepTexture: 70,
    reflections: 100,
    opacity: 100,
    passGain: {},
    ao: 0,
  };
}

export function defaultCover(): Cover {
  return {
    textureId: '', color: '#b8b0a6', textureName: '', layout: 'plank', length: 1285, width: 192, shift: -1, angle: 0, offX: 0, offY: 0,
    gap: 1.5, gapDark: 60, gapColor: '', variation: 25, clean: 60, texW: 1000, texH: 1000, unit: 0,
  };
}

export function defaultGlobal(): GlobalSettings {
  return { exposure: 0, highlights: 0, saturation: 0, contrast: 0, passGain: {}, ao: 0 };
}

export function emptyMask(source: MaskSource | null): MaskSpec {
  return { source, items: [], colors: [], tolerance: 0.02, feather: 0, invert: false };
}

let counter = 0;
export function newId(): string {
  counter++;
  return `L${Date.now().toString(36)}${counter.toString(36)}`;
}

export function createLayer(name: string, source: MaskSource | null): Layer {
  return { id: newId(), name, visible: true, mask: emptyMask(source), adjust: defaultAdjust() };
}

export function initialState(): EditState {
  return { layers: [], global: defaultGlobal(), activeLayer: null, pins: [] };
}

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

/** Holds the current state and an undo history of committed snapshots. */
export class History {
  private past: string[] = [];
  private future: string[] = [];
  private last: string;
  state: EditState;
  /** Increments on every commit; used to detect unsaved changes. */
  revision = 0;

  constructor(state: EditState = initialState()) {
    this.state = state;
    this.last = JSON.stringify(state);
  }

  reset(state: EditState) {
    this.state = clone(state);
    this.last = JSON.stringify(this.state);
    this.past = [];
    this.future = [];
    this.revision++;
  }

  /** Records the current state as an undo step if it changed since the last commit. */
  commit(): boolean {
    const now = JSON.stringify(this.state);
    if (now === this.last) return false;
    this.past.push(this.last);
    if (this.past.length > 200) this.past.shift();
    this.future = [];
    this.last = now;
    this.revision++;
    return true;
  }

  undo(): boolean {
    this.commit();
    const prev = this.past.pop();
    if (!prev) return false;
    this.future.push(this.last);
    this.last = prev;
    this.state = JSON.parse(prev);
    this.revision++;
    return true;
  }

  redo(): boolean {
    const next = this.future.pop();
    if (!next) return false;
    this.past.push(this.last);
    this.last = next;
    this.state = JSON.parse(next);
    this.revision++;
    return true;
  }

  get canUndo() {
    return this.past.length > 0 || JSON.stringify(this.state) !== this.last;
  }

  get canRedo() {
    return this.future.length > 0;
  }
}
