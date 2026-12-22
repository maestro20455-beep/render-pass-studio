// Application controller and UI.
import { buildDoc, Doc, getLayer, imageToLayer, isLossy, layerLabel, layerToRGBA16, Role, ROLES, sampleLayer } from './doc';
import { mergeBands, type ExrImage } from './exr/reader';
import type { LoadMode } from './exr/wanted';
import { Renderer, LayerUniforms, CoverUniforms, DisplayOptions, PassUniforms } from './gl';
import { getLang, hasKey, Key, setLang, t } from './i18n';
import { cryptoById, cryptoNameAt, MaskCache, maskedMean, objectAnchor } from './masks';
import { createColorPicker, PickerTab, hexToRgb255, rgbToHex } from './colorpicker';
import { desktop, filesFromDrop, listBackups, pathOf, pickFile, pickFiles, readBackup, saveAs, writeBackup } from './platform';
import { assemble } from './assemble';
import { aoLayer, componentLayer, COMPONENTS, LAYER_COMPONENTS, Component } from './passes';
import { parseProject, projectKey, ProjectFile, serializeProject } from './project';
import { blobToDataUrl, dataUrlToBlob, libAll, libDelete, libPut, LibTexture, makeTexture } from './library';
import { fitSurface, Surface } from './surface';
import { Adjust, Cover, CoverLayout, createLayer, defaultAdjust, defaultCover, defaultGlobal, History, initialState, Layer, MaskSource } from './state';

type Child = Node | string | null | undefined | false;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, unknown> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'class') el.className = String(v);
    else if (k === 'style') el.setAttribute('style', String(v));
    else if (k in el && typeof v !== 'string') (el as unknown as Record<string, unknown>)[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

const srgbToLin = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const linToSrgb = (c: number) => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(Math.max(c, 0), 1 / 2.4) - 0.055);

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function formatSize(bytes: number) {
  if (bytes > 1 << 30) return (bytes / (1 << 30)).toFixed(1) + ' GB';
  if (bytes > 1 << 20) return (bytes / (1 << 20)).toFixed(0) + ' MB';
  return (bytes / 1024).toFixed(0) + ' KB';
}

const BACKUP_INTERVAL = 30_000;

const GROUTS = ['#e9e6df', '#a8a59e', '#3a3a3a']; // white, grey, graphite

type PanelTab = 'material' | 'color' | 'light' | 'picture';
const PANEL_TABS: PanelTab[] = ['material', 'color', 'light', 'picture'];

const icon = (d: string) => `<svg viewBox="0 0 36 28"><rect x="1" y="1" width="34" height="26" rx="2"/><path d="${d}"/></svg>`;
const LAYOUT_ICONS: Record<CoverLayout, string> = {
  sheet: icon(''),
  plank: icon('M1 9.7H35M1 18.3H35M22 1V9.7M11 9.7V18.3M27 18.3V27'),
  herringbone: icon('M1 13L13 1M1 25L25 1M11 27L35 3M23 27L35 15M7 7L15 15M13 13L21 21M19 7L27 15M13 1L21 9M25 13L33 21M7 19L15 27M25 1L33 9'),
  chevron: icon('M12.3 1V27M23.7 1V27M1 9L12.3 1L23.7 9L35 1M1 18L12.3 10L23.7 18L35 10M1 27L12.3 19L23.7 27L35 19'),
  tile: icon('M1 14H35M12.3 1V27M23.7 1V27'),
};

export class App {
  private doc: Doc | null = null;
  private renderer!: Renderer;
  private history = new History();
  private masks: MaskCache | null = null;
  private uploadedMasks = new Map<string, string>();
  private means = new Map<string, [number, number, number]>();
  private view = { zoom: 1, panX: 0, panY: 0 };
  private split: number | null = null; // fraction of canvas width
  private showMask = false;
  private viewKey: string | null = null;
  private simple = localStorage.getItem('rps.mode') !== 'advanced';
  private projectPath: string | undefined;
  private savedRevision = 0;
  private backupRevision = 0;
  private lastBackupTime = 0;
  private backupTimer: number | undefined;
  private pendingProject: ProjectFile | null = null;
  private needComposite = false;
  private needDraw = false;
  private objectFilter = '';
  private hoverName: string | null = null;
  private hoverTip!: HTMLElement;
  private pinLayer!: HTMLElement;
  private anchors = new Map<string, [number, number] | null>();
  private showPins = localStorage.getItem('rps.pins') !== 'off';
  private listCollapsed = localStorage.getItem('rps.list') !== 'on';
  private scrollToSelected = false;
  private update: { latest: string; name: string; url: string; size: number } | null = null;
  private buildSha = '';
  private tab: PanelTab = (localStorage.getItem('rps.tab') as PanelTab) || 'material';
  private folds = new Set<string>();
  private pickerOpen = (JSON.parse(localStorage.getItem('rps.picker') || '{}') as { open?: boolean }).open ?? false;
  private pickerTab: PickerTab = (JSON.parse(localStorage.getItem('rps.picker') || '{}') as { tab?: PickerTab }).tab ?? 'square';

  private library: LibTexture[] = [];
  private surfaces = new Map<string, Surface | null>();
  private dirtReady = false;
  private dirtAsked = false;
  private sceneSize = 0; // extent of everything visible, scene units
  private showOutline = localStorage.getItem('rps.outline') !== 'off';
  private loadingImages = new Set<string>();
  private passVersion = 0;
  private positionAsked = false;

  private root: HTMLElement;
  private canvas!: HTMLCanvasElement;
  private viewport!: HTMLElement;
  private leftPanel!: HTMLElement;
  private rightPanel!: HTMLElement;
  private toolbar!: HTMLElement;
  private status!: HTMLElement;
  private overlay!: HTMLElement;

