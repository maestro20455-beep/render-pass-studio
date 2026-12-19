// Decodes EXR files off the main thread.
import { readExr, ExrError } from './reader';
import { filterFor, LoadMode } from './wanted';

self.onmessage = async (e: MessageEvent<{ file?: File; buffer?: ArrayBuffer; mode?: LoadMode }>) => {
  try {
    const buffer = e.data.buffer ?? (await e.data.file!.arrayBuffer());
    const img = readExr(buffer, (f) => (self as unknown as Worker).postMessage({ type: 'progress', value: f }), filterFor(e.data.mode ?? 'default'));
    const transfer = img.channels.map((c) => c.data.buffer as ArrayBuffer);
    (self as unknown as Worker).postMessage({ type: 'done', image: img }, transfer);
  } catch (err) {
    const code = err instanceof ExrError ? err.message : String((err as Error)?.message ?? err);
    (self as unknown as Worker).postMessage({ type: 'error', code });
  }
};
