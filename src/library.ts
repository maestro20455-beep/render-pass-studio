// Texture library kept on this computer (IndexedDB): works offline, in the desktop app and in the browser.

export interface LibTexture {
  id: string;
  name: string;
  blob: Blob;
  /** Small preview (data URL). */
  thumb: string;
  width: number;
  height: number;
  /** Real size of the picture, mm. */
  mmW: number;
  mmH: number;
  /** Average colour, sRGB 0..1 */
  mean: [number, number, number];
}

const MAX_SIDE = 4096;

function open(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open('rps-library', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('textures', { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

async function run<T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((res, rej) => {
      const tx = db.transaction('textures', mode);
      const r = f(tx.objectStore('textures'));
      tx.oncomplete = () => res(r.result);
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error);
    });
  } finally {
    db.close();
  }
}

export const libAll = () => run<LibTexture[]>('readonly', (s) => s.getAll());
export const libPut = (t: LibTexture) => run('readwrite', (s) => s.put(t));
export const libDelete = (id: string) => run('readwrite', (s) => s.delete(id));

/** First guess of the real size: whole board, decor strip, single plank, otherwise a 1 m wide sample. */
export function guessSize(w: number, h: number): [number, number] {
  const r = Math.max(w, h) / Math.min(w, h);
  const [long, short] = r > 4 ? [1285, 1285 / r] : r > 1.9 && r < 2.4 ? [2800, 2800 / r] : r > 1.3 && r < 1.4 ? [2800, 2800 / r] : [1000 * r, 1000];
  return (h >= w ? [short, long] : [long, short]).map(Math.round) as [number, number];
}

function hash(b: Uint8Array): string {
  let a = 0x811c9dc5;
  let c = 0x9e3779b9;
  for (let i = 0; i < b.length; i++) {
    a = Math.imul(a ^ b[i], 0x01000193);
    c = Math.imul(c ^ b[i], 0x85ebca6b) + i;
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (c >>> 0).toString(16).padStart(8, '0');
}

export async function makeTexture(file: Blob, name: string): Promise<LibTexture> {
  const id = hash(new Uint8Array(await file.arrayBuffer()));
  const bmp = await createImageBitmap(file);
  let { width, height } = bmp;
  let blob = file;
  const k = MAX_SIDE / Math.max(width, height);
  if (k < 1) {
    width = Math.round(width * k);
    height = Math.round(height * k);
    const c = new OffscreenCanvas(width, height);
    const x = c.getContext('2d')!;
    x.imageSmoothingQuality = 'high';
    x.drawImage(bmp, 0, 0, width, height);
    blob = await c.convertToBlob({ type: 'image/webp', quality: 0.9 });
  }
  const tc = document.createElement('canvas');
  tc.width = tc.height = 96;
  const side = Math.min(bmp.width, bmp.height);
  const x = tc.getContext('2d', { willReadFrequently: true })!;
  x.imageSmoothingQuality = 'high';
  x.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, 96, 96);
  const thumb = tc.toDataURL('image/jpeg', 0.85);
  const px = x.getImageData(0, 0, 96, 96).data;
  const mean: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < px.length; i += 4) for (let c = 0; c < 3; c++) mean[c] += px[i + c] / 255 / (96 * 96);
  bmp.close();
  const [mmW, mmH] = guessSize(width, height);
  return { id, name: name.replace(/\.[^.]+$/, ''), blob, thumb, width, height, mmW, mmH, mean };
}

export function blobToDataUrl(b: Blob): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result as string);
    r.onerror = () => rej(r.error);
    r.readAsDataURL(b);
  });
}

export function dataUrlToBlob(url: string): Blob {
  const m = /^data:(image\/[a-z+.-]+);base64,(.*)$/s.exec(url);
  if (!m) throw new Error('bad texture');
  const s = atob(m[2]);
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return new Blob([b], { type: m[1] });
}