  constructor(root: HTMLElement) {
    this.root = root;
    this.buildShell();
    try {
      this.renderer = new Renderer(this.canvas);
    } catch {
      this.overlay.textContent = t('webglError');
      this.overlay.hidden = false;
      return;
    }
    this.bindViewport();
    this.bindKeys();
    new ResizeObserver(() => this.resizeCanvas()).observe(this.viewport);
    this.renderAll();
    const loop = () => {
      if (this.needComposite) this.composite();
      if (this.needDraw) this.draw();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    window.addEventListener('beforeunload', (e) => {
      this.backupNow();
      if (this.isDirty()) e.preventDefault();
    });
    (window as unknown as { rpsApp: App }).rpsApp = this;
    void this.reloadLibrary();
    if (desktop) {
      desktop.onOpenFile((p) => void this.openPath(p));
      void this.checkUpdate(false);
      void desktop.getInitialFile().then((p) => {
        if (p) void this.openPath(p);
      });
    }
  }

  /** Opens an EXR or project by path (desktop only: file association, second instance). */
  async openPath(path: string) {
    if (!desktop) return;
    const name = path.split(/[\\/]/).pop() || path;
    try {
      const inFolder = await desktop.listRenderFiles(path);
      if (inFolder) {
        const files: File[] = [];
        for (const p of inFolder) {
          const buf = await desktop.readFile(p);
          files.push(new File([buf], p.split(/[\\/]/).pop() || p));
        }
        await this.openFiles(files);
        return;
      }
      if (/\.rpsproj$/i.test(name)) {
        const buf = await desktop.readFile(path);
        await this.loadProject(parseProject(new TextDecoder().decode(buf)), path);
      } else {
        const buf = await desktop.readFile(path);
        await this.openFile(new File([], name), { path, buffer: buf, keepEdits: this.sameScene(name) });
      }
    } catch (err) {
      this.toast(`${t('errGeneric')}: ${(err as Error).message}`, 'error');
    }
  }

  // ---- shell ------------------------------------------------------------

  private buildShell() {
    this.toolbar = h('header', { class: 'toolbar' });
    this.leftPanel = h('aside', { class: 'panel left' });
    this.rightPanel = h('aside', { class: 'panel right' });
    this.canvas = h('canvas', { class: 'view' });
    this.overlay = h('div', { class: 'overlay', hidden: true });
    this.status = h('footer', { class: 'status' });
    this.hoverTip = h('div', { class: 'hover-tip', hidden: true });
    this.pinLayer = h('div', { class: 'pins' });
    this.viewport = h('section', { class: 'viewport' }, this.canvas, this.pinLayer, this.hoverTip, this.overlay);
    if (this.listCollapsed) this.leftPanel.classList.add('collapsed');
    this.root.append(this.toolbar, h('main', { class: 'main' }, this.leftPanel, this.viewport, this.rightPanel), this.status);
  }

  private renderAll() {
    this.renderToolbar();
    this.renderLeft();
    this.renderRight();
    this.root.classList.toggle('simple', this.simple);
    if (!this.doc) {
      this.overlay.hidden = false;
      this.overlay.replaceChildren(h('div', { class: 'drop-hint' }, t('dropHint')));
    }
    this.setStatus('');
  }

  private btn(label: string, onclick: () => void, opts: { title?: string; active?: boolean; disabled?: boolean; cls?: string } = {}) {
    return h('button', { class: `btn ${opts.cls ?? ''} ${opts.active ? 'active' : ''}`, title: opts.title, disabled: opts.disabled, onclick }, label);
  }

  private renderToolbar() {
    const hasDoc = !!this.doc;
    this.toolbar.replaceChildren(
      h('div', { class: 'brand' }, t('appName')),
      this.btn(t('open'), () => this.openDialog(), { title: 'Ctrl+O' }),
      this.btn(t('openProject'), () => this.openProjectDialog()),
      this.btn(t('saveProject'), () => this.saveProject(), { disabled: !hasDoc, title: 'Ctrl+S' }),
      this.btn(t('export'), () => this.exportDialog(), { disabled: !hasDoc }),
      this.btn(t('backups'), () => this.backupsDialog()),
      h('span', { class: 'sep' }),
      this.btn('↶', () => this.undo(), { title: `${t('undo')} (Ctrl+Z)`, disabled: !this.history.canUndo }),
      this.btn('↷', () => this.redo(), { title: `${t('redo')} (Ctrl+Y)`, disabled: !this.history.canRedo }),
      this.btn(t('beforeAfter'), () => this.toggleSplit(), { active: this.split !== null, disabled: !hasDoc, title: 'B' }),
      this.btn(t('refresh'), () => void this.refresh(), { disabled: !desktop || !this.doc?.filePath, title: desktop ? t('refreshTip') : t('refreshDesktopOnly') }),
      h('span', { class: 'sep' }),
      this.btn(t('listToggle'), () => this.toggleList(), { active: !this.listCollapsed, title: t('listToggleTip') }),
      this.btn(t('pinsToggle'), () => this.togglePins(), { active: this.showPins, disabled: !hasDoc, title: t('pinsToggleTip') }),
      this.btn(t('outlineToggle'), () => this.toggleOutline(), { active: this.showOutline, disabled: !hasDoc, title: t('outlineTip') }),
      h('span', { class: 'grow' }),
      desktop
        ? this.btn(this.update ? t('updateAvail') : t('updateCheck'), () => void this.updateClick(), {
            active: !!this.update,
            title: this.buildSha ? `${t('build')}: ${this.buildSha}` : '',
          })
        : '',
      h('span', { class: 'label' }, t('mode') + ':'),
      this.btn(t('simple'), () => this.setMode(true), { active: this.simple }),
      this.btn(t('advanced'), () => this.setMode(false), { active: !this.simple }),
      h('span', { class: 'sep' }),
      this.btn(getLang() === 'ru' ? 'EN' : 'RU', () => this.setLanguage(getLang() === 'ru' ? 'en' : 'ru'), { title: t('language') }),
    );
  }

  private setMode(simple: boolean) {
    this.simple = simple;
    localStorage.setItem('rps.mode', simple ? 'simple' : 'advanced');
    this.renderAll();
  }

  private setLanguage(l: 'ru' | 'en') {
    setLang(l);
    document.documentElement.lang = l;
    this.renderAll();
  }

  private setStatus(extra: string) {
    const d = this.doc;
    const parts: string[] = [];
    if (d) parts.push(`${d.fileName} — ${d.width}×${d.height} — ${d.compression.replace('_COMPRESSION', '')} — ${Math.round(this.view.zoom * 100)}%`);
    if (extra) parts.push(extra);
    this.status.replaceChildren(h('span', {}, parts.join('   ·   ')), h('span', { class: 'hint' }, d ? t('hintClick') : ''));
  }

  toast(msg: string, kind: 'info' | 'error' = 'info') {
    const el = h('div', { class: `toast ${kind}` }, msg);
    document.body.append(el);
    setTimeout(() => el.classList.add('hide'), kind === 'error' ? 6000 : 2500);
    setTimeout(() => el.remove(), kind === 'error' ? 6600 : 3100);
  }

  private modal(title: string, body: Node, buttons: { label: string; onclick: () => void; primary?: boolean }[] = []) {
    const close = () => back.remove();
    const back = h(
      'div',
      { class: 'modal-back', onclick: (e: Event) => e.target === back && close() },
      h(
        'div',
        { class: 'modal' },
        h('h2', {}, title),
        body,
        h(
          'div',
          { class: 'modal-buttons' },
          ...buttons.map((b) => h('button', { class: `btn ${b.primary ? 'primary' : ''}`, onclick: () => (close(), b.onclick()) }, b.label)),
          h('button', { class: 'btn', onclick: close }, t('close')),
        ),
      ),
    );
    document.body.append(back);
    return close;
  }

  // ---- left panel: passes and objects -----------------------------------

  private renderLeft() {
    const d = this.doc;
    if (!d) {
      this.leftPanel.replaceChildren();
      return;
    }
    const passes = h('div', { class: 'section adv' }, h('h3', {}, t('passes')));
    for (const role of ROLES) {
      const sel = h('select', {
        onchange: async (e: Event) => {
          const v = (e.target as HTMLSelectElement).value;
          if (v !== '\u0000' && !getLayer(d, v) && !(await this.loadExtra([v]))) return this.renderAll();
          d.roles[role] = v === '\u0000' ? null : v;
          this.uploadRole(role);
          this.invalidateMasks();
          this.renderAll();
        },
      });
      sel.append(h('option', { value: '\u0000' }, t('none')));
      for (const n of this.allLayerNames(d)) {
        sel.append(h('option', { value: n, selected: d.roles[role] === n }, layerLabel(n)));
      }
      passes.append(h('label', { class: 'row' }, h('span', {}, t(`role_${role}` as Key)), sel));
    }
    passes.append(this.btn(t('addPass'), () => this.addPassDialog(), { cls: 'wide' }));

    const objects = h('div', { class: 'section objects' }, h('h3', {}, t('objects')));
    const layer = this.activeLayer();
    const src = layer?.mask.source ?? this.defaultSource();
    if (src?.kind === 'crypto') {
      const c = cryptoById(d, src.layer);
      const search = h('input', {
        type: 'search',
        placeholder: t('search'),
        value: this.objectFilter,
        oninput: (e: Event) => {
          this.objectFilter = (e.target as HTMLInputElement).value;
          this.renderObjectList(list, c?.manifest ? [...c.manifest.keys()] : [], layer);
        },
      });
      const list = h('div', { class: 'list' });
      objects.append(h('div', { class: 'muted small' }, src.layer), search, list);
      this.renderObjectList(list, c?.manifest ? [...c.manifest.keys()] : [], layer);
    } else if (src?.kind === 'color') {
      objects.append(h('div', { class: 'muted small' }, `${t('idColor')}: ${layerLabel(src.layer)}`));
      for (const [i, col] of (layer?.mask.colors ?? []).entries()) {
        const hex = '#' + col.map((v) => Math.round(Math.min(1, Math.max(0, linToSrgb(v))) * 255).toString(16).padStart(2, '0')).join('');
        objects.append(
          h(
            'div',
            { class: 'item' },
            h('span', { class: 'swatch', style: `background:${hex}` }),
            h('span', {}, hex),
            h('button', {
              class: 'btn tiny',
              onclick: () => {
                layer!.mask.colors.splice(i, 1);
                this.changed(true);
              },
            }, '×'),
          ),
        );
      }
    }
    if (!d.crypto.length) objects.append(h('div', { class: 'warn small' }, t('noCrypto')));
    if (isLossy(d.compression)) objects.append(h('div', { class: 'warn small' }, t('warnLossy', { c: d.compression.replace('_COMPRESSION', '') })));
    this.leftPanel.replaceChildren(this.layersSection(), passes, objects);
  }

  private renderObjectList(list: HTMLElement, names: string[], layer: Layer | null) {
    const f = this.objectFilter.toLowerCase();
    const selected = new Set(layer?.mask.items ?? []);
    const pins = new Set(this.history.state.pins);
    const sorted = names.filter((n) => !f || n.toLowerCase().includes(f)).sort((a, b) => a.localeCompare(b));
    list.replaceChildren(
      ...sorted.slice(0, 2000).map((n) =>
        h(
          'div',
          {
            class: `item clickable ${selected.has(n) ? 'selected' : ''}`,
            title: n,
            'data-name': n,
            onclick: (e: MouseEvent) => this.pickItem(n, e.shiftKey ? 'add' : e.altKey ? 'remove' : 'toggle'),
            onmouseenter: () => this.setHover(n),
            onmouseleave: () => this.setHover(null),
          },
          h('span', { class: 'grow' }, n),
          h('button', {
            class: `pin-btn ${pins.has(n) ? 'on' : ''}`,
            title: pins.has(n) ? t('pinRemove') : t('pinAdd'),
            onclick: (e: MouseEvent) => {
              e.stopPropagation();
              this.togglePin(n);
            },
          }, '●'),
        ),
      ),
    );
    if (this.scrollToSelected) {
      this.scrollToSelected = false;
      requestAnimationFrame(() => list.querySelector('.item.selected')?.scrollIntoView({ block: 'nearest' }));
    }
  }

  // ---- right panel: layers and adjustments ------------------------------

  /** The list of edit layers; shown on the left, above the passes and objects. */
  private layersSection(): HTMLElement {
    const st = this.history.state;
    const layersSec = h('div', { class: 'section' }, h('div', { class: 'head' }, h('h3', {}, t('layers')), this.btn('+', () => this.addEmptyLayer(), { title: t('addLayer'), cls: 'tiny' })));
    // history: newest first, click a step to go back to it (or forward again)
    const steps = this.history.timeline();
    if (steps.length > 1) {
      layersSec.append(
        h('div', { class: 'subhead' }, t('history')),
        h('div', { class: 'steps' }, ...[...steps].reverse().map((x) =>
          h('button', {
            class: `step ${x.state}`,
            title: t('histGoTip'),
            onclick: () => {
              this.history.goTo(x.at);
              this.renderAll();
              this.needComposite = true;
            },
          }, x.label))),
      );
    }
    layersSec.append(h('div', { class: 'subhead' }, t('layers')));
    if (!st.layers.length) layersSec.append(h('div', { class: 'muted small' }, t('noLayers')));
    const list = h('div', { class: 'layers' });
    for (const l of [...st.layers].reverse()) {
      const row = h(
        'div',
        {
          class: `layer ${l.id === st.activeLayer ? 'active' : ''}`,
          onclick: () => {
            st.activeLayer = l.id;
            this.renderAll();
            this.needDraw = true;
          },
          ondblclick: () => this.renameLayer(l),
        },
        h('input', {
          type: 'checkbox',
          checked: l.visible,
          title: t('visible'),
          onclick: (e: Event) => e.stopPropagation(),
          onchange: (e: Event) => {
            l.visible = (e.target as HTMLInputElement).checked;
            this.changed(false);
          },
        }),
        h('span', { class: 'name' }, l.name),
      );
      list.append(row);
    }
    layersSec.append(list);
    const layer = this.activeLayer();
    if (layer) {
      layersSec.append(
        h(
          'div',
          { class: 'row buttons' },
          this.btn(t('rename'), () => this.renameLayer(layer), { cls: 'small' }),
          this.btn(t('duplicateLayer'), () => this.duplicateLayer(layer), { cls: 'small' }),
          this.btn(t('deleteLayer'), () => this.deleteLayer(layer), { cls: 'small' }),
          this.btn(t('resetAll'), () => {
            layer.adjust = { ...defaultAdjust(), physical: layer.adjust.physical };
            this.changed(true, `${layer.name}: ${t('resetAll')}`);
          }, { cls: 'small', title: t('resetTip') }),
        ),
      );
    }
    return layersSec;
  }

  private renderRight() {
    if (!this.doc) {
      this.rightPanel.replaceChildren();
      return;
    }
    const layer = this.activeLayer();
    const parts: Node[] = [];
    const tab: PanelTab = layer ? this.tab : 'picture';
    parts.push(
      h('div', { class: 'tabs' }, ...PANEL_TABS.map((v) =>
        h('button', {
          class: tab === v ? 'on' : '',
          disabled: !layer && v !== 'picture',
          title: t(`tabTip_${v}` as Key),
          onclick: () => {
            this.tab = v;
            localStorage.setItem('rps.tab', v);
            this.renderRight();
          },
        }, t(`tab_${v}` as Key)))),
    );
    if (tab === 'picture') parts.push(this.globalProps(), this.passProps());
    else parts.push(this.layerProps(layer!, tab));
    parts.push(h('div', { class: 'section tab-reset' }, this.btn(t('reset'), () => this.resetTab(tab, layer), { title: t(`resetTip_${tab}` as Key) })));
    const top = this.rightPanel.scrollTop;
    this.rightPanel.replaceChildren(...parts);
    this.rightPanel.scrollTop = top;
  }

  /** Brings the settings of one tab back to the original render; the other tabs keep theirs. */
  private resetTab(tab: PanelTab, layer: Layer | null) {
    const def = defaultAdjust();
    if (tab === 'picture') this.history.state.global = defaultGlobal();
    else if (!layer) return;
    else if (tab === 'material') layer.adjust.cover = null;
    else if (tab === 'light') Object.assign(layer.adjust, { reflections: def.reflections, passGain: {}, ao: def.ao });
    else {
      const { cover, reflections, passGain, ao } = layer.adjust;
      layer.adjust = { ...def, cover, reflections, passGain, ao };
    }
    this.changed(true);
  }

  /** Collapsible group; stays open or closed while the panel is redrawn. */
  private fold(key: string, title: string, ...items: (Node | string)[]) {
    return h('details', {
      class: 'fold',
      open: this.folds.has(key),
      ontoggle: (e: Event) => void ((e.target as HTMLDetailsElement).open ? this.folds.add(key) : this.folds.delete(key)),
    }, h('summary', {}, title), ...items);
  }

  private slider(label: string, value: number, min: number, max: number, step: number, def: number, set: (v: number) => void, cls = '') {
    const num = h('span', { class: 'num' }, String(value));
    const input = h('input', {
      type: 'range',
      min,
      max,
      step,
      value,
      oninput: (e: Event) => {
        const v = Number((e.target as HTMLInputElement).value);
        num.textContent = String(v);
        set(v);
        this.needComposite = true;
      },
      onchange: () => this.changed(false),
      ondblclick: () => {
        input.value = String(def);
        num.textContent = String(def);
        set(def);
        this.changed(false);
      },
    });
    return h('label', { class: `slider ${cls}` }, h('span', { class: 'lbl' }, label), input, num);
  }

  private check(label: string, value: boolean, set: (v: boolean) => void, opts: { disabled?: boolean; title?: string; cls?: string; rerender?: boolean } = {}) {
    return h(
      'label',
      { class: `check ${opts.cls ?? ''}`, title: opts.title },
      h('input', {
        type: 'checkbox',
        checked: value,
        disabled: opts.disabled,
        onchange: (e: Event) => {
          set((e.target as HTMLInputElement).checked);
          this.changed(opts.rerender ?? true);
        },
      }),
      h('span', {}, label),
    );
  }

  private layerProps(layer: Layer, tab: PanelTab) {
    const a = layer.adjust;
    const physicalOk = this.hasPhysical();
    const sec = h('div', { class: 'section' });
    if (tab === 'material') {
      sec.append(this.coverProps(layer), this.selectionProps(layer));
      return sec;
    }
    if (tab === 'light') {
      sec.append(...this.layerLight(layer));
      return sec;
    }

    // replace color: picker only (square, wheel, sliders)
    const replaceLabel = this.check(t('replaceColor'), a.replace, (v) => (a.replace = v), { rerender: false });
    const replaceBox = replaceLabel.querySelector('input')!;
    sec.append(
      h('div', { class: 'row' }, replaceLabel),
      createColorPicker({
        value: a.replaceColor,
        open: this.pickerOpen,
        tab: this.pickerTab,
        onInput: (hex) => {
          a.replaceColor = hex;
          a.replace = true;
          replaceBox.checked = true;
          this.needComposite = true;
        },
        onCommit: () => this.changed(false),
        onUi: (open, tab) => {
          this.pickerOpen = open;
          this.pickerTab = tab;
          localStorage.setItem('rps.picker', JSON.stringify({ open, tab }));
        },
        onCopy: (hex) => this.copyText(hex),
      }),
    );
    sec.append(this.slider(t('keepTexture'), a.keepTexture, 0, 100, 1, 70, (v) => (a.keepTexture = v)));

    // adjustments
    sec.append(
      this.check(t('physical'), a.physical && physicalOk, (v) => (a.physical = v), {
        disabled: !physicalOk,
        cls: 'adv',
        title: physicalOk ? '' : t('physicalHint'),
      }),
    );
    if (!physicalOk) sec.append(h('div', { class: 'muted small' }, t('physicalHint')));

    sec.append(this.slider(t('hue'), a.hue, -180, 180, 1, 0, (v) => (a.hue = v)));
    sec.append(this.slider(t('saturation'), a.saturation, -100, 100, 1, 0, (v) => (a.saturation = v)));
    sec.append(this.slider(t('lightness'), a.lightness, -100, 100, 1, 0, (v) => (a.lightness = v)));
    sec.append(this.slider(t('brightness'), a.brightness, -200, 200, 1, 0, (v) => (a.brightness = v), 'adv'));
    sec.append(this.slider(t('contrast'), a.contrast, -100, 100, 1, 0, (v) => (a.contrast = v), 'adv'));

    // colorize
    sec.append(this.check(t('colorize'), a.colorize, (v) => (a.colorize = v), { cls: 'adv' }));
    if (a.colorize) {
      sec.append(this.slider(t('hue'), a.colorizeHue, 0, 360, 1, 30, (v) => (a.colorizeHue = v), 'adv'));
      sec.append(this.slider(t('saturation'), a.colorizeSat, 0, 100, 1, 50, (v) => (a.colorizeSat = v), 'adv'));
    }

    sec.append(this.slider(t('opacity') + ', %', a.opacity, 0, 100, 1, 100, (v) => (a.opacity = v)));
    return sec;
  }

  private layerLight(layer: Layer): Node[] {
    const d = this.doc!;
    const a = layer.adjust;
    const sec = h('div', {});
    if (d.roles.reflect !== null && getLayer(d, d.roles.reflect)) {
      sec.append(this.slider(t('reflections') + ', %', a.reflections, 0, 300, 1, 100, (v) => (a.reflections = v)));
    }
    // render elements inside this layer only
    const lc = LAYER_COMPONENTS.filter((c) => componentLayer(d, c));
    if (lc.length || this.aoAvailable(d)) {
      a.passGain ??= {};
      for (const c of lc) sec.append(this.slider(t(`cmp_${c}` as Key) + ', %', a.passGain[c] ?? 100, 0, 300, 1, 100, (v) => (a.passGain[c] = v)));
      if (this.aoAvailable(d)) sec.append(this.slider(t('cmp_ao'), a.ao ?? 0, 0, 100, 1, 0, (v) => (a.ao = v)));
    }
    if (!sec.childElementCount) sec.append(h('div', { class: 'muted small' }, t('noComponents')));
    return [sec];
  }

  private selectionProps(layer: Layer) {
    const d = this.doc!;
    const m = layer.mask;
    const sec = h('div', {});
    // selection source
    const srcSel = h('select', {
      onchange: (e: Event) => {
        const v = (e.target as HTMLSelectElement).value;
        const [kind, name] = [v.slice(0, v.indexOf(':')), v.slice(v.indexOf(':') + 1)];
        m.source = { kind: kind as 'crypto' | 'color', layer: name };
        m.items = [];
        m.colors = [];
        this.changed(true);
      },
    });
    for (const c of d.crypto) srcSel.append(h('option', { value: `crypto:${c.name}`, selected: m.source?.kind === 'crypto' && m.source.layer === c.name }, `Cryptomatte: ${c.name}`));
    for (const role of ['mtlid', 'wire'] as Role[]) {
      const ln = d.roles[role];
      if (ln !== null && getLayer(d, ln)) {
        srcSel.append(h('option', { value: `color:${ln}`, selected: m.source?.kind === 'color' && m.source.layer === ln }, `${t('idColor')}: ${layerLabel(ln)}`));
      }
    }
    sec.append(h('label', { class: 'row' }, h('span', {}, t('selectBy')), srcSel));
    sec.append(
      h(
        'div',
        { class: 'row checks' },
        this.check(t('showMask'), this.showMask, (v) => {
          this.showMask = v;
          this.needDraw = true;
        }, { rerender: false }),
        this.check(t('invert'), m.invert, (v) => (m.invert = v), { cls: 'adv' }),
        this.btn(t('clearSelection'), () => {
          m.items = [];
          m.colors = [];
          this.changed(true);
        }, { cls: 'small' }),
      ),
    );
    sec.append(this.slider(t('feather'), m.feather, 0, 50, 1, 0, (v) => (m.feather = v), 'adv'));
    if (m.source?.kind === 'color') sec.append(this.slider(t('tolerance'), m.tolerance, 0.001, 0.2, 0.001, 0.02, (v) => (m.tolerance = v), 'adv'));

    return this.fold('selection', t('selection'), sec);
  }

  private globalProps() {
    const g = this.history.state.global;
    const d = this.doc!;
    const sec = h('div', { class: 'section' }, h('h3', {}, t('global')));
    sec.append(this.slider(t('exposure') + ', EV', g.exposure, -5, 5, 0.05, 0, (v) => ((g.exposure = v), (this.needDraw = true))));
    sec.append(this.slider(t('highlights'), g.highlights, 0, 100, 1, 0, (v) => ((g.highlights = v), (this.needDraw = true))));
    sec.append(this.slider(t('saturation'), g.saturation, -100, 100, 1, 0, (v) => ((g.saturation = v), (this.needDraw = true)), 'adv'));
    sec.append(this.slider(t('contrast'), g.contrast, -100, 100, 1, 0, (v) => ((g.contrast = v), (this.needDraw = true)), 'adv'));
    const viewSel = h('select', {
      onchange: async (e: Event) => {
        const v = (e.target as HTMLSelectElement).value;
        if (v.startsWith('pass:') && !getLayer(d, v.slice(5)) && !(await this.loadExtra([v.slice(5)]))) return this.renderRight();
        this.setView(v || null);
        this.renderRight();
      },
    });
    viewSel.append(h('option', { value: '' }, t('viewResult')));
    // where a denoised version of an element exists, list only that one
    const all = this.allLayerNames(d);
    const names = new Set(all.map((n) => n.toLowerCase()));
    for (const n of all) {
      if (names.has('denoised' + n.toLowerCase())) continue;
      viewSel.append(h('option', { value: `pass:${n}`, selected: this.viewKey === `pass:${n}` }, layerLabel(n)));
    }
    for (const c of d.crypto) viewSel.append(h('option', { value: `crypto:${c.name}`, selected: this.viewKey === `crypto:${c.name}` }, `${t('cryptoView')}: ${c.name}`));
    sec.append(h('label', { class: 'row adv' }, h('span', {}, t('view')), viewSel));
    return sec;
  }

  // ---- state helpers ------------------------------------------------------

  private activeLayer(): Layer | null {
    const st = this.history.state;
    return st.layers.find((l) => l.id === st.activeLayer) ?? null;
  }

  private defaultSource(): MaskSource | null {
    const d = this.doc;
    if (!d) return null;
    const mat = d.crypto.find((c) => /mat/i.test(c.name)) ?? d.crypto[0];
    if (mat) return { kind: 'crypto', layer: mat.name };
    for (const role of ['mtlid', 'wire'] as Role[]) {
      const ln = d.roles[role];
      if (ln !== null && getLayer(d, ln)) return { kind: 'color', layer: ln };
    }
    return null;
  }

  private hasPhysical(): boolean {
    const d = this.doc;
    return !!d && !!getLayer(d, d.roles.albedo) && !!getLayer(d, d.roles.lighting);
  }

  /** Call after any edit. Commits an undo step and schedules a backup. */
  private changed(rerender: boolean, label?: string) {
    this.history.commit(label ?? this.activeLayer()?.name ?? t('edit'));
    this.needComposite = true;
    if (rerender) this.renderAll();
    else this.renderToolbar();
    this.scheduleBackup();
  }

  private isDirty() {
    return !!this.doc && this.history.revision !== this.savedRevision && this.history.state.layers.length > 0;
  }

  private undo() {
    if (this.history.undo()) {
      this.needComposite = true;
      this.renderAll();
      this.scheduleBackup();
    }
  }

  private redo() {
    if (this.history.redo()) {
      this.needComposite = true;
      this.renderAll();
      this.scheduleBackup();
    }
  }

  private addEmptyLayer() {
    const st = this.history.state;
    const l = createLayer(`${t('newLayerName')} ${st.layers.length + 1}`, this.defaultSource());
    this.history.commit(t('histNewLayer'));
    st.layers.push(l);
    st.activeLayer = l.id;
    this.changed(true);
  }

  private renameLayer(l: Layer) {
    const name = prompt(t('rename'), l.name);
    if (name && name.trim()) {
      l.name = name.trim();
      this.changed(true);
    }
  }

  private duplicateLayer(l: Layer) {
    const st = this.history.state;
    const copy: Layer = { ...JSON.parse(JSON.stringify(l)), id: createLayer('', null).id, name: l.name + ' +' };
    st.layers.splice(st.layers.indexOf(l) + 1, 0, copy);
    st.activeLayer = copy.id;
    this.changed(true);
  }

  private deleteLayer(l: Layer) {
    const st = this.history.state;
    st.layers = st.layers.filter((x) => x.id !== l.id);
    st.activeLayer = st.layers.length ? st.layers[st.layers.length - 1].id : null;
    this.renderer.deleteTexture('mask:' + l.id);
    this.uploadedMasks.delete(l.id);
    this.changed(true);
  }

  /** Adds/removes/toggles a Cryptomatte name in the active layer (creates one if needed). */
  private pickItem(name: string, mode: 'add' | 'remove' | 'toggle' | 'new') {
    const st = this.history.state;
    let layer = this.activeLayer();
    const src = layer?.mask.source ?? this.defaultSource();
    if (mode === 'new' || !layer || layer.mask.source?.kind !== 'crypto') {
      if (mode === 'remove') return;
      const existing = st.layers.find((l) => l.mask.source?.kind === 'crypto' && l.mask.items.length === 1 && l.mask.items[0] === name);
      if (existing && mode === 'new') {
        st.activeLayer = existing.id;
        this.renderAll();
        this.needDraw = true;
        return;
      }
      if (mode === 'new' || !layer || layer.mask.source?.kind !== 'crypto') {
        layer = createLayer(name, src?.kind === 'crypto' ? src : this.defaultSource());
        st.layers.push(layer);
        st.activeLayer = layer.id;
      }
    }
    const items = layer.mask.items;
    const i = items.indexOf(name);
    if (mode === 'remove' || (mode === 'toggle' && i >= 0)) {
      if (i >= 0) items.splice(i, 1);
    } else if (i < 0) items.push(name);
    this.changed(true);
  }

  private pickColor(col: [number, number, number], src: MaskSource, mode: 'add' | 'remove' | 'new') {
    const st = this.history.state;
    let layer = this.activeLayer();
    const hex = '#' + col.map((v) => Math.round(Math.min(1, Math.max(0, linToSrgb(v))) * 255).toString(16).padStart(2, '0')).join('');
    if (mode === 'new' || !layer || layer.mask.source?.kind !== 'color') {
      if (mode === 'remove') return;
      layer = createLayer(`${t('idColor')} ${hex}`, src);
      st.layers.push(layer);
      st.activeLayer = layer.id;
    }
    const m = layer.mask;
    const near = (c: number[]) => Math.max(...c.map((v, k) => Math.abs(v - col[k]))) <= m.tolerance;
    if (mode === 'remove') m.colors = m.colors.filter((c) => !near(c));
    else if (!m.colors.some(near)) m.colors.push(col);
    this.changed(true);
  }

  // ---- GPU sync -----------------------------------------------------------

  private uploadRole(role: Role) {
    const d = this.doc;
    if (!d) return;
    if (role !== 'beauty' && role !== 'albedo' && role !== 'lighting' && role !== 'reflect') return;
    this.passVersion++;
    const pl = getLayer(d, d.roles[role]);
    if (pl) {
      const data = layerToRGBA16(pl, d.width * d.height);
      if (role === 'albedo') this.renderer.setPassSmoothed('albedo', data);
      else this.renderer.setPass(role, data);
      if (role === 'beauty') this.renderer.setPassSmoothed('beautySmooth', data, 2);
    } else {
      this.renderer.deleteTexture(role);
      if (role === 'beauty') this.renderer.deleteTexture('beautySmooth');
    }
    this.means.clear();
    this.needComposite = true;
  }

  private invalidateMasks() {
    this.masks?.clear();
    this.uploadedMasks.clear();
    this.means.clear();
    this.needComposite = true;
  }

  private composite() {
    this.needComposite = false;
    const d = this.doc;
    if (!d || !this.masks) return;
    const st = this.history.state;
    const physicalOk = this.hasPhysical();
    this.syncPassTextures();
    const uniforms: LayerUniforms[] = [];
    this.renderer.coverUse = new Set(st.layers.flatMap((l) => (l.adjust.cover ? ['tex:' + (l.adjust.cover.textureId || l.adjust.cover.color)] : [])));
    this.renderer.keepCovers(new Set(st.layers.filter((l) => l.adjust.cover).map((l) => l.id)));
    for (const l of st.layers) {
      const specKey = JSON.stringify(l.mask);
      if (this.uploadedMasks.get(l.id) !== specKey) {
        const mask = this.masks.get(l.mask);
        this.renderer.setMask('mask:' + l.id, mask);
        this.uploadedMasks.set(l.id, specKey);
      }
      if (!l.visible) continue;
      uniforms.push(this.layerUniforms(l, physicalOk));
    }
    this.renderer.runComposite(uniforms, physicalOk, !!getLayer(d, d.roles.reflect), this.passUniforms(st.global.passGain, st.global.ao));
    this.needDraw = true;
  }

  /** Keeps GPU copies of exactly the render elements that some layer or the whole picture needs. */
  private syncPassTextures() {
    const d = this.doc!;
    const st = this.history.state;
    const needC = new Set<Component>();
    let needAO = false;
    const scan = (gain: Record<string, number> | undefined, ao: number | undefined) => {
      for (const c of COMPONENTS) if ((gain?.[c] ?? 100) !== 100) needC.add(c);
      if ((ao ?? 0) > 0) needAO = true;
    };
    scan(st.global.passGain, st.global.ao);
    for (const l of st.layers) if (l.visible) scan(l.adjust.passGain, l.adjust.ao);
    for (const c of COMPONENTS) {
      const key = 'cmp:' + c;
      const name = needC.has(c) ? componentLayer(d, c) : null;
      if (name) {
        if (!this.renderer.hasTexture(key)) this.renderer.setPassSmoothed(key, layerToRGBA16(getLayer(d, name)!, d.width * d.height));
      } else this.renderer.deleteTexture(key);
    }
    const ao = aoLayer(d);
    if (ao) {
      if (!this.renderer.hasTexture('cmp:ao')) this.renderer.setPass('cmp:ao', layerToRGBA16(getLayer(d, ao)!, d.width * d.height));
    } else this.renderer.deleteTexture('cmp:ao');
    // no AO element in the render: dirt from the geometry, made once per picture
    if (needAO && !ao && !this.dirtReady) this.makeDirt();
  }

  /** Names of the geometry elements the geometric dirt needs; null when the render has none. */
  private dirtLayers(d: Doc): [string, string] | null {
    const names = this.allLayerNames(d);
    const p = names.find((n) => /worldpos/i.test(n));
    const n = names.find((x) => /normalsgeom/i.test(x));
    return p && n ? [p, n] : null;
  }

  private makeDirt() {
    const d = this.doc!;
    const names = this.dirtLayers(d);
    if (!names) return;
    const [pn, nn] = names;
    const pos = getLayer(d, pn);
    const nrm = getLayer(d, nn);
    if (!pos || !nrm) {
      if (!this.dirtAsked) {
        this.dirtAsked = true;
        void this.loadExtra([pn, nn]).then(() => (this.needComposite = true));
      }
      return;
    }
    const n = d.width * d.height;
    if (!this.sceneSize) this.sceneSize = this.measureScene(d, pos);
    // the radius follows the size of the room, so it means the same in a 1 m and in a 10 m scene
    this.renderer.computeDirt('dirt', layerToRGBA16(pos, n), layerToRGBA16(nrm, n), this.sceneSize * 0.07, Math.max(8, (48 * Math.max(d.width, d.height)) / 1000));
    this.dirtReady = true;
  }

  private passUniforms(gain: Record<string, number> | undefined, ao: number | undefined): PassUniforms {
    const keys: (string | null)[] = [];
    const gains: number[] = [];
    for (const c of COMPONENTS) {
      const key = 'cmp:' + c;
      const g = (gain?.[c] ?? 100) / 100 - 1;
      keys.push(this.renderer.hasTexture(key) ? key : null);
      gains.push(g);
    }
    const aoKey = this.renderer.hasTexture('cmp:ao') ? 'cmp:ao' : this.dirtReady && this.renderer.hasTexture('dirt') ? 'dirt' : null;
    return { keys, gains, aoKey, ao: (ao ?? 0) / 100 };
  }

  /** AO from the render, or the geometric dirt when the render has the position and normal elements. */
  private aoAvailable(d: Doc): boolean {
    return !!aoLayer(d) || !!this.dirtLayers(d);
  }

  private passProps() {
    const d = this.doc!;
    const g = this.history.state.global;
    g.passGain ??= {};
    const sec = h('div', { class: 'section' }, h('h3', {}, t('passStrength')));
    let any = false;
    for (const c of COMPONENTS) {
      if (!componentLayer(d, c)) continue;
      any = true;
      sec.append(this.slider(t(`cmp_${c}` as Key) + ', %', g.passGain[c] ?? 100, 0, 300, 1, 100, (v) => (g.passGain[c] = v)));
    }
    if (this.aoAvailable(d)) {
      any = true;
      sec.append(this.slider(t('cmp_ao'), g.ao ?? 0, 0, 100, 1, 0, (v) => (g.ao = v)));
    } else {
      sec.append(h('div', { class: 'muted small' }, t('noAO')));
    }
    if (!any) sec.append(h('div', { class: 'muted small' }, t('noComponents')));
    return sec;
  }

  /** Mean colour of the selected objects, sRGB 0..1. */
  private meanColor(l: Layer, physical: boolean): [number, number, number] {
    const key = JSON.stringify(l.mask) + physical;
    if (!this.means.has(key)) {
      const mean = maskedMean(this.doc!, physical ? this.doc!.roles.albedo : this.doc!.roles.beauty, this.masks!.get(l.mask));
      this.means.set(key, mean.map(linToSrgb) as [number, number, number]);
    }
    return this.means.get(key)!;
  }

  private layerUniforms(l: Layer, physicalOk: boolean): LayerUniforms {
    const a: Adjust = l.adjust;
    const physical = a.physical && physicalOk;
    let meanEnc: [number, number, number] = [0.5, 0.5, 0.5];
    const cover = this.coverUniforms(l);
    if (a.replace && cover && !a.cover!.textureId) meanEnc = hexToRgb255(a.cover!.color).map((v) => v / 255) as [number, number, number];
    else if (a.replace && cover) meanEnc = this.library.find((x) => x.id === a.cover!.textureId)?.mean ?? meanEnc;
    else if (a.replace) {
      meanEnc = this.meanColor(l, physical);
    }
    return {
      maskKey: 'mask:' + l.id,
      physical,
      hue: a.hue,
      saturation: a.saturation,
      lightness: a.lightness,
      brightness: a.brightness,
      contrast: a.contrast,
      colorize: a.colorize,
      colorizeHS: [a.colorizeHue / 360, a.colorizeSat / 100],
      replace: a.replace,
      replaceColor: hexToRgb(a.replaceColor),
      keep: a.keepTexture / 100,
      reflections: a.reflections / 100,
      opacity: a.opacity / 100,
      meanEnc,
      passes: this.passUniforms(a.passGain, a.ao),
      cover,
      maskVersion: JSON.stringify(l.mask),
      srcVersion: String(this.passVersion),
    };
  }

  // ---- new covering (floor, walls, fronts) ---------------------------------

  private async reloadLibrary() {
    try {
      this.library = await libAll();
      this.library.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    } catch {
      this.library = [];
    }
    if (this.doc) this.renderRight();
    this.needComposite = true;
  }

  private positionLayer(d: Doc): string | undefined {
    return this.allLayerNames(d).find((n) => /worldpos/i.test(n));
  }

  /** Everything the GPU needs to lay the covering, or null while something is loading or impossible. */
  private coverUniforms(l: Layer): CoverUniforms | null {
    const c = l.adjust.cover;
    const d = this.doc!;
    if (!c || !this.hasPhysical()) return null;
    const mask = this.masks!.get(l.mask);
    if (!mask) return null;

    const posName = this.positionLayer(d);
    if (!posName) return null;
    const pos = getLayer(d, posName);
    if (!pos) {
      if (!this.positionAsked) {
        this.positionAsked = true;
        void this.loadExtra([posName]).then(() => (this.needComposite = true));
      }
      return null;
    }
    const key = JSON.stringify(l.mask);
    if (!this.surfaces.has(key)) {
      const g = fitSurface(mask, d.width, (i) => sampleLayer(pos, i, 0, 0));
      this.surfaces.set(key, g);
      if (!g) this.toast(t('coverNoPlane'), 'error');
      else if (g.curved > 0.12 || g.planes[0].rms > Math.max(...g.planes[0].size) * 0.004) this.toast(t('coverCurved'));
    }
    const g = this.surfaces.get(key);
    if (!g) return null;

    const tex = this.library.find((x) => x.id === c.textureId);
    const texKey = 'tex:' + (c.textureId || c.color);
    if (!c.textureId && !this.renderer.hasImage(texKey)) this.renderer.setSolid(texKey, hexToRgb255(c.color));
    if (!this.renderer.hasImage(texKey)) {
      if (tex && !this.loadingImages.has(texKey)) {
        this.loadingImages.add(texKey);
        void createImageBitmap(tex.blob, { colorSpaceConversion: 'none' })
          .then((bmp) => {
            this.renderer.setImage(texKey, bmp);
            bmp.close();
          })
          .catch(() => this.toast(t('coverBadFile', { n: tex.name }), 'error'))
          .finally(() => {
            this.loadingImages.delete(texKey);
            this.needComposite = true;
          });
      }
      return null;
    }
    if (!this.sceneSize) this.sceneSize = this.measureScene(d, pos);
    const mm = this.unitMm(c);
    const tile = c.layout === 'tile';
    // a tile shows the picture the way it is, turned only when their proportions differ
    const grainX = tile ? c.texW > c.texH === c.length > c.width || c.texW === c.texH || c.length === c.width : c.texW > c.texH;
    return {
      texKey,
      faces: g.planes.map((p) => ({
        h: p.h.map((v, i) => (i < 6 ? v * mm : v)),
        center: [p.cx, p.cy] as [number, number],
        edges: p.edges.map((e) => [e.a, e.b, e.c * mm] as [number, number, number]),
      })),
      index: g.index,
      layout: ['sheet', 'plank', 'herringbone', 'chevron', 'tile'].indexOf(c.layout),
      board: tile ? [Math.max(c.length, 10), Math.max(c.width, 10)] : [Math.max(c.length, c.width, 10), Math.max(Math.min(c.length, c.width), 10)],
      texMM: grainX ? [c.texW, c.texH] : [c.texH, c.texW],
      grainX,
      // the zigzag of a herringbone runs along the room at 0 degrees
      angle: ((c.angle + (c.layout === 'herringbone' ? 45 : 0)) * Math.PI) / 180,
      offset: [c.offX, c.offY],
      shift: c.shift,
      gap: c.gap,
      // a coloured joint is mixed in later, over the untouched covering
      gapDark: c.gapColor ? 0 : c.gapDark / 100,
      gapColor: c.gapColor ? (hexToRgb255(c.gapColor).map((v) => v / 255) as [number, number, number]) : null,
      variation: c.variation / 100,
      clean: c.clean / 100,
    };
  }

  /** Scene units to mm: rooms are metres across, so the extent of the scene tells the units. */
  private unitMm(c: Cover): number {
    return c.unit || (this.sceneSize > 1000 ? 1 : this.sceneSize > 25 ? 10 : 1000);
  }

  private measureScene(d: Doc, pos: NonNullable<ReturnType<typeof getLayer>>): number {
    const axes: number[][] = [[], [], []];
    const n = d.width * d.height;
    for (let i = 0; i < n; i += Math.max(1, Math.floor(n / 5000))) {
      const p = sampleLayer(pos, i, 0, 0);
      // the sky has no position
      if (p.every(Number.isFinite) && p.some((v) => v !== 0)) p.forEach((v, k) => axes[k].push(v));
    }
    const sizes = axes.map((a) => {
      a.sort((x, y) => x - y);
      return a.length ? a[Math.floor((a.length - 1) * 0.95)] - a[Math.floor((a.length - 1) * 0.05)] : 0;
    });
    return Math.max(...sizes) || 1;
  }

  private setCover(layer: Layer, tex: LibTexture | null) {
    const a = layer.adjust;
    if (!tex) a.cover = null;
    else {
      a.cover = { ...defaultCover(), ...a.cover, textureId: tex.id, textureName: tex.name, texW: tex.mmW, texH: tex.mmH };
      a.replace = false;
    }
    this.changed(true, `${layer.name}: ${tex ? tex.name : t('coverNone')}`);
  }

  /** A covering without a picture: starts from the object's own colour. */
  private setPlainCover(layer: Layer, color?: string): Cover {
    const a = layer.adjust;
    color ??= rgbToHex(...(this.meanColor(layer, true).map((v) => v * 255) as [number, number, number]));
    a.cover = { ...defaultCover(), ...a.cover, textureId: '', textureName: '', color };
    a.replace = false;
    return a.cover;
  }

  private setLayout(layer: Layer, v: CoverLayout) {
    const c = layer.adjust.cover ?? this.setPlainCover(layer);
    const was = c.layout;
    c.layout = v;
    const zig = (x: string) => x === 'herringbone' || x === 'chevron';
    if (zig(v) && !zig(was) && c.length > 900) [c.length, c.width] = [600, 120];
    if (v === 'plank' && zig(was) && c.length === 600) [c.length, c.width] = [1285, 192];
    if (v === 'tile' && was !== 'tile') Object.assign(c, { length: 600, width: 600, gap: 2, variation: 0, angle: 0 });
    if (was === 'tile' && v !== 'tile' && v !== 'sheet') {
      [c.length, c.width] = zig(v) ? [600, 120] : [1285, 192];
      Object.assign(c, { gap: 1.5, variation: 25 });
    }
    this.changed(true, `${layer.name}: ${t(`ly_${v}` as Key)}`);
  }

  private async addTextures(layer: Layer) {
    const files = await pickFiles('image/*');
    let last: LibTexture | null = null;
    for (const [i, f] of files.entries()) {
      if (files.length > 3) this.showProgress(f.name, i / files.length);
      try {
        const tex = await makeTexture(f, f.name);
        if (!this.library.some((x) => x.id === tex.id)) await libPut(tex);
        last = tex;
      } catch {
        this.toast(t('coverBadFile', { n: f.name }), 'error');
      }
    }
    this.overlay.hidden = !!this.doc;
    await this.reloadLibrary();
    if (last && files.length === 1) this.setCover(layer, this.library.find((x) => x.id === last!.id) ?? last);
  }

  private coverProps(layer: Layer): HTMLElement {
    const d = this.doc!;
    const box = h('div', { class: 'cover' });
    if (!this.hasPhysical() || !this.positionLayer(d)) {
      box.append(h('div', { class: 'muted small' }, t(this.hasPhysical() ? 'coverNeedPos' : 'coverNeedLight')));
      return box;
    }
    const c = layer.adjust.cover;
    box.append(
      h('div', { class: 'subhead' }, t('layout')),
      h('div', { class: 'layouts' }, ...(['sheet', 'plank', 'herringbone', 'chevron', 'tile'] as CoverLayout[]).map((v) => {
        const b = h('button', { class: `layout ${c?.layout === v ? 'on' : ''}`, title: t(`ly_${v}` as Key), onclick: () => this.setLayout(layer, v) });
        b.innerHTML = LAYOUT_ICONS[v];
        b.append(h('span', {}, t(`lyb_${v}` as Key)));
        return b;
      })),
      h('div', { class: 'subhead' }, t('coverTexture')),
    );
    const tiles = h('div', { class: 'tiles' });
    tiles.append(h('button', { class: `tile none ${c ? '' : 'on'}`, onclick: () => this.setCover(layer, null) }, t('coverNone')));
    const plain = c && !c.textureId;
    const colorInput = h('input', {
      type: 'color',
      value: plain ? c.color : '#b8b0a6',
      oninput: (e: Event) => {
        this.setPlainCover(layer, (e.target as HTMLInputElement).value);
        this.needComposite = true;
      },
      onchange: () => this.changed(true),
    });
    tiles.append(h('label', { class: `tile plain ${plain ? 'on' : ''}`, title: t('coverPlainTip'), style: plain ? `background:${c.color}` : '' }, h('span', {}, t('coverPlain')), colorInput));
    for (const x of this.library) {
      tiles.append(
        h('button', {
          class: `tile ${c?.textureId === x.id ? 'on' : ''}`,
          title: `${x.name}\n${x.width}×${x.height} px, ${t('coverDeleteHint')}`,
          style: `background-image:url(${x.thumb})`,
          onclick: () => this.setCover(layer, x),
          oncontextmenu: async (e: Event) => {
            e.preventDefault();
            if (!confirm(t('coverDelete', { n: x.name }))) return;
            await libDelete(x.id);
            await this.reloadLibrary();
          },
        }),
      );
    }
    tiles.append(h('button', { class: 'tile none', title: t('coverAdd'), onclick: () => void this.addTextures(layer) }, '+'));
    box.append(tiles);
    if (!c && !this.library.length) box.append(h('div', { class: 'muted small' }, t('coverHint')));
    if (!c) return box;
    if (c.textureId && !this.library.some((x) => x.id === c.textureId)) box.append(h('div', { class: 'muted small' }, t('coverMissing', { n: c.textureName })));

    const select = (label: string, opts: [string, string][], value: string, set: (v: string) => void, cls = '') =>
      h('label', { class: `row ${cls}` }, h('span', {}, label), h('select', { onchange: (e: Event) => { set((e.target as HTMLSelectElement).value); this.changed(true); } },
        ...opts.map(([v, n]) => h('option', { value: v, selected: v === value }, n))));
    const pair = (label: string, a: number, b: number, set: (a: number, b: number) => void, cls = '') => {
      const mk = (v: number) => h('input', { type: 'number', min: 10, max: 20000, value: v, onchange: () => {
        const [x, y] = [Number(i1.value), Number(i2.value)];
        if (x >= 10 && y >= 10) set(x, y);
        // redrawing the panel now would take the focus away from the field the user is moving to
        this.changed(false);
      } });
      const i1 = mk(a);
      const i2 = mk(b);
      return h('div', { class: `row pair ${cls}` }, h('span', {}, label), i1, '×', i2);
    };

    if (c.layout !== 'sheet') {
      const tile = c.layout === 'tile';
      const presets: [number, number][] = tile
        ? [[600, 600], [600, 1200], [1200, 600], [300, 600], [200, 200]]
        : c.layout === 'plank' ? [[1285, 192], [1380, 193], [2200, 200]] : [[600, 120], [450, 90], [700, 140]];
      box.append(
        h('div', { class: 'subhead' }, t('grpSize')),
        pair(t(tile ? 'tileSize' : 'boardSize'), c.length, c.width, (a, b) => { [c.length, c.width] = tile ? [a, b] : [Math.max(a, b), Math.min(a, b)]; }),
        h('div', { class: 'row buttons chips' }, ...presets.map(([a, b]) =>
          this.btn(`${a}×${b}`, () => { [c.length, c.width] = [a, b]; this.changed(true); }, { cls: 'small', active: c.length === a && c.width === b }))),
        h('div', { class: 'subhead' }, t('grpJoint')),
        this.slider(t('coverGap'), c.gap, 0, 10, 0.5, 1.5, (v) => (c.gap = v)),
        this.groutRow(c),
        c.gapColor ? '' : this.slider(t('coverGapDark'), c.gapDark, 0, 100, 1, 60, (v) => (c.gapDark = v)),
      );
      if (c.layout === 'plank') {
        box.append(select(t('rowShift'), [['-1', t('shiftRandom')], ['0.5', '1/2'], [String(1 / 3), '1/3'], ['0', t('shiftNone')]], String(c.shift), (v) => (c.shift = Number(v))));
      }
    }
    box.append(
      h('div', { class: 'subhead' }, t('grpPlace')),
      h('div', { class: 'row buttons angles' }, h('span', {}, t('coverAngle')), ...[0, 45, 90, 135].map((v) => this.btn(String(v), () => { c.angle = v; this.changed(true); }, { cls: 'small', active: c.angle === v }))),
      this.slider(t('coverOffX'), c.offX, -1500, 1500, 5, 0, (v) => (c.offX = v)),
      this.slider(t('coverOffY'), c.offY, -1500, 1500, 5, 0, (v) => (c.offY = v)),
      this.fold('coverMore', t('grpMore'),
        this.slider(t('coverAngleFine'), c.angle, 0, 180, 1, 0, (v) => (c.angle = v)),
        c.layout !== 'sheet' ? this.slider(t('coverVar'), c.variation, 0, 100, 1, 25, (v) => (c.variation = v)) : '',
        this.slider(t('coverClean'), c.clean, 0, 100, 1, 60, (v) => (c.clean = v)),
        c.textureId ? pair(t('coverTexSize'), c.texW, c.texH, (a, b) => {
          [c.texW, c.texH] = [a, b];
          const x = this.library.find((q) => q.id === c.textureId);
          if (x) {
            [x.mmW, x.mmH] = [a, b];
            void libPut(x);
          }
        }) : '',
        select(t('coverUnit'), [['0', t('unitAuto')], ['1', 'mm'], ['10', 'cm'], ['1000', 'm']], String(c.unit), (v) => (c.unit = Number(v)), 'adv'),
      ),
    );
    return box;
  }

  /** Joint colour: a darker shade of the covering, common grouts or any colour. */
  private groutRow(c: Cover): HTMLElement {
    const set = (v: string) => {
      c.gapColor = v;
      this.changed(true);
    };
    const own = c.gapColor && !GROUTS.includes(c.gapColor);
    return h('div', { class: 'row grouts' }, h('span', {}, t('gapColor')),
      this.btn(t('gapAuto'), () => set(''), { cls: 'small', active: !c.gapColor, title: t('gapAutoTip') }),
      ...GROUTS.map((v) => h('button', { class: `grout ${c.gapColor === v ? 'on' : ''}`, title: v, style: `background:${v}`, onclick: () => set(v) })),
      h('label', { class: `grout own ${own ? 'on' : ''}`, title: t('gapOwn'), style: own ? `background:${c.gapColor}` : '' },
        own ? '' : '+',
        h('input', {
          type: 'color',
          value: c.gapColor || '#8c8880',
          oninput: (e: Event) => {
            c.gapColor = (e.target as HTMLInputElement).value;
            this.needComposite = true;
          },
          onchange: () => this.changed(true),
        })),
    );
  }

  private displayOptions(): DisplayOptions {
    const g = this.history.state.global;
    const layer = this.activeLayer();
    return {
      zoom: this.view.zoom,
      panX: this.view.panX,
      panY: this.view.panY,
      split: this.split === null ? null : this.split * this.canvas.width,
      showMaskKey: this.showMask && layer ? 'mask:' + layer.id : null,
      hoverKey: this.hoverName ? 'hover' : null,
      selKey: this.showOutline && !this.viewKey && layer?.mask.source ? 'mask:' + layer.id : null,
      exposure: g.exposure,
      highlights: g.highlights / 100,
      saturation: g.saturation / 100,
      contrast: g.contrast / 100,
      viewKey: this.viewKey,
      rawDisplay: !!this.viewKey && (this.viewKey.startsWith('crypto:') || /id|wire|normal|uvw|position|zdepth/i.test(this.viewKey)),
    };
  }

  private draw() {
    this.needDraw = false;
    if (!this.doc) return;
    this.renderer.draw(this.displayOptions());
    this.renderPins();
  }

  private setView(key: string | null) {
    const d = this.doc!;
    if (key && !this.renderer.hasTexture(key)) {
      if (key.startsWith('pass:')) {
        const pl = getLayer(d, key.slice(5));
        if (pl) this.renderer.setPass(key, layerToRGBA16(pl, d.width * d.height));
      } else if (key.startsWith('crypto:')) {
        const c = cryptoById(d, key.slice(7));
        if (c) this.renderer.setDisplayTexture(key, cryptoPreview(c, d.width * d.height));
      }
    }
    // keep at most a few view textures in GPU memory
    for (const k of ['pass:', 'crypto:']) void k;
    if (this.viewKey && this.viewKey !== key) this.renderer.deleteTexture(this.viewKey);
    this.viewKey = key;
    this.needDraw = true;
  }

  // ---- viewport -----------------------------------------------------------

  private resizeCanvas() {
    const r = this.viewport.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(r.width * dpr));
    const hh = Math.max(1, Math.round(r.height * dpr));
    if (this.canvas.width !== w || this.canvas.height !== hh) {
      const first = this.canvas.width <= 300;
      if (!first) {
        // keep the image centred when a panel is shown or hidden
        this.view.panX += (w - this.canvas.width) / 2;
        this.view.panY += (hh - this.canvas.height) / 2;
      }
      this.canvas.width = w;
      this.canvas.height = hh;
      if (first) this.fit();
      this.needDraw = true;
    }
  }

