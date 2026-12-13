import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CorpusConfig } from './corpus-config.js';
import { isCollaborativeFile } from './knowledge.js';

/**
 * Shared helpers for collaboration revisions and per-user overlays. There is no global file-count or byte cap: the
 * corpus config bounds the project (maxFiles, maxCorpusBytes) and each file (maxFileBytes), as for the index.
 */
export type CollaborationConfig = Pick<CorpusConfig, 'mode' | 'extensions' | 'filenames' | 'maxFileBytes'>;

const EXCLUDED_DIRECTORIES = new Set([
  '.git', '.ssh', 'node_modules', 'dist', 'build', 'coverage', '.venv', '__pycache__',
  '.next', '.nuxt', '.cache', '.nyc_output', 'temp', 'credentials', 'secrets',
]);

export function validatePath(file: unknown, config: CollaborationConfig): string {
  const checked = validateStoredPath(file);
  if ((config.mode === 'aikido' && process.env.AIKIDO_INCLUDE_SPEC !== 'true' && (checked === 'spec' || checked.startsWith('spec/') || checked === '.aikido/spec' || checked.startsWith('.aikido/spec/')))
    || !isCollaborativeFile(checked, config)) {
    throw new Error(`Unsafe or ineligible relative knowledge path: ${checked}`);
  }
  return checked;
}

/**
 * Structural checks only (relative, normalized, no excluded directory), for paths read back from stored revisions
 * and baselines: a path that a later corpus config no longer accepts is dropped by the next refresh, not an error.
 */
export function validateStoredPath(file: unknown): string {
  if (typeof file !== 'string' || !file || Buffer.byteLength(file) > 1024 || file.startsWith('/')
    || /^[a-z]:/i.test(file) || file.includes('\\') || /[\u0000-\u001f\u007f]/.test(file)
    || file.split('/').some(part => !part || part === '.' || part === '..' || EXCLUDED_DIRECTORIES.has(part.toLowerCase()))
    || path.posix.normalize(file) !== file) {
    throw new Error(`Unsafe or ineligible relative knowledge path: ${String(file)}`);
  }
  return file;
}

export function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

export function comparePath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

export function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

export async function writeAtomic(target: string, content: Buffer): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const pending = `${target}.${randomUUID()}.pending`;
  try {
    await writeFile(pending, content, { mode: 0o600, flag: 'wx' });
    await rename(pending, target);
  } finally {
    await rm(pending, { force: true });
  }
}
