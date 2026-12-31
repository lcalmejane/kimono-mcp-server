import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { decodeText } from './knowledge.js';

const run = promisify(execFile);

/**
 * Work view (Pilotage PIL-42): a read-only snapshot of a task worktree that reuses the shared ROOT index and only
 * rereads the files that differ. Allowed roots: a Git worktree of the same repository as ROOT, or a directory under
 * KIMONO_WORK_ROOTS (path-delimited list). Never published, never written.
 */
export interface WorkView {
  /** Canonical worktree directory. */
  root: string;
  /** ROOT-relative path -> worktree content, or null when the worktree deletes it. */
  changes: Map<string, string | null>;
  /** Fingerprint of the differences, to reuse a live snapshot only while the worktree is unchanged. */
  basis: string;
  method: 'git' | 'compare';
}

async function git(cwd: string, args: string[]): Promise<string> {
  return (await run('git', ['-C', cwd, ...args], { maxBuffer: 64 * 1024 * 1024 })).stdout;
}

async function commonDir(directory: string): Promise<string | undefined> {
  try { return await realpath(path.resolve(directory, (await git(directory, ['rev-parse', '--git-common-dir'])).trim())); }
  catch { return undefined; }
}

/** Throws unless `workRoot` is an allowed, existing directory distinct from ROOT; returns its canonical path and kind. */
export async function authorizeWorkRoot(root: string, workRoot: string): Promise<{ root: string; worktree: boolean }> {
  if (typeof workRoot !== 'string' || !path.isAbsolute(workRoot) || workRoot.includes('\0')) throw new Error('workRoot must be an absolute path');
  let canonical: string;
  try { canonical = await realpath(workRoot); } catch { throw new Error('workRoot does not exist'); }
  if (!(await stat(canonical)).isDirectory()) throw new Error('workRoot must be a directory');
  const canonicalRoot = await realpath(root);
  if (canonical === canonicalRoot) throw new Error('workRoot is ROOT itself; begin without workRoot');
  const [mine, theirs] = await Promise.all([commonDir(canonicalRoot), commonDir(canonical)]);
  if (mine && theirs && mine === theirs) return { root: canonical, worktree: true };
  const allowed = (process.env.KIMONO_WORK_ROOTS ?? '').split(path.delimiter).filter(Boolean);
  for (const base of allowed) {
    const real = await realpath(base).catch(() => undefined);
    if (real && real !== canonical && isWithin(real, canonical)) return { root: canonical, worktree: false };
  }
  throw new Error('workRoot is neither a Git worktree of ROOT nor under KIMONO_WORK_ROOTS');
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** Text of a file, decoded as every Kimono read is; null only when it does not exist. */
async function existing(file: string): Promise<string | null> {
  try { return decodeText(await readFile(file)); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    throw error;
  }
}
const read = (file: string) => existing(file).catch(() => null);

/**
 * Differences between ROOT and the worktree, limited to `candidate` files (indexable by ROOT rules).
 * Git worktree: files changed between ROOT HEAD and the worktree (committed, staged, unstaged, untracked), plus files
 * ROOT itself has dirty; other roots: every indexed entry and every candidate is compared.
 */
export async function workDifferences(root: string, work: { root: string; worktree: boolean }, entries: string[],
  candidate: (file: string) => boolean): Promise<WorkView> {
  const changed = new Set<string>();
  let method: WorkView['method'] = 'compare';
  if (work.worktree) {
    try {
      const head = (await git(root, ['rev-parse', 'HEAD'])).trim();
      const split = (text: string) => text.split('\0').filter(Boolean);
      for (const file of split(await git(work.root, ['diff', '--name-only', '-z', head]))) changed.add(file);
      for (const file of split(await git(work.root, ['ls-files', '--others', '--exclude-standard', '-z']))) changed.add(file);
      for (const file of split(await git(root, ['diff', '--name-only', '-z', 'HEAD']))) changed.add(file);
      for (const file of split(await git(root, ['ls-files', '--others', '--exclude-standard', '-z']))) changed.add(file);
      method = 'git';
    } catch { changed.clear(); }
  }
  if (method === 'compare') for (const file of entries) changed.add(file);
  const known = new Set(entries);
  const changes = new Map<string, string | null>();
  for (const file of [...changed].sort()) {
    if (!known.has(file) && !candidate(file)) continue;
    const [mine, theirs] = await Promise.all([read(path.join(root, file)), read(path.join(work.root, file))]);
    if (mine === theirs) continue;
    if (theirs === null && !known.has(file)) continue;
    changes.set(file, theirs);
  }
  const basis = createHash('sha256');
  for (const [file, content] of changes) basis.update(JSON.stringify([file, content]));
  return { root: work.root, changes, basis: basis.digest('hex'), method };
}

/**
 * One change written through a work session: UTF-8 content or null to delete. `base` = SHA-256 given by the read (null:
 * the file must not exist); only a new file may omit it.
 */
export interface WorkChange { path: string; content: string | null; base?: string | null }
export type WorkConflict = { path: string; current: string | null } | { path: string; error: string };

/** Fingerprint of a text as Kimono reads it: the one a session read returns and a session write compares. */
export const contentFingerprint = (text: string) => createHash('sha256').update(text).digest('hex');

/** Refuses paths outside the worktree, Git internals and secrets; returns the normalized relative path. */
export function workPath(file: unknown): string {
  if (typeof file !== 'string' || !file || file.includes('\0') || path.isAbsolute(file)) throw new Error('change path must be relative');
  const normal = path.posix.normalize(file.replaceAll('\\', '/'));
  const parts = normal.split('/');
  if (normal.startsWith('../') || normal === '..' || parts.includes('.git') || parts.some(part => /^\.env(\.|$)/.test(part) && part !== '.env.example')) {
    throw new Error(`change path refused: ${file}`);
  }
  return normal;
}

/**
 * Applies changes to the worktree, file by file, with optimistic concurrency: a change whose `base` differs from the
 * current content is not written and comes back as a conflict with the current fingerprint. A change of an existing
 * file without `base` is refused the same way, without that fingerprint: reading the file gives it. Callers serialize.
 */
export async function writeWork(root: string, changes: WorkChange[]): Promise<{ written: { path: string; sha256: string | null }[]; conflicts: WorkConflict[] }> {
  const written: { path: string; sha256: string | null }[] = [];
  const conflicts: WorkConflict[] = [];
  for (const change of changes) {
    const file = workPath(change.path);
    if (change.content !== null && typeof change.content !== 'string') throw new Error('change content must be a string or null');
    const target = path.join(root, file);
    const before = await existing(target);
    const current = before === null ? null : contentFingerprint(before);
    if (change.base === undefined && current !== null) {
      conflicts.push({ path: file, error: 'base is required, the file exists: read it, then send the sha256 of that read' });
      continue;
    }
    if (change.base !== undefined && change.base !== current) { conflicts.push({ path: file, current }); continue; }
    if (change.content === null) await rm(target, { force: true });
    else { await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, change.content); }
    written.push({ path: file, sha256: change.content === null ? null : contentFingerprint(change.content) });
  }
  return { written, conflicts };
}

/** Commits the worktree state as one complete step of an agent (local only, never pushed). */
export async function checkpointWork(root: string, agent: string, message: string): Promise<{ commit: string | null }> {
  await git(root, ['add', '-A']);
  try { await git(root, ['diff', '--cached', '--quiet']); return { commit: null }; } catch { /* staged changes */ }
  const name = agent.replace(/[^\w .:-]/g, '').slice(0, 64) || 'agent';
  await git(root, ['-c', `user.name=${name}`, '-c', 'user.email=agent@kimono.local', 'commit', '--quiet', '--no-verify', '-m', message.slice(0, 2000) || `${name}: step`]);
  return { commit: (await git(root, ['rev-parse', 'HEAD'])).trim() };
}

/** Files left uncommitted in a worktree (lease close journal); [] outside Git. Never commits. */
export async function uncommittedWork(root: string): Promise<string[]> {
  try {
    return (await git(root, ['status', '--porcelain', '-z'])).split('\0').filter(Boolean).map(line => line.slice(3)).slice(0, 500);
  } catch { return []; }
}