  fit() {
    const d = this.doc;
    if (!d) return;
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    const z = Math.min(cw / d.width, ch / d.height) * 0.96;
    this.view = { zoom: z, panX: (cw - d.width * z) / 2, panY: (ch - d.height * z) / 2 };
    this.needDraw = true;
    this.setStatus('');
  }

  private zoomAt(factor: number, cx: number, cy: number) {
    const z = Math.min(32, Math.max(0.02, this.view.zoom * factor));
    const k = z / this.view.zoom;
    this.view.panX = cx - (cx - this.view.panX) * k;
    this.view.panY = cy - (cy - this.view.panY) * k;
    this.view.zoom = z;
    this.needDraw = true;
    this.setStatus('');
  }

  private toImage(e: MouseEvent): [number, number] | null {
    const d = this.doc;
    if (!d) return null;
    const r = this.canvas.getBoundingClientRect();
    const dpr = this.canvas.width / r.width;
    const x = Math.floor(((e.clientX - r.left) * dpr - this.view.panX) / this.view.zoom);
    const y = Math.floor(((e.clientY - r.top) * dpr - this.view.panY) / this.view.zoom);
    if (x < 0 || y < 0 || x >= d.width || y >= d.height) return null;
    return [x, y];
  }

  private bindViewport() {
    const c = this.canvas;
    let drag: { x: number; y: number; px: number; py: number; mode: 'pan' | 'split' } | null = null;
    let moved = false;
    c.addEventListener('contextmenu', (e) => e.preventDefault());
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = c.getBoundingClientRect();
      const dpr = c.width / r.width;
      this.zoomAt(Math.pow(1.0015, -e.deltaY), (e.clientX - r.left) * dpr, (e.clientY - r.top) * dpr);
    }, { passive: false });
    c.addEventListener('pointerdown', (e) => {
      if (!this.doc) return;
      const r = c.getBoundingClientRect();
      const dpr = c.width / r.width;
      const sx = (e.clientX - r.left) * dpr;
      moved = false;
      if (this.split !== null && e.button === 0 && Math.abs(sx - this.split * c.width) < 8 * dpr) {
        drag = { x: e.clientX, y: e.clientY, px: 0, py: 0, mode: 'split' };
      } else if (e.button === 1 || e.button === 2 || (e.button === 0 && this.spaceDown)) {
        drag = { x: e.clientX, y: e.clientY, px: this.view.panX, py: this.view.panY, mode: 'pan' };
      } else {
        return;
      }
      c.setPointerCapture(e.pointerId);
    });
    c.addEventListener('pointermove', (e) => {
      if (drag) {
        const r = c.getBoundingClientRect();
        const dpr = c.width / r.width;
        if (Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) > 3) moved = true;
        if (drag.mode === 'pan') {
          this.view.panX = drag.px + (e.clientX - drag.x) * dpr;
          this.view.panY = drag.py + (e.clientY - drag.y) * dpr;
        } else {
          this.split = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
        }
        this.needDraw = true;
        return;
      }
      this.hover(e);
    });
    c.addEventListener('pointerleave', (e) => {
      if (drag) return;
      this.setHover(null);
      this.showTip(e, null);
    });
    c.addEventListener('pointerup', (e) => {
      const wasDrag = drag;
      drag = null;
      if (wasDrag) {
        if (wasDrag.mode === 'pan' && !moved && e.button === 2) void 0;
        return;
      }
      if (e.button === 0) this.click(e);
    });
  }

  private spaceDown = false;

  private hover(e: MouseEvent) {
    const d = this.doc;
    const p = this.toImage(e);
    if (!d || !p) {
      this.setStatus('');
      this.setHover(null);
      this.showTip(e, null);
      return;
    }
    const [x, y] = p;
    const src = this.activeLayer()?.mask.source ?? this.defaultSource();
    let info = `${x}, ${y}`;
    if (src?.kind === 'crypto') {
      const c = cryptoById(d, src.layer);
      const name = c ? cryptoNameAt(c, x, y, d.width) : null;
      if (name) info += `  ·  ${name}`;
      this.setHover(name);
      this.showTip(e, name);
    } else if (src?.kind === 'color') {
      const col = sampleLayer(getLayer(d, src.layer), x, y, d.width);
      info += `  ·  ${col.map((v) => v.toFixed(3)).join(' ')}`;
    }
    this.setStatus(info);
  }

  private click(e: MouseEvent) {
    const d = this.doc;
    const p = this.toImage(e);
    if (!d || !p) return;
    const [x, y] = p;
    const active = this.activeLayer();
    const mode = e.ctrlKey || e.metaKey ? 'toggle' : e.shiftKey ? 'add' : e.altKey ? 'remove' : 'new';
    const src = (mode !== 'new' ? active?.mask.source : null) ?? active?.mask.source ?? this.defaultSource();
    if (!src) return;
    if (src.kind === 'crypto') {
      const c = cryptoById(d, src.layer);
      const name = c ? cryptoNameAt(c, x, y, d.width) : null;
      if (name) {
        this.scrollToSelected = true;
        this.pickItem(name, mode);
      }
    } else {
      const col = sampleLayer(getLayer(d, src.layer), x, y, d.width);
      this.pickColor(col, src, mode === 'toggle' ? 'add' : mode);
    }
  }

  // ---- hover highlight, markers, refresh ------------------------------

  private cryptoSource() {
    const src = this.activeLayer()?.mask.source ?? this.defaultSource();
    return src?.kind === 'crypto' && this.doc ? cryptoById(this.doc, src.layer) ?? null : null;
  }

  /** Highlights an object on the render (from the canvas, the list or a marker). */
  private setHover(name: string | null) {
    if (name === this.hoverName) return;
    this.hoverName = name;
    const d = this.doc;
    const src = this.activeLayer()?.mask.source ?? this.defaultSource();
    if (name && d && this.masks && src?.kind === 'crypto') {
      const spec = { source: src, items: [name], colors: [], tolerance: 0, feather: 0, invert: false };
      this.renderer.setMask('hover', this.masks.get(spec));
    } else {
      this.renderer.deleteTexture('hover');
    }
    for (const el of this.leftPanel.querySelectorAll('.item.hovered')) el.classList.remove('hovered');
    if (name) this.leftPanel.querySelector(`.item[data-name="${CSS.escape(name)}"]`)?.classList.add('hovered');
    this.needDraw = true;
  }

  private layerOf(name: string): Layer | undefined {
    return this.history.state.layers.find((l) => l.mask.source?.kind === 'crypto' && l.mask.items.includes(name));
  }

  private showTip(e: MouseEvent, name: string | null) {
    const tip = this.hoverTip;
    if (!name) {
      tip.hidden = true;
      return;
    }
    const r = this.viewport.getBoundingClientRect();
    const layer = this.layerOf(name);
    const pinned = this.history.state.pins.includes(name);
    tip.replaceChildren(
      h('span', {}, name),
      layer && layer.name !== name ? h('span', { class: 'sub' }, layer.name) : '',
      h('span', { class: 'sub' }, pinned ? '' : t('pinHint')),
    );
    tip.hidden = false;
    const x = e.clientX - r.left + 14;
    const y = e.clientY - r.top + 16;
    tip.style.left = `${Math.min(x, r.width - tip.offsetWidth - 6)}px`;
    tip.style.top = `${Math.min(y, r.height - tip.offsetHeight - 6)}px`;
  }

  /** Looks for a newer build of the program; quiet on start, with messages when asked. */
  private async checkUpdate(verbose: boolean) {
    if (!desktop) return;
    const r = await desktop.checkUpdate();
    if (r.current) this.buildSha = r.current.slice(0, 7);
    if (r.ok && r.newer && r.asset) {
      this.update = { latest: r.latest!, name: r.asset.name, url: r.asset.url, size: r.asset.size };
      if (!verbose) this.toast(t('updateFound'));
    } else {
      this.update = null;
      if (verbose) this.toast(r.ok ? t('updateNone') : r.reason === 'dev' ? t('updateDev') : t('updateNoAccess'), r.ok ? 'info' : 'error');
    }
    this.renderToolbar();
  }

  private async updateClick() {
    if (!desktop) return;
    const u = this.update;
    if (!u) return void (await this.checkUpdate(true));
    if (!confirm(t('updateConfirm', { v: u.latest }))) return;
    this.backupNow();
    desktop.onUpdateProgress((f) => this.showProgress(`${t('updateDownloading')} ${formatSize(u.size)}`, f));
    this.showProgress(`${t('updateDownloading')} ${formatSize(u.size)}`, 0);
    try {
      await desktop.installUpdate(u.url, u.name);
    } catch (err) {
      this.overlay.hidden = !!this.doc;
      if (!this.doc) this.renderAll();
      this.toast(`${t('updateFailed')}: ${(err as Error).message}`, 'error');
    }
  }

  /** Loaded layers plus those that can still be loaded from the file. */
  private allLayerNames(d: Doc): string[] {
    return [...d.layers.map((l) => l.name), ...(d.unloaded ?? [])].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
  }

  /** Reads more layers from the open file (those skipped at opening). Returns false on failure. */
  private async loadExtra(names: string[]): Promise<boolean> {
    const d = this.doc;
    const src = d?.source;
    const want = names.filter((n) => d?.unloaded?.includes(n));
    if (!d || !want.length) return !!d && names.every((n) => !!getLayer(d, n));
    if (!src || (!src.file && !(src.path && desktop))) return false;
    const label = `${t('loading')} ${want.map(layerLabel).join(', ')}`;
    this.showProgress(label, 0);
    try {
      const buffer = src.path && desktop ? await desktop.readFile(src.path) : undefined;
      const img = await decodeInWorker(src.file ?? new File([], d.fileName), buffer, (f) => this.showProgress(label, f), { only: want });
      const sub = buildDoc(img, d.fileName, d.fileSize);
      for (const l of sub.layers) if (!getLayer(d, l.name)) d.layers.push(l);
      d.layers.sort((a, b) => (a.name === '' ? -1 : b.name === '' ? 1 : a.name.localeCompare(b.name)));
      d.unloaded = d.unloaded!.filter((n) => !want.includes(n));
      return want.every((n) => !!getLayer(d, n));
    } catch (err) {
      this.toast(`${t('errGeneric')}: ${(err as Error).message}`, 'error');
      return false;
    } finally {
      this.overlay.hidden = !!this.doc;
    }
  }

  private copyText(text: string) {
    const done = () => this.toast(t('cpCopied', { c: text }));
    const fallback = () => {
      const ta = h('textarea', { style: 'position:fixed;left:-999px' });
      ta.value = text;
      document.body.append(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      done();
    };
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, fallback);
    else fallback();
  }

  private togglePin(name: string) {
    const pins = this.history.state.pins;
    const i = pins.indexOf(name);
    if (i >= 0) pins.splice(i, 1);
    else pins.push(name);
    if (!this.showPins) this.togglePins();
    this.history.commit();
    this.renderToolbar();
    this.renderLeft();
    this.needDraw = true;
    this.scheduleBackup();
  }

  private toggleOutline() {
    this.showOutline = !this.showOutline;
    localStorage.setItem('rps.outline', this.showOutline ? 'on' : 'off');
    this.renderToolbar();
    this.needDraw = true;
  }

  private togglePins() {
    this.showPins = !this.showPins;
    localStorage.setItem('rps.pins', this.showPins ? 'on' : 'off');
    this.renderToolbar();
    this.needDraw = true;
  }

  private toggleList() {
    this.listCollapsed = !this.listCollapsed;
    localStorage.setItem('rps.list', this.listCollapsed ? 'off' : 'on');
    this.leftPanel.classList.toggle('collapsed', this.listCollapsed);
    this.renderToolbar();
  }

  private pinEls = new Map<string, HTMLElement>();
  private pinSig = '';

  /** Places the marker buttons over the render; called after every draw. Elements are reused, only moved. */
  private renderPins() {
    const d = this.doc;
    const c = this.cryptoSource();
    const pins = this.history.state.pins;
    if (!d || !c || !this.showPins || !pins.length || this.viewKey) {
      if (this.pinLayer.childElementCount) this.pinLayer.replaceChildren();
      this.pinEls.clear();
      this.pinSig = '';
      return;
    }
    const active = this.activeLayer();
    const info = pins.map((name) => {
      const layer = this.layerOf(name);
      return { name, layer, label: layer?.name ?? name, color: layer?.adjust.replace ? layer.adjust.replaceColor : '', on: !!layer && active?.id === layer.id };
    });
    const sig = JSON.stringify(info.map((i) => [i.name, i.label, i.color, i.on]));
    if (sig !== this.pinSig) {
      this.pinSig = sig;
      this.pinEls.clear();
      for (const i of info) {
        if (!this.anchors.has(i.name)) this.anchors.set(i.name, objectAnchor(c, i.name, d.width, d.height));
        if (!this.anchors.get(i.name)) continue;
        const name = i.name;
        this.pinEls.set(
          name,
          h('button', {
            class: `pin ${i.on ? 'active' : ''}`,
            title: name,
            onclick: (e: MouseEvent) => {
              this.scrollToSelected = true;
              this.pickItem(name, e.ctrlKey || e.metaKey || e.shiftKey ? 'toggle' : e.altKey ? 'remove' : 'new');
            },
            onmouseenter: () => this.setHover(name),
            onmouseleave: () => this.setHover(null),
            oncontextmenu: (e: MouseEvent) => {
              e.preventDefault();
              this.togglePin(name);
            },
          },
          h('span', { class: 'dot', style: i.color ? `background:${i.color}` : '' }),
          h('span', { class: 'txt' }, i.label)),
        );
      }
      this.pinLayer.replaceChildren(...this.pinEls.values());
    }
    const dpr = this.canvas.width / (this.canvas.getBoundingClientRect().width || 1);
    for (const [name, el] of this.pinEls) {
      const a = this.anchors.get(name)!;
      el.style.left = `${(this.view.panX + (a[0] + 0.5) * this.view.zoom) / dpr}px`;
      el.style.top = `${(this.view.panY + (a[1] + 0.5) * this.view.zoom) / dpr}px`;
    }
  }

  /** True when a new render file belongs to the scene that is open (RPS names it <scene>_<date>_<time>). */
  private sameScene(fileName: string): boolean {
    const d = this.doc;
    if (!d) return false;
    const base = (n: string) => n.replace(/\.[^.]+$/, '').replace(/_\d{8}_\d{6}$/, '').toLowerCase();
    return base(fileName) === base(d.fileName);
  }

  /** Re-opens the newest render in the folder of the open one, keeping all edit layers. */
  async refresh() {
    const d = this.doc;
    if (!desktop || !d?.filePath) return;
    const dir = d.filePath.replace(/[\\/][^\\/]*$/, '');
    const newest = await desktop.newestRender(dir);
    const path = newest?.path ?? d.filePath;
    try {
      const buf = await desktop.readFile(path);
      await this.openFile(new File([], path.split(/[\\/]/).pop() || path), { path, buffer: buf, keepEdits: true });
    } catch (err) {
      this.toast(`${t('errGeneric')}: ${(err as Error).message}`, 'error');
    }
  }

  private toggleSplit() {
    this.split = this.split === null ? 0.5 : null;
    this.needDraw = true;
    this.renderToolbar();
  }

  private bindKeys() {
    window.addEventListener('keydown', (e) => {
      const tag = (e.target as HTMLElement)?.tagName;
      const typing = tag === 'INPUT' && (e.target as HTMLInputElement).type !== 'range' && (e.target as HTMLInputElement).type !== 'checkbox' || tag === 'TEXTAREA' || tag === 'SELECT';
      const ctrl = e.ctrlKey || e.metaKey;
      if (ctrl && e.code === 'KeyZ' && !e.shiftKey) return e.preventDefault(), this.undo();
      if (ctrl && (e.code === 'KeyY' || (e.code === 'KeyZ' && e.shiftKey))) return e.preventDefault(), this.redo();
      if (ctrl && e.code === 'KeyS') return e.preventDefault(), this.saveProject();
      if (ctrl && e.code === 'KeyO') return e.preventDefault(), this.openDialog();
      if (e.code === 'F5' || (ctrl && e.code === 'KeyR')) return e.preventDefault(), void this.refresh();
      if (typing || ctrl) return;
      if (e.code === 'Space') this.spaceDown = true;
      if (!this.doc) return;
      if (e.code === 'KeyF') this.fit();
      if (e.code === 'Digit1') {
        const cx = this.canvas.width / 2;
        const cy = this.canvas.height / 2;
        this.zoomAt(1 / this.view.zoom, cx, cy);
      }
      if (e.code === 'KeyB') this.toggleSplit();
      if (e.code === 'KeyL') this.toggleList();
      if (e.code === 'KeyC') this.toggleOutline();
      if (e.code === 'KeyP' && this.hoverName) this.togglePin(this.hoverName);
      if (e.code === 'KeyM') {
        this.showMask = !this.showMask;
        this.needDraw = true;
        this.renderRight();
      }
      if (e.code === 'Delete') {
        const l = this.activeLayer();
        if (l) this.deleteLayer(l);
      }
    });
    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') this.spaceDown = false;
    });
    const stop = (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('dragover', stop);
    window.addEventListener('drop', (e) => {
      stop(e);
      if (!e.dataTransfer) return;
      void filesFromDrop(e.dataTransfer).then((files) => {
        const proj = files.find((f) => /\.(rpsproj|json)$/i.test(f.name));
        if (proj) return void this.openProjectFile(proj);
        void this.openFiles(files);
      });
    });
  }

  // ---- loading ------------------------------------------------------------

  async openDialog() {
    const files = await pickFiles('.cxr,.exr,.png,.jpg,.jpeg');
    if (files.length) await this.openFiles(files);
  }

  /** Opens one render or several files of one render (one file per render element) as a single document. */
  async openFiles(all: File[]) {
    const files = all.filter((f) => /\.(exr|cxr|png|jpe?g)$/i.test(f.name));
    if (!files.length) return;
    if (files.length === 1) return this.openFile(files[0]);
    if (this.isDirty() && !confirm(t('unsaved'))) return;
    const total = files.reduce((a, f) => a + f.size, 0);
    let done = 0;
    try {
      const parts = [];
      for (const f of files) {
        const label = `${t('loading')} ${f.name} (${parts.length + 1}/${files.length})`;
        this.showProgress(label, done / total);
        parts.push({ fileName: f.name, doc: await this.decodeAny(f, undefined, pathOf(f), (x) => this.showProgress(label, (done + x * f.size) / total), true) });
        done += f.size;
      }
      const { doc, skipped } = assemble(parts);
      this.history.reset(initialState());
      this.savedRevision = this.history.revision;
      this.setDoc(doc);
      this.toast(t('assembled', { n: String(files.length - skipped.length) }));
      if (skipped.length) this.toast(`${t('passSizeMismatch')}: ${skipped.join(', ')}`, 'error');
    } catch (err) {
      const code = (err as Error).message;
      const key = `err${code}`;
      this.toast(hasKey(key) ? t(key) : `${t('errGeneric')}: ${code}`, 'error');
      this.overlay.hidden = !!this.doc;
      if (!this.doc) this.renderAll();
    }
  }

  private async decodeAny(file: File, buffer: ArrayBuffer | undefined, path: string | undefined, onProgress: (f: number) => void, full = false): Promise<Doc> {
    if (/\.(exr|cxr)$/i.test(file.name)) {
      const img = await decodeInWorker(file, buffer, onProgress, full ? 'all' : 'default');
      return buildDoc(img, file.name, file.size, path, file);
    }
    const { rgba, width, height } = await decodeImage(file);
    return {
      fileName: file.name,
      filePath: path,
      fileSize: file.size,
      width,
      height,
      compression: file.type.replace('image/', '').toUpperCase() || 'IMAGE',
      layers: [imageToLayer('', rgba, width * height, !/id|mask|wire/i.test(file.name))],
      crypto: [],
      roles: { beauty: '', albedo: null, lighting: null, reflect: null, mtlid: null, wire: null },
    };
  }

  private showProgress(text: string, frac: number | null) {
    this.overlay.hidden = false;
    this.overlay.replaceChildren(
      h('div', { class: 'progress' }, h('div', {}, text), h('div', { class: 'bar' }, h('div', { style: `width:${Math.round((frac ?? 0) * 100)}%` }))),
    );
  }

  async openFile(file: File, opts: { path?: string; buffer?: ArrayBuffer; keepEdits?: boolean } = {}) {
    if (opts.keepEdits && this.doc) {
      this.pendingProject = JSON.parse(serializeProject(this.doc, this.history.state)) as ProjectFile;
    } else if (this.isDirty() && !confirm(t('unsaved'))) return;
    const keepPath = opts.keepEdits ? this.projectPath : undefined;
    const path = opts.path ?? pathOf(file);
    this.showProgress(`${t('loading')} ${file.name} (${formatSize(file.size)})`, 0);
    try {
      const doc = await this.decodeAny(file, opts.buffer, path, (f) => this.showProgress(`${t('loading')} ${file.name} (${formatSize(file.size)})`, f));
      const pending = this.pendingProject;
      this.setDoc(doc);
      if (opts.keepEdits && pending) {
        if (pending.source.width === doc.width && pending.source.height === doc.height) {
          this.projectPath = keepPath;
          this.toast(t('refreshed', { f: doc.fileName }));
        } else this.toast(t('sizeMismatch'), 'error');
      }
    } catch (err) {
      this.pendingProject = null;
      const code = (err as Error).message;
      const key = `err${code}`;
      this.toast(hasKey(key) ? t(key) : `${t('errGeneric')}: ${code}`, 'error');
      this.overlay.hidden = !!this.doc;
      if (!this.doc) this.renderAll();
    }
  }

  private setDoc(doc: Doc) {
    if (doc.width > this.renderer.maxTextureSize || doc.height > this.renderer.maxTextureSize) {
      throw new Error(`image ${doc.width}×${doc.height} exceeds GPU limit ${this.renderer.maxTextureSize}`);
    }
    const keepView = !!this.pendingProject && this.doc?.width === doc.width && this.doc?.height === doc.height;
    this.doc = doc;
    this.masks = new MaskCache(doc);
    this.anchors.clear();
    this.pinSig = '';
    this.hoverName = null;
    this.uploadedMasks.clear();
    this.means.clear();
    this.surfaces.clear();
    this.sceneSize = 0;
    this.dirtReady = false;
    this.dirtAsked = false;
    this.positionAsked = false;
    this.viewKey = null;
    this.renderer.setSize(doc.width, doc.height);
    for (const r of ROLES) this.uploadRole(r);
    this.projectPath = undefined;
    const pending = this.pendingProject;
    this.pendingProject = null;
    if (pending && pending.source.width === doc.width && pending.source.height === doc.height) {
      this.applyProject(pending);
    } else {
      this.history.reset(initialState());
    }
    this.savedRevision = this.history.revision;
    this.backupRevision = this.history.revision;
    this.overlay.hidden = true;
    if (keepView) this.needDraw = true;
    else this.fit();
    this.renderAll();
    this.needComposite = true;
    if (isLossy(doc.compression) && doc.crypto.length) this.toast(t('warnLossy', { c: doc.compression.replace('_COMPRESSION', '') }), 'error');
  }

  private addPassDialog() {
    void pickFile('.cxr,.exr,.png,.jpg,.jpeg').then((f) => f && this.addPassFile(f));
  }

  private async addPassFile(file: File) {
    const d = this.doc;
    if (!d) return;
    try {
      let layer;
      if (/\.(exr|cxr)$/i.test(file.name)) {
        const img = await decodeInWorker(file, undefined, () => {}, 'all');
        const sub = buildDoc(img, file.name, file.size);
        if (sub.width !== d.width || sub.height !== d.height) throw new Error(t('passSizeMismatch'));
        const base = file.name.replace(/\.[^.]+$/, '');
        for (const l of sub.layers) {
          l.name = l.name ? `${base}.${l.name}` : base;
          d.layers.push(l);
        }
        d.crypto.push(...sub.crypto);
        layer = sub.layers[0];
      } else {
        const img = await decodeImage(file);
        if (img.width !== d.width || img.height !== d.height) throw new Error(t('passSizeMismatch'));
        const name = file.name.replace(/\.[^.]+$/, '');
        layer = imageToLayer(name, img.rgba, img.width * img.height, true);
        d.layers.push(layer);
      }
      // ask for a role
      const sel = h('select', {});
      for (const r of ROLES) sel.append(h('option', { value: r }, t(`role_${r}` as Key)));
      sel.append(h('option', { value: '' }, t('none')));
      const guess = /id|mask/i.test(file.name) ? 'mtlid' : /wire/i.test(file.name) ? 'wire' : /refl/i.test(file.name) ? 'reflect' : /raw|light/i.test(file.name) ? 'lighting' : /source|albedo|diffuse/i.test(file.name) ? 'albedo' : '';
      sel.value = guess;
      this.modal(t('passFile'), h('label', { class: 'row' }, h('span', {}, t('openPassFileRole')), sel), [
        {
          label: t('apply'),
          primary: true,
          onclick: () => {
            const role = sel.value as Role | '';
            if (role && layer) {
              d.roles[role] = layer.name;
              this.uploadRole(role);
              this.invalidateMasks();
            }
            this.renderAll();
          },
        },
      ]);
      this.renderAll();
    } catch (err) {
      this.toast(String((err as Error).message), 'error');
    }
  }

  // ---- project, backups, export ------------------------------------------

  private async importTextures(p: ProjectFile) {
    for (const x of p.textures ?? []) {
      try {
        const tex = await makeTexture(dataUrlToBlob(x.data), x.name + '.x');
        if (!this.library.some((q) => q.id === tex.id)) await libPut({ ...tex, mmW: x.mmW, mmH: x.mmH });
      } catch {
        this.toast(t('coverBadFile', { n: x.name }), 'error');
      }
    }
    if (p.textures?.length) await this.reloadLibrary();
  }

  private applyProject(p: ProjectFile) {
    const d = this.doc!;
    void this.importTextures(p);
    const later: [Role, string][] = [];
    for (const r of ROLES) {
      const v = p.roles?.[r];
      if (v !== undefined && (v === null || getLayer(d, v))) {
        d.roles[r] = v;
        this.uploadRole(r);
      } else if (v && d.unloaded?.includes(v)) later.push([r, v]);
    }
    if (later.length) {
      void this.loadExtra(later.map(([, v]) => v)).then((ok) => {
        if (!ok) return;
        for (const [r, v] of later) {
          d.roles[r] = v;
          this.uploadRole(r);
        }
        this.invalidateMasks();
        this.renderAll();
      });
    }
    const state = { ...initialState(), ...p.state, pins: p.state.pins ?? [], global: { ...defaultGlobal(), ...p.state.global, passGain: { ...p.state.global?.passGain } } };
    state.layers = state.layers.map((l) => ({ ...l, adjust: { ...defaultAdjust(), ...l.adjust } }));
    this.history.reset(state);
    this.invalidateMasks();
  }

  async saveProject() {
    const d = this.doc;
    if (!d) return;
    const used = new Set(this.history.state.layers.map((l) => l.adjust.cover?.textureId));
    const textures = await Promise.all(this.library.filter((x) => used.has(x.id)).map(async (x) => ({ name: x.name, mmW: x.mmW, mmH: x.mmH, data: await blobToDataUrl(x.blob) })));
    const json = serializeProject(d, this.history.state, textures);
    const name = d.fileName.replace(/\.[^.]+$/, '') + '.rpsproj';
    const res = await saveAs(name, json, [{ name: 'Render Pass Studio', extensions: ['rpsproj'] }], this.projectPath);
    if (res) {
      if (desktop) this.projectPath = res;
      this.savedRevision = this.history.revision;
      this.toast(t('saved'));
      this.backupNow();
    }
  }

  private async openProjectDialog() {
    const f = await pickFile('.rpsproj,.json');
    if (f) await this.openProjectFile(f);
  }

  async openProjectFile(file: File) {
    try {
      const p = parseProject(await file.text());
      await this.loadProject(p, pathOf(file));
    } catch {
      this.toast(t('errProject'), 'error');
    }
  }

  private async loadProject(p: ProjectFile, projectPath?: string) {
    const d = this.doc;
    if (d && d.width === p.source.width && d.height === p.source.height && (d.fileName === p.source.fileName || confirm(`${p.source.fileName} → ${d.fileName}?`))) {
      this.applyProject(p);
      this.projectPath = projectPath;
      this.savedRevision = this.history.revision;
      this.renderAll();
      return;
    }
    if (desktop && p.source.filePath) {
      try {
        const buf = await desktop.readFile(p.source.filePath);
        this.pendingProject = p;
        await this.openFile(new File([], p.source.fileName), { path: p.source.filePath, buffer: buf });
        this.projectPath = projectPath;
        return;
      } catch {
        /* fall through: ask the user */
      }
    }
    this.pendingProject = p;
    this.toast(`${t('projectNeedsExr')}: ${p.source.fileName}`);
    await this.openDialog();
  }

  private scheduleBackup() {
    if (!this.doc) return;
    const wait = Math.max(0, this.lastBackupTime + BACKUP_INTERVAL - Date.now());
    clearTimeout(this.backupTimer);
    this.backupTimer = window.setTimeout(() => this.backupNow(), Math.max(wait, 3000));
  }

  private backupNow() {
    const d = this.doc;
    if (!d || this.history.revision === this.backupRevision || !this.history.state.layers.length) return;
    this.backupRevision = this.history.revision;
    this.lastBackupTime = Date.now();
    void writeBackup(projectKey(d), serializeProject(d, this.history.state));
  }

  private async backupsDialog() {
    const list = await listBackups();
    const body = h('div', { class: 'backups' }, h('p', { class: 'muted small' }, t('backupsHint')));
    if (!list.length) body.append(h('p', {}, t('noBackups')));
    let close = () => {};
    for (const b of list.slice(0, 100)) {
      body.append(
        h(
          'div',
          { class: 'item' },
          h('span', { class: 'grow' }, `${new Date(b.time).toLocaleString(getLang())} — ${b.project}`),
          this.btn(t('restore'), async () => {
            close();
            try {
              const p = parseProject(await readBackup(b.id));
              await this.loadProject(p);
              this.history.commit();
              this.toast(t('restored'));
            } catch {
              this.toast(t('errProject'), 'error');
            }
          }, { cls: 'small' }),
        ),
      );
    }
    const buttons = desktop ? [{ label: t('openBackupsFolder'), onclick: () => void desktop!.openBackupsFolder() }] : [];
    close = this.modal(t('backups'), body, buttons);
  }

  private exportDialog() {
    const d = this.doc;
    if (!d) return;
    const run = async (type: 'image/png' | 'image/jpeg') => {
      this.composite();
      const px = this.renderer.exportPixels(this.displayOptions());
      const canvas = document.createElement('canvas');
      canvas.width = d.width;
      canvas.height = d.height;
      canvas.getContext('2d')!.putImageData(new ImageData(px as unknown as Uint8ClampedArray<ArrayBuffer>, d.width, d.height), 0, 0);
      const blob: Blob = await new Promise((res) => canvas.toBlob((b) => res(b!), type, 0.95));
      const ext = type === 'image/png' ? 'png' : 'jpg';
      const name = d.fileName.replace(/\.[^.]+$/, '') + '_edit.' + ext;
      const saved = await saveAs(name, new Uint8Array(await blob.arrayBuffer()), [{ name: ext.toUpperCase(), extensions: [ext] }]);
      if (saved) this.toast(`${t('exportDone')}: ${saved}`);
    };
    this.modal(t('export'), h('p', {}, `${d.width}×${d.height}`), [
      { label: t('exportPng'), onclick: () => void run('image/png'), primary: true },
      { label: t('exportJpg'), onclick: () => void run('image/jpeg') },
    ]);
  }

  /** Test hook: returns the composited image of the current state. */
  debugExport(): { width: number; height: number; data: number[] } | null {
    const d = this.doc;
    if (!d) return null;
    this.composite();
    const px = this.renderer.exportPixels(this.displayOptions());
    return { width: d.width, height: d.height, data: Array.from(px) };
  }
}

