// Desktop (Electron) or browser services: files, saving and backups.

export interface BackupInfo {
  id: string;
  project: string;
  time: number;
  size: number;
}

interface DesktopBridge {
  getPathForFile(file: File): string;
  readFile(path: string): Promise<ArrayBuffer>;
  saveFile(defaultName: string, data: Uint8Array | string, filters: { name: string; extensions: string[] }[]): Promise<string | null>;
  writeFile(path: string, data: Uint8Array | string): Promise<void>;
  writeBackup(project: string, json: string): Promise<void>;
  listBackups(): Promise<BackupInfo[]>;
  readBackup(id: string): Promise<string>;
  openBackupsFolder(): Promise<void>;
  getInitialFile(): Promise<string | null>;
  listRenderFiles(path: string): Promise<string[] | null>;
  newestRender(dir: string): Promise<{ path: string; time: number } | null>;
  onOpenFile(cb: (path: string) => void): void;
  checkUpdate(): Promise<UpdateInfo>;
  installUpdate(url: string, name: string): Promise<void>;
  onUpdateProgress(cb: (fraction: number) => void): void;
  version: string;
}

export interface UpdateInfo {
  ok: boolean;
  reason?: string;
  current?: string;
  latest?: string;
  newer?: boolean;
  asset?: { name: string; url: string; size: number };
}

declare global {
  interface Window {
    rps?: DesktopBridge;
  }
}

export const desktop: DesktopBridge | undefined = typeof window !== 'undefined' ? window.rps : undefined;

export function pathOf(file: File): string | undefined {
  try {
    return desktop?.getPathForFile(file) || undefined;
  } catch {
    return undefined;
  }
}

export function pickFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}

export function pickFiles(accept: string): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = true;
    input.onchange = () => resolve(input.files ? [...input.files] : []);
    input.addEventListener('cancel', () => resolve([]));
    input.click();
  });
}

/** Collects files from a drop, including the contents of dropped folders (one level of subfolders deep). */
export async function filesFromDrop(dt: DataTransfer): Promise<File[]> {
  const out: File[] = [];
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean) as FileSystemEntry[];
  if (!entries.length) return [...dt.files];
  const readFile = (e: FileSystemFileEntry) => new Promise<File>((res, rej) => e.file(res, rej));
  const readDir = (d: FileSystemDirectoryEntry) =>
    new Promise<FileSystemEntry[]>((res) => {
      const reader = d.createReader();
      const all: FileSystemEntry[] = [];
      const next = () =>
        reader.readEntries((batch) => {
          if (!batch.length) return res(all);
          all.push(...batch);
          next();
        }, () => res(all));
      next();
    });
  const walk = async (e: FileSystemEntry, depth: number) => {
    if (e.isFile) out.push(await readFile(e as FileSystemFileEntry));
    else if (e.isDirectory && depth < 2) for (const c of await readDir(e as FileSystemDirectoryEntry)) await walk(c, depth + 1);
  };
  for (const e of entries) await walk(e, 0);
  return out;
}

/** Saves data; on desktop shows a save dialog, in the browser downloads. Returns the path or name, or null. */
export async function saveAs(
  defaultName: string,
  data: Uint8Array | string,
  filters: { name: string; extensions: string[] }[],
  knownPath?: string,
): Promise<string | null> {
  if (desktop) {
    if (knownPath) {
      await desktop.writeFile(knownPath, data);
      return knownPath;
    }
    return desktop.saveFile(defaultName, data, filters);
  }
  const blob = new Blob([data as BlobPart]);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = defaultName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return defaultName;
}

// ---- backups --------------------------------------------------------------

const LS_KEY = 'rps.backups';
const MAX_BROWSER_BACKUPS = 20;

export async function writeBackup(project: string, json: string): Promise<void> {
  if (desktop) return desktop.writeBackup(project, json);
  try {
    const list: (BackupInfo & { json: string })[] = JSON.parse(localStorage.getItem(LS_KEY) || '[]');
    list.unshift({ id: String(Date.now()), project, time: Date.now(), size: json.length, json });
    while (list.length > MAX_BROWSER_BACKUPS) list.pop();
    localStorage.setItem(LS_KEY, JSON.stringify(list));
  } catch {
    /* storage full: skip */
  }
}

export async function listBackups(): Promise<BackupInfo[]> {
  if (desktop) return desktop.listBackups();
  const list: (BackupInfo & { json: string })[] = JSON.parse(localStorage.getItem(LS_KEY) || '[]');
  return list.map(({ json: _json, ...info }) => info);
}

export async function readBackup(id: string): Promise<string> {
  if (desktop) return desktop.readBackup(id);
  const list: (BackupInfo & { json: string })[] = JSON.parse(localStorage.getItem(LS_KEY) || '[]');
  const item = list.find((b) => b.id === id);
  if (!item) throw new Error('backup not found');
  return item.json;
}
