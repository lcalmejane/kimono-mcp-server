import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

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

const read = (file: string) => readFile(file, 'utf8').then(text => text, () => null);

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