// ---- helpers ----------------------------------------------------------------

function decodeInWorker(file: File, buffer: ArrayBuffer | undefined, onProgress: (f: number) => void, mode: LoadMode = 'default'): Promise<ExrImage> {
  const cores = navigator.hardwareConcurrency || 2;
  const size = buffer?.byteLength ?? file.size;
  // Several workers decode different bands of the image at once; needs SharedArrayBuffer (cross-origin isolation)
  if (self.crossOriginIsolated && cores >= 4 && size > 8e6) return decodeParallel(file, buffer, onProgress, mode, Math.min(8, cores - 1));
  return runWorker({ file, buffer, mode }, onProgress, buffer ? [buffer] : []);
}

function runWorker(msg: Record<string, unknown>, onProgress: (f: number) => void, transfer: Transferable[]): Promise<ExrImage> {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./exr/worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'progress') onProgress(m.value);
      else if (m.type === 'done') {
        w.terminate();
        resolve(m.image);
      } else if (m.type === 'error') {
        w.terminate();
        reject(new Error(m.code));
      }
    };
    w.onerror = (e) => {
      w.terminate();
      reject(new Error(e.message));
    };
    w.postMessage(msg, transfer);
  });
}

async function decodeParallel(file: File, buffer: ArrayBuffer | undefined, onProgress: (f: number) => void, mode: LoadMode, n: number): Promise<ExrImage> {
  const src = buffer ?? (await file.arrayBuffer());
  const shared = new SharedArrayBuffer(src.byteLength);
  new Uint8Array(shared).set(new Uint8Array(src));
  const progress = new Array<number>(n).fill(0);
  const jobs = progress.map((_, i) =>
    runWorker({ buffer: shared, mode, band: { index: i, count: n } }, (f) => {
      progress[i] = f;
      onProgress(progress.reduce((a, b) => a + b, 0) / n);
    }, []),
  );
  return mergeBands(await Promise.all(jobs));
}

async function decodeImage(file: File): Promise<{ rgba: Uint8ClampedArray; width: number; height: number }> {
  const bmp = await createImageBitmap(file, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const c = document.createElement('canvas');
  c.width = bmp.width;
  c.height = bmp.height;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(bmp, 0, 0);
  const data = ctx.getImageData(0, 0, bmp.width, bmp.height).data;
  return { rgba: data, width: bmp.width, height: bmp.height };
}

function cryptoPreview(c: { ranks: { id: Uint32Array; cov: Float32Array }[] }, n: number): Uint8Array {
  const out = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    let r = 0, g = 0, b = 0;
    for (const rank of c.ranks.slice(0, 4)) {
      const cov = rank.cov[i];
      if (cov <= 0) continue;
      const hsh = Math.imul(rank.id[i] ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
      r += ((hsh & 255) / 255) * cov;
      g += (((hsh >>> 8) & 255) / 255) * cov;
      b += (((hsh >>> 16) & 255) / 255) * cov;
    }
    out[i * 4] = Math.min(255, r * 255);
    out[i * 4 + 1] = Math.min(255, g * 255);
    out[i * 4 + 2] = Math.min(255, b * 255);
    out[i * 4 + 3] = 255;
  }
  return out;
}

export { srgbToLin };
