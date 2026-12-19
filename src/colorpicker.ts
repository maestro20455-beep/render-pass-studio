// Color picker: square, wheel and slider modes, HEX field, copy button and screen eyedropper.
import { t } from './i18n';

export type PickerTab = 'square' | 'wheel' | 'sliders';
type RGB = [number, number, number];

export function hexToRgb255(hex: string): RGB {
  const n = parseInt(hex.replace('#', '').padEnd(6, '0').slice(0, 6), 16) || 0;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
export const rgbToHex = (r: number, g: number, b: number) =>
  '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');

export function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d > 0) {
    if (mx === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (mx === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
  }
  return [h, mx === 0 ? 0 : d / mx, mx];
}

export function hsvToRgb(h: number, s: number, v: number): RGB {
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    return Math.round((v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 255);
  };
  return [f(5), f(3), f(1)];
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', attrs: Record<string, string> = {}): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

export interface PickerOptions {
  value: string;
  open: boolean;
  tab: PickerTab;
  /** Called on every change while the user drags. */
  onInput(hex: string): void;
  /** Called when a gesture ends (undo step). */
  onCommit(): void;
  onUi(open: boolean, tab: PickerTab): void;
  onCopy(hex: string): void;
}

export function createColorPicker(o: PickerOptions): HTMLElement {
  let [h, s, v] = rgbToHsv(...hexToRgb255(o.value));
  let open = o.open;
  let tab = o.tab;

  const root = el('div', 'cp');
  const preview = el('button', 'cp-preview', { type: 'button' });
  const hexInput = el('input', 'cp-hex', { type: 'text', maxlength: '7', spellcheck: 'false' });
  const copyBtn = el('button', 'btn small', { type: 'button' });
  copyBtn.textContent = t('cpCopy');
  const head = el('div', 'cp-head');
  head.append(preview, hexInput, copyBtn);
  if ('EyeDropper' in window) {
    const pick = el('button', 'btn small', { type: 'button', title: t('cpPickTip') });
    pick.textContent = t('cpPick');
    pick.onclick = async () => {
      try {
        const r = await new (window as unknown as { EyeDropper: new () => { open(): Promise<{ sRGBHex: string }> } }).EyeDropper().open();
        setRgb(...hexToRgb255(r.sRGBHex));
        emit();
        o.onCommit();
      } catch {
        /* cancelled */
      }
    };
    head.append(pick);
  }

  const body = el('div', 'cp-body');
  const tabs = el('div', 'cp-tabs');
  const tabBtns = new Map<PickerTab, HTMLButtonElement>();
  const panels = new Map<PickerTab, HTMLElement>();
  for (const [key, label] of [['square', t('cpSquare')], ['wheel', t('cpWheel')], ['sliders', t('cpSliders')]] as [PickerTab, string][]) {
    const b = el('button', 'btn small', { type: 'button' });
    b.textContent = label;
    b.onclick = () => {
      tab = key;
      o.onUi(open, tab);
      showTab();
    };
    tabBtns.set(key, b);
    tabs.append(b);
  }

  const hex = () => rgbToHex(...hsvToRgb(h, s, v));
  const setRgb = (r: number, g: number, b: number) => {
    const [nh, ns, nv] = rgbToHsv(r, g, b);
    if (ns > 0 && nv > 0) h = nh;
    s = ns;
    v = nv;
  };
  const emit = () => {
    refresh();
    o.onInput(hex());
  };

  const drag = (target: HTMLElement, move: (x: number, y: number, w: number, hh: number) => void) => {
    const at = (e: PointerEvent) => {
      const r = target.getBoundingClientRect();
      move(e.clientX - r.left, e.clientY - r.top, r.width, r.height);
      emit();
    };
    target.addEventListener('pointerdown', (e) => {
      target.setPointerCapture(e.pointerId);
      at(e);
    });
    target.addEventListener('pointermove', (e) => {
      if (target.hasPointerCapture(e.pointerId)) at(e);
    });
    target.addEventListener('pointerup', (e) => {
      if (target.hasPointerCapture(e.pointerId)) {
        target.releasePointerCapture(e.pointerId);
        o.onCommit();
      }
    });
  };

  const range = (min: number, max: number, cls: string) => {
    const r = el('input', cls, { type: 'range', min: String(min), max: String(max), step: '1' });
    return r;
  };

  // --- square ---
  const sqPanel = el('div', 'cp-panel');
  const sq = el('div', 'cp-sq');
  const sqDot = el('div', 'cp-dot');
  sq.append(sqDot);
  const hueRange = range(0, 360, 'cp-range cp-hue');
  hueRange.oninput = () => {
    h = Number(hueRange.value);
    emit();
  };
  hueRange.onchange = () => o.onCommit();
  drag(sq, (x, y, w, hh) => {
    s = Math.max(0, Math.min(1, x / w));
    v = 1 - Math.max(0, Math.min(1, y / hh));
  });
  sqPanel.append(sq, hueRange);
  panels.set('square', sqPanel);

  // --- wheel ---
  const wheelPanel = el('div', 'cp-panel');
  const wheelBox = el('div', 'cp-wheel');
  const canvas = el('canvas', '', { width: '300', height: '300' });
  const wheelDot = el('div', 'cp-dot');
  wheelBox.append(canvas, wheelDot);
  const valRange = range(0, 100, 'cp-range cp-val');
  valRange.oninput = () => {
    v = Number(valRange.value) / 100;
    emit();
  };
  valRange.onchange = () => o.onCommit();
  drag(wheelBox, (x, y, w, hh) => {
    const dx = x - w / 2, dy = y - hh / 2;
    const R = w / 2;
    h = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
    s = Math.min(1, Math.hypot(dx, dy) / R);
  });
  wheelPanel.append(wheelBox, valRange);
  panels.set('wheel', wheelPanel);
  let wheelV = -1;
  const drawWheel = () => {
    if (wheelV === v) return;
    wheelV = v;
    const c = canvas.getContext('2d')!;
    const N = 300, R = N / 2;
    const img = c.createImageData(N, N);
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        const dx = x + 0.5 - R, dy = y + 0.5 - R;
        const r = Math.hypot(dx, dy);
        if (r > R) continue;
        const hh = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 360;
        const [rr, gg, bb] = hsvToRgb(hh, r / R, v);
        const i = (y * N + x) * 4;
        img.data[i] = rr; img.data[i + 1] = gg; img.data[i + 2] = bb;
        img.data[i + 3] = r > R - 1 ? Math.round((R - r) * 255) : 255;
      }
    }
    c.putImageData(img, 0, 0);
  };

  // --- sliders (RGB and HSB) ---
  const slPanel = el('div', 'cp-panel');
  const rows: { label: string; max: number; input: HTMLInputElement; num: HTMLElement; get: () => number; set: (n: number) => void; bg: () => string }[] = [];
  const addRow = (label: string, max: number, get: () => number, set: (n: number) => void, bg: () => string) => {
    const row = el('label', 'cp-row');
    const name = el('span', 'cp-lbl');
    name.textContent = label;
    const input = range(0, max, 'cp-range');
    const num = el('span', 'cp-num');
    input.oninput = () => {
      set(Number(input.value));
      emit();
    };
    input.onchange = () => o.onCommit();
    row.append(name, input, num);
    slPanel.append(row);
    rows.push({ label, max, input, num, get, set, bg });
  };
  const rgbNow = () => hsvToRgb(h, s, v);
  const lin = (a: RGB, b: RGB) => `linear-gradient(to right, ${rgbToHex(...a)}, ${rgbToHex(...b)})`;
  addRow('R', 255, () => rgbNow()[0], (n) => { const c = rgbNow(); setRgb(n, c[1], c[2]); }, () => { const c = rgbNow(); return lin([0, c[1], c[2]], [255, c[1], c[2]]); });
  addRow('G', 255, () => rgbNow()[1], (n) => { const c = rgbNow(); setRgb(c[0], n, c[2]); }, () => { const c = rgbNow(); return lin([c[0], 0, c[2]], [c[0], 255, c[2]]); });
  addRow('B', 255, () => rgbNow()[2], (n) => { const c = rgbNow(); setRgb(c[0], c[1], n); }, () => { const c = rgbNow(); return lin([c[0], c[1], 0], [c[0], c[1], 255]); });
  slPanel.append(el('div', 'cp-sep'));
  addRow('H', 360, () => h, (n) => { h = n; }, () => 'linear-gradient(to right,#f00,#ff0,#0f0,#0ff,#00f,#f0f,#f00)');
  addRow('S', 100, () => s * 100, (n) => { s = n / 100; }, () => lin(hsvToRgb(h, 0, v), hsvToRgb(h, 1, v)));
  addRow('V', 100, () => v * 100, (n) => { v = n / 100; }, () => lin(hsvToRgb(h, s, 0), hsvToRgb(h, s, 1)));
  panels.set('sliders', slPanel);

  body.append(tabs, sqPanel, wheelPanel, slPanel);
  root.append(head, body);

  function showTab() {
    for (const [k, p] of panels) p.hidden = k !== tab;
    for (const [k, b] of tabBtns) b.classList.toggle('active', k === tab);
    refresh();
  }

  function refresh() {
    const hx = hex();
    preview.style.background = hx;
    if (document.activeElement !== hexInput) hexInput.value = hx;
    if (!open) return;
    if (tab === 'square') {
      sq.style.background = `linear-gradient(to top,#000,transparent),linear-gradient(to right,#fff,hsl(${h},100%,50%))`;
      sqDot.style.left = `${s * 100}%`;
      sqDot.style.top = `${(1 - v) * 100}%`;
      sqDot.style.background = hx;
      hueRange.value = String(Math.round(h));
    } else if (tab === 'wheel') {
      drawWheel();
      const a = (h * Math.PI) / 180;
      wheelDot.style.left = `${50 + Math.cos(a) * s * 50}%`;
      wheelDot.style.top = `${50 + Math.sin(a) * s * 50}%`;
      wheelDot.style.background = hx;
      valRange.value = String(Math.round(v * 100));
      valRange.style.background = lin(hsvToRgb(h, s, 0), hsvToRgb(h, s, 1));
    } else {
      for (const r of rows) {
        const val = Math.round(r.get());
        r.input.value = String(val);
        r.num.textContent = String(val);
        r.input.style.background = r.bg();
      }
    }
  }

  const setOpen = (on: boolean) => {
    open = on;
    body.hidden = !open;
    preview.classList.toggle('on', open);
    o.onUi(open, tab);
    if (open) showTab();
  };
  preview.onclick = () => setOpen(!open);
  copyBtn.onclick = () => o.onCopy(hex());
  hexInput.oninput = () => {
    const m = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(hexInput.value.trim());
    if (!m) return;
    let x = m[1];
    if (x.length === 3) x = x.split('').map((c) => c + c).join('');
    setRgb(...hexToRgb255(x));
    emit();
  };
  hexInput.onchange = () => {
    hexInput.value = hex();
    o.onCommit();
  };

  body.hidden = !open;
  preview.classList.toggle('on', open);
  hexInput.value = hex();
  preview.style.background = hex();
  showTab();
  return root;
}
