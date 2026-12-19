// Multilayer OpenEXR reader: returns every channel of the file as a separate plane.
// Supports single-part and multi-part scanline/tiled files with NONE, RLE, ZIPS, ZIP, PIZ, PXR24, B44(A), DWAA/DWAB.
import { createDecompressors } from './decompress.js';

export type PixelType = 'uint' | 'half' | 'float';

export interface ExrChannel {
  /** Full channel name, e.g. "CESSENTIAL_Reflect.R". */
  name: string;
  type: PixelType;
  /** Row-major, top row first. half = raw binary16 bits. */
  data: Uint16Array | Float32Array | Uint32Array;
}

export interface ExrImage {
  width: number;
  height: number;
  channels: ExrChannel[];
  /** Header attributes of the first part (plus merged string attributes of other parts). */
  header: Record<string, unknown>;
  compression: string;
  /** Names of channels that were present in the file but not decoded (when a filter was given). */
  skipped?: string[];
  /** Set when only a horizontal band of the image was decoded (rows y0..y1); channel data then covers that band only. */
  band?: { y0: number; y1: number };
}

/** Returns false for channels that should not be decoded (saves time after decompression and memory). */
export type ChannelFilter = (channelName: string, header: Record<string, any>) => boolean;

interface RawChannel {
  name: string;
  pixelType: number;
  pLinear: number;
  xSampling: number;
  ySampling: number;
}

interface Box2i { xMin: number; yMin: number; xMax: number; yMax: number }

const TYPE_NAMES: PixelType[] = ['uint', 'half', 'float'];
const BYTES = [4, 2, 4];

const BLOCK_HEIGHT: Record<string, number> = {
  NO_COMPRESSION: 1,
  RLE_COMPRESSION: 1,
  ZIPS_COMPRESSION: 1,
  ZIP_COMPRESSION: 16,
  PIZ_COMPRESSION: 32,
  PXR24_COMPRESSION: 16,
  B44_COMPRESSION: 32,
  B44A_COMPRESSION: 32,
  DWAA_COMPRESSION: 32,
  DWAB_COMPRESSION: 256,
};

export class ExrError extends Error {}

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

