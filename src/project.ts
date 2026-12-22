// Project file format (.rpsproj): edits plus a reference to the source EXR.
import type { Doc, Role } from './doc';
import type { EditState } from './state';

export const PROJECT_VERSION = 1;

export interface ProjectFile {
  app: 'render-pass-studio';
  version: number;
  savedAt: string;
  source: { fileName: string; filePath?: string; width: number; height: number; fileSize: number };
  roles: Record<Role, string | null>;
  state: EditState;
  /** Pictures of the coverings used, so the project opens on another computer. */
  textures?: { name: string; mmW: number; mmH: number; data: string }[];
}

export function serializeProject(doc: Doc, state: EditState, textures?: ProjectFile['textures']): string {
  const p: ProjectFile = {
    app: 'render-pass-studio',
    version: PROJECT_VERSION,
    savedAt: new Date().toISOString(),
    source: { fileName: doc.fileName, filePath: doc.filePath, width: doc.width, height: doc.height, fileSize: doc.fileSize },
    roles: doc.roles,
    state,
    ...(textures?.length ? { textures } : {}),
  };
  return JSON.stringify(p, null, 2);
}

export function parseProject(json: string): ProjectFile {
  const p = JSON.parse(json) as ProjectFile;
  if (p.app !== 'render-pass-studio' || typeof p.version !== 'number') throw new Error('NOT_PROJECT');
  if (p.version > PROJECT_VERSION) throw new Error('PROJECT_TOO_NEW');
  return p;
}

/** Stable name used to group backups of one render. */
export function projectKey(doc: Doc): string {
  return doc.fileName.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 60) || 'render';
}