/** Decodes the file, or only one of `count` horizontal bands of it (for parallel decoding). */
export function readExr(buffer: ArrayBuffer | SharedArrayBuffer, onProgress?: (fraction: number) => void, filter?: ChannelFilter, band?: { index: number; count: number }): ExrImage {
  const view = new DataView(buffer as ArrayBuffer);
  const bytes = new Uint8Array(buffer as ArrayBuffer);
  if (buffer.byteLength < 8 || view.getUint32(0, true) !== 20000630) {
    throw new ExrError('NOT_EXR');
  }
  const spec = view.getUint8(5);
  const singleTile = !!(spec & 2);
  const deep = !!(spec & 8);
  const multiPart = !!(spec & 16);
  if (deep) throw new ExrError('DEEP_UNSUPPORTED');

  // Header parsing uses helpers from the decompressor module.
  const helpers = createDecompressors({});
  const offset = { value: 8 };
  const headers: Record<string, any>[] = [];
  for (;;) {
    const header: Record<string, any> = {};
    let has = false;
    for (;;) {
      const attrName = helpers.parseNullTerminatedString(buffer, offset);
      if (attrName === '') break;
      has = true;
      const attrType = helpers.parseNullTerminatedString(buffer, offset);
      const attrSize = helpers.parseUint32(view, offset);
      const start = offset.value;
      const value = helpers.parseValue(view, buffer, offset, attrType, attrSize);
      offset.value = start + attrSize;
      if (value !== undefined) header[attrName] = value;
    }
    if (!has) break;
    headers.push(header);
    if (!multiPart) break;
  }
  if (headers.length === 0) throw new ExrError('NO_HEADER');

  const first = headers[0];
  const dw0: Box2i = first.dataWindow;
  const width = dw0.xMax - dw0.xMin + 1;
  const height = dw0.yMax - dw0.yMin + 1;

  // Offset tables.
  const partTables: number[][] = [];
  for (const h of headers) {
    const dw: Box2i = h.dataWindow;
    const w = dw.xMax - dw.xMin + 1;
    const hh = dw.yMax - dw.yMin + 1;
    let count: number;
    if (typeof h.chunkCount === 'number') {
      count = h.chunkCount;
    } else if (h.tiles || singleTile) {
      const td = h.tiles;
      count = Math.ceil(w / td.xSize) * Math.ceil(hh / td.ySize);
    } else {
      count = Math.ceil(hh / (BLOCK_HEIGHT[h.compression] ?? 1));
    }
    const table: number[] = [];
    for (let i = 0; i < count; i++) {
      table.push(Number(view.getBigUint64(offset.value, true)));
      offset.value += 8;
    }
    partTables.push(table);
  }

  // Band boundaries must be multiples of every block height so that no block straddles two bands.
  let align = 1;
  for (const h of headers) {
    const bh = h.tiles || singleTile ? h.tiles.ySize : BLOCK_HEIGHT[h.compression] ?? 1;
    align = (align * bh) / gcd(align, bh);
  }
  let y0 = 0;
  let y1 = height;
  if (band) {
    const rows = Math.ceil(Math.ceil(height / align) / band.count) * align;
    y0 = Math.min(height, band.index * rows);
    y1 = Math.min(height, y0 + rows);
  }
  const bandH = y1 - y0;
  const channels: ExrChannel[] = [];
  const skipped: string[] = [];
  const mergedHeader: Record<string, unknown> = { ...first };
  const totalChunks = Math.max(1, Math.ceil(partTables.reduce((a, t) => a + t.length, 0) / (band?.count ?? 1)));
  let doneChunks = 0;

  headers.forEach((h, partIndex) => {
    const dw: Box2i = h.dataWindow;
    const pw = dw.xMax - dw.xMin + 1;
    const ph = dw.yMax - dw.yMin + 1;
    const rawChannels: RawChannel[] = h.channels;
    const compression: string = h.compression;
    for (const ch of rawChannels) {
      if (ch.xSampling !== 1 || ch.ySampling !== 1) throw new ExrError('SUBSAMPLING_UNSUPPORTED');
    }
    if (partIndex > 0) {
      for (const [k, v] of Object.entries(h)) if (!(k in mergedHeader)) mergedHeader[k] = v;
    }

    // Planes for this part, placed into the first part's data window.
    const partName: string | undefined = h.name;
    const planes = rawChannels.map((ch) => {
      const n = width * bandH;
      const type = TYPE_NAMES[ch.pixelType];
      let name = ch.name;
      if (multiPart && partName && partIndex > 0 && !name.includes('.')) name = `${partName}.${name}`;
      const keep = !filter || filter(name, mergedHeader);
      if (!keep) skipped.push(name);
      const data = !keep ? null : type === 'half' ? new Uint16Array(n) : type === 'float' ? new Float32Array(n) : new Uint32Array(n);
      return { name, type, data, bytes: BYTES[ch.pixelType] };
    });
    const pixelBytes = planes.reduce((a, p) => a + p.bytes, 0);
    const allHalf = rawChannels.every((c) => c.pixelType === 1);
    const decomp = createDecompressors(h);
    const uncompress = {
      NO_COMPRESSION: decomp.uncompressRAW,
      RLE_COMPRESSION: decomp.uncompressRLE,
      ZIPS_COMPRESSION: decomp.uncompressZIP,
      ZIP_COMPRESSION: decomp.uncompressZIP,
      PIZ_COMPRESSION: decomp.uncompressPIZ,
      PXR24_COMPRESSION: decomp.uncompressPXR,
      B44_COMPRESSION: decomp.uncompressB44,
      B44A_COMPRESSION: decomp.uncompressB44,
      DWAA_COMPRESSION: decomp.uncompressDWA,
      DWAB_COMPRESSION: decomp.uncompressDWA,
    }[compression] as ((info: unknown) => DataView) | undefined;
    if (!uncompress) throw new ExrError('COMPRESSION_UNSUPPORTED:' + compression);

    const tiled = !!(h.tiles || singleTile);
    const blockW = tiled ? h.tiles.xSize : pw;
    const blockH = tiled ? h.tiles.ySize : BLOCK_HEIGHT[compression] ?? 1;
    const tilesX = tiled ? Math.ceil(pw / blockW) : 1;

    for (const chunkOffset of partTables[partIndex]) {
      let o = chunkOffset;
      if (multiPart) o += 4; // part number
      let startX = 0;
      let startY: number;
      if (tiled) {
        const tx = view.getInt32(o, true);
        const ty = view.getInt32(o + 4, true);
        const lx = view.getInt32(o + 8, true);
        const ly = view.getInt32(o + 12, true);
        o += 16;
        if (lx !== 0 || ly !== 0) {
          doneChunks++;
          continue; // only the top mip level
        }
        startX = tx * blockW;
        startY = ty * blockH;
        void tilesX;
      } else {
        startY = view.getInt32(o, true) - dw.yMin;
        o += 4;
      }
      if (band) {
        const top = startY + dw.yMin - dw0.yMin;
        if (top < y0 || top >= y1) continue;
      }
      const size = view.getUint32(o, true);
      o += 4;
      const columns = Math.min(blockW, pw - startX);
      const lines = Math.min(blockH, ph - startY);
      const rawSize = columns * lines * pixelBytes;
      const info = {
        array: bytes,
        viewer: view,
        offset: { value: o },
        size,
        lines,
        columns,
        inputChannels: rawChannels,
        totalBytes: pixelBytes,
        type: allHalf ? 1 : 2,
      };
      const block = size < rawSize ? uncompress(info) : decomp.uncompressRAW(info);
      const src = new Uint8Array(block.buffer, block.byteOffset, block.byteLength);

      const dstX = startX + dw.xMin - dw0.xMin;
      let lineOffset = 0;
      for (let ly = 0; ly < lines; ly++) {
        const y = startY + ly + dw.yMin - dw0.yMin - y0;
        for (const p of planes) {
          const n = columns * p.bytes;
          if (p.data && y >= 0 && y < bandH && dstX >= 0 && dstX + columns <= width) {
            const dst = new Uint8Array(p.data.buffer, (y * width + dstX) * p.bytes, n);
            dst.set(src.subarray(lineOffset, lineOffset + n));
          }
          lineOffset += n;
        }
      }
      doneChunks++;
      if (onProgress && (doneChunks & 31) === 0) onProgress(doneChunks / totalChunks);
    }
    for (const p of planes) if (p.data) channels.push({ name: p.name, type: p.type, data: p.data });
  });

  onProgress?.(1);
  return { width, height, channels, header: mergedHeader, compression: first.compression, skipped: filter ? skipped : undefined, band: band ? { y0, y1 } : undefined };
}

/** Joins images decoded as bands (see readExr) into one full image. */
export function mergeBands(parts: ExrImage[]): ExrImage {
  const first = parts[0];
  const { width, height } = first;
  const withData = parts.filter((p) => p.channels.length);
  const channels: ExrChannel[] = [];
  const ref = withData[0];
  if (ref) {
    for (const c of ref.channels) {
      const Ctor = c.type === 'half' ? Uint16Array : c.type === 'float' ? Float32Array : Uint32Array;
      const data = new Ctor(width * height);
      for (const p of withData) {
        const src = p.channels.find((x) => x.name === c.name);
        if (src) data.set(src.data as never, p.band!.y0 * width);
      }
      channels.push({ name: c.name, type: c.type, data });
    }
  }
  return { width, height, channels, header: first.header, compression: first.compression, skipped: first.skipped };
}
