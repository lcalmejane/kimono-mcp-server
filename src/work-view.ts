import { isUtf8 } from 'node:buffer';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, chmod, constants, lstat, mkdir, open, readFile, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { processAlive } from './index-basis.js';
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

/** An authorized work root. */
export interface WorkTarget {
  root: string;
  worktree: boolean;
  /** Lock file of its writers, the same for every Kimono server. */
  lock: string;
  /** Paths compared with the disk whatever Git says of them: line endings, filters, ignored or assume-unchanged files. */
  compared: Set<string>;
  /** Grows with each change seen here, for the session whose first capture is under way. */
  changes: number;
}

async function git(cwd: string, args: string[]): Promise<string> {
  return (await run('git', ['--no-optional-locks', '-C', cwd, ...args], { maxBuffer: 64 * 1024 * 1024 })).stdout;
}

/** Repository of a directory: shared Git directory, own Git directory, top level and place under it. */
async function checkout(directory: string): Promise<{ common: string; own: string; top: string; prefix: string } | undefined> {
  try {
    const [common, own, top, prefix] = (await git(directory, ['rev-parse', '--git-common-dir', '--absolute-git-dir', '--show-toplevel', '--show-prefix'])).split('\n');
    return { common: await realpath(path.resolve(directory, common!)), own: own!, top: await realpath(top!), prefix: prefix! };
  } catch { return undefined; }
}

/**
 * Throws unless `workRoot` is an allowed, existing directory distinct from ROOT; returns its canonical path and kind.
 * `locks`: directory of the lock files of the roots that are no worktree of ROOT.
 */
export async function authorizeWorkRoot(root: string, workRoot: string, locks: string): Promise<WorkTarget> {
  if (typeof workRoot !== 'string' || !path.isAbsolute(workRoot) || workRoot.includes('\0')) throw new Error('workRoot must be an absolute path');
  let canonical: string;
  try { canonical = await realpath(workRoot); } catch { throw new Error('workRoot does not exist'); }
  if (!(await stat(canonical)).isDirectory()) throw new Error('workRoot must be a directory');
  const canonicalRoot = await realpath(root);
  if (canonical === canonicalRoot) throw new Error('workRoot is ROOT itself; begin without workRoot');
  const [mine, theirs] = await Promise.all([checkout(canonicalRoot), checkout(canonical)]);
  if (mine && theirs && mine.common === theirs.common) {
    if (mine.top === theirs.top) throw new Error('workRoot is in the worktree of ROOT; give another worktree');
    if (mine.prefix !== theirs.prefix) throw new Error(`workRoot must be the folder of ROOT in that worktree: ${path.join(theirs.top, mine.prefix)}`);
    return { root: canonical, worktree: true, lock: path.join(theirs.own, 'kimono-write.lock'), compared: new Set(), changes: 0 };
  }
  const allowed = (process.env.KIMONO_WORK_ROOTS ?? '').split(path.delimiter).filter(Boolean);
  for (const base of allowed) {
    const real = await realpath(base).catch(() => undefined);
    if (real && real !== canonical && isWithin(real, canonical)) {
      const name = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
      return { root: canonical, worktree: false, lock: path.join(locks, `work-${name}.lock`), compared: new Set(), changes: 0 };
    }
  }
  throw new Error('workRoot is neither a Git worktree of ROOT nor under KIMONO_WORK_ROOTS');
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

const absent = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

/** Tells whether a relative path goes through a symbolic link of `root`; each step is looked at once per instance. */
function linkProbe(root: string): (file: string) => Promise<boolean> {
  const steps = new Map<string, Promise<boolean>>();
  const linked = (file: string): Promise<boolean> => {
    if (file === '.') return Promise.resolve(false);
    let step = steps.get(file);
    if (!step) {
      step = linked(path.posix.dirname(file)).then(above => above
        || lstat(path.join(root, file)).then(info => info.isSymbolicLink(), () => false));
      steps.set(file, step);
    }
    return step;
  };
  return linked;
}

/** Text of a file, decoded as every Kimono read is; null when there is none to read. */
const read = (file: string) => readFile(file).then(decodeText, () => null);

/** Text of a worktree file as the view shows it: a file reached through a symbolic link is not part of the worktree. */
export async function workText(root: string, file: string, linked = linkProbe(root)): Promise<string | null> {
  return await linked(file) ? null : read(path.join(root, file));
}

/** Files that may differ between ROOT and a worktree of the same repository: commits, staged, unstaged and untracked on both sides. */
async function gitChanges(root: string, work: string): Promise<string[]> {
  const list = async (cwd: string, ...args: string[]) => (await git(cwd, args)).split('\0').filter(Boolean);
  const names = ['diff', '--name-only', '--no-renames', '--relative', '-z'];
  const untracked = ['ls-files', '--others', '--exclude-standard', '-z'];
  const head = (await git(root, ['rev-parse', 'HEAD'])).trim();
  return (await Promise.all([list(work, ...names, head), list(work, ...untracked), list(root, ...names, 'HEAD'), list(root, ...untracked)])).flat();
}

/**
 * Differences between ROOT and the worktree, limited to `candidate` files (indexable by ROOT rules).
 * Git worktree: the files Git lists, in ROOT and in each `nested` repository that has its own worktree there; other
 * roots: every indexed entry. The `compared` paths come on top.
 */
export async function workDifferences(root: string, work: WorkTarget, entries: string[],
  candidate: (file: string) => boolean, nested: string[] = []): Promise<WorkView> {
  const changed = new Set<string>(work.compared);
  let method: WorkView['method'] = work.worktree ? 'git' : 'compare';
  if (work.worktree) {
    for (const repository of ['', ...nested]) {
      const prefix = repository && `${repository}/`;
      if (repository && !await lstat(path.join(work.root, repository, '.git')).then(() => true, () => false)) continue;
      try { for (const file of await gitChanges(path.join(root, repository), path.join(work.root, repository))) changed.add(prefix + file); }
      catch {
        for (const file of entries) if (file.startsWith(prefix)) changed.add(file);
        if (!repository) method = 'compare';
      }
    }
  } else for (const file of entries) changed.add(file);
  const known = new Set(entries);
  const linked = linkProbe(work.root);
  const changes = new Map<string, string | null>();
  for (const file of [...changed].sort()) {
    if (!known.has(file) && !candidate(file)) continue;
    const [mine, theirs] = await Promise.all([read(path.join(root, file)), workText(work.root, file, linked)]);
    if (known.has(file) ? mine === theirs : theirs === null) continue;
    changes.set(file, theirs);
  }
  const basis = createHash('sha256');
  for (const [file, content] of changes) basis.update(JSON.stringify([file, content]));
  return { root: work.root, changes, basis: basis.digest('hex'), method };
}

const queues = new Map<string, Promise<void>>();

/** End of the tasks already waiting on a work root. */
export const workIdle = (work: WorkTarget): Promise<void> => queues.get(work.lock) ?? Promise.resolve();

/** Runs one task at a time on a work root, for all the sessions of this server (queue) and the other servers (lock file). */
export async function exclusiveWork<T>(work: WorkTarget, task: () => Promise<T>): Promise<T> {
  const action = workIdle(work).then(async () => {
    if (!work.worktree) await mkdir(path.dirname(work.lock), { recursive: true, mode: 0o700 });
    const release = await lockWork(work.lock);
    try { return await task(); } finally { await release(); }
  });
  const tail = action.then(() => undefined, () => undefined);
  queues.set(work.lock, tail);
  try { return await action; } finally { if (queues.get(work.lock) === tail) queues.delete(work.lock); }
}

const LOCK_WAIT_MS = 30_000;
/** A held lock is touched well within this delay; past it, its owner is gone, even on a host whose processes cannot be asked. */
const LOCK_STALE_MS = 20_000;

async function lockWork(file: string): Promise<() => Promise<void>> {
  const mine = JSON.stringify({ pid: process.pid, host: hostname(), token: randomUUID() });
  const until = Date.now() + LOCK_WAIT_MS;
  for (let delay = 2; ; delay = Math.min(50, delay * 2)) {
    try {
      const lock = await open(file, 'wx', 0o600);
      try { await lock.writeFile(mine); } finally { await lock.close(); }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (await reclaim(file)) continue;
    if (Date.now() > until) throw new Error('Another Kimono server is writing in this worktree; nothing was written, retry');
    await new Promise(resolve => setTimeout(resolve, delay + Math.random() * delay));
  }
  const beat = setInterval(() => { const now = new Date(); void utimes(file, now, now).catch(() => undefined); }, LOCK_STALE_MS / 4);
  beat.unref();
  return async () => {
    clearInterval(beat);
    if (await readFile(file, 'utf8').catch(() => '') === mine) await rm(file, { force: true });
  };
}

/** Moves away the lock of a dead owner. Our own process id is one too: this process queues its tasks, a restarted container keeps its ids. */
async function reclaim(file: string): Promise<boolean> {
  const seen = await readFile(file, 'utf8').catch(() => undefined);
  const info = await stat(file).catch(() => undefined);
  if (seen === undefined || !info) return true;
  let owner: { pid?: unknown; host?: unknown } | undefined;
  try { owner = JSON.parse(seen) ?? undefined; } catch { /* its owner is writing it */ }
  const dead = owner?.host === hostname() && (owner.pid === process.pid || !processAlive(owner.pid));
  if (!dead && Date.now() - info.mtimeMs < LOCK_STALE_MS) return false;
  const aside = `${file}.${randomUUID()}`;
  try { await rename(file, aside); } catch (error) { if (absent(error)) return true; throw error; }
  // Another server reclaimed it first and holds it now: give it back.
  if (await readFile(aside, 'utf8').catch(() => seen) !== seen) { await rename(aside, file); return false; }
  await rm(aside, { force: true });
  return true;
}

/**
 * One change written through a work session: UTF-8 content or null to delete. `base` = SHA-256 given by the read (null:
 * the file must not exist); only a new file may omit it.
 */
export interface WorkChange { path: string; content: string | null; base?: string | null }
/** A change that was not made, and why. `current: null`: the file it was read from does not exist any more. */
export interface WorkConflict { path: string; error: string; current?: null }

/** Fingerprint of a text as Kimono reads it: the one a session read returns and a session write compares. */
export const contentFingerprint = (text: string) => createHash('sha256').update(text).digest('hex');

/** Refuses paths outside the worktree, Git internals and secrets; returns the normalized relative path. */
export function workPath(file: unknown): string {
  if (typeof file !== 'string' || !file || file.includes('\0') || path.isAbsolute(file)) throw new Error('change path must be relative');
  const normal = path.posix.normalize(file.replaceAll('\\', '/')).replace(/\/$/, '');
  // As a disk may read them: without regard to case, nor to the dots and spaces that end a name.
  const parts = normal.split('/').map(part => part.toLowerCase().replace(/[. ]+$/, ''));
  if (parts.some(part => !part || part === '.git' || /^\.env(\.|$)/.test(part) && part !== '.env.example')) throw new Error(`change path refused: ${file}`);
  return normal;
}

/** Bytes of a text in the encoding, and with the byte order mark, of the file it replaces; UTF-8 for a new one. */
function encodeLike(text: string, previous?: Buffer): Buffer {
  let name = 'UTF-8';
  let expected = text;
  let bytes: Buffer | undefined;
  const mark = previous?.subarray(0, 2).toString('hex');
  if (mark === 'fffe' || mark === 'feff') {
    name = 'UTF-16';
    expected = text.replace(/^\ufeff/, '');
    bytes = Buffer.from(`\ufeff${expected}`, 'utf16le');
    if (mark === 'feff') bytes.swap16();
  } else if (previous && !isUtf8(previous)) {
    name = 'Windows-1252';
    const codes = windows1252();
    if ([...text].every(character => codes.has(character))) bytes = Buffer.from(Array.from(text, character => codes.get(character)!));
  } else {
    if (previous?.subarray(0, 3).toString('hex') === 'efbbbf' && !text.startsWith('\ufeff')) expected = `\ufeff${text}`;
    bytes = Buffer.from(expected);
  }
  if (bytes && decodeText(bytes) === expected) return bytes;
  const stranger = name === 'Windows-1252' ? [...text].find(character => !windows1252().has(character)) : undefined;
  throw new Error(`the file is in ${name}, which cannot hold this text${stranger ? ` (${JSON.stringify(stranger)})` : ''}: `
    + 'change it, or delete the file and create it again in UTF-8');
}
let codes1252: Map<string, number> | undefined;
const windows1252 = () => codes1252 ??= new Map(Array.from(decodeText(Buffer.from(Array.from({ length: 256 }, (_, code) => code))), (character, code) => [character, code]));

/** Name of a temporary file, hidden from the index by its extension and from checkpoints by {@link TEMPORARY}. */
const temporaryName = () => `.kimono-${randomUUID()}.tmp`;
const TEMPORARY = '**/.kimono-*.tmp';

/**
 * Applies changes to the worktree, file by file, with optimistic concurrency: a change whose `base` is not the
 * fingerprint of the current text is not made. A malformed batch throws before the first write; then each change is
 * either written or reported in `conflicts`. Callers hold {@link exclusiveWork}.
 */
export async function writeWork(root: string, changes: WorkChange[]): Promise<{ written: { path: string; sha256: string | null }[]; conflicts: WorkConflict[] }> {
  const checked = changes.map(change => {
    if (!change || typeof change !== 'object') throw new Error('each change must be an object {path, content, base}');
    const file = workPath(change.path);
    if (change.content !== null && typeof change.content !== 'string') throw new Error(`change content must be a string or null: ${file}`);
    if (change.base != null && typeof change.base !== 'string') throw new Error(`change base must be a sha256 or null: ${file}`);
    return { ...change, path: file };
  });
  const written: { path: string; sha256: string | null }[] = [];
  const conflicts: WorkConflict[] = [];
  for (const change of checked) {
    try {
      const result = await writeOne(root, change);
      if ('error' in result) conflicts.push(result); else written.push(result);
    } catch (error) { conflicts.push({ path: change.path, error: error instanceof Error ? error.message : String(error) }); }
  }
  return { written, conflicts };
}

async function writeOne(root: string, change: WorkChange): Promise<{ path: string; sha256: string | null } | WorkConflict> {
  if (await linkProbe(root)(change.path)) throw new Error('the path goes through a symbolic link; write the file it leads to');
  let target = path.join(root, change.path);
  const state = () => lstat(target, { bigint: true }).catch(error => { if (absent(error)) return undefined; throw error; });
  const found = await state();
  if (found) {
    // The name on disk, so that an edit under another case does not rename the file.
    const real = await realpath(target);
    if (real.normalize() !== target.normalize()) target = real;
  }
  const file = path.relative(root, target).split(path.sep).join('/');
  const exists = { path: file, error: 'base is required, the file exists: read it, then send the sha256 of that read' };
  const changed = { path: file, error: 'the file changed since that read: read it again, then send its new sha256' };
  const previous = found && await readFile(target);
  if (previous) {
    if (change.base == null) return exists;
    if (change.base !== contentFingerprint(decodeText(previous))) return changed;
  } else if (change.base != null) return { path: file, current: null, error: 'the file does not exist any more: leave base out to create it' };
  // Another program does not take the lock: look again just before the file is replaced.
  const untouched = async () => { const now = await state(); return now?.ino === found?.ino && now?.size === found?.size && now?.mtimeNs === found?.mtimeNs; };

  if (change.content === null) {
    if (!await untouched()) return changed;
    await rm(target, { force: true });
    return { path: file, sha256: null };
  }
  const bytes = encodeLike(change.content, previous);
  const sha256 = contentFingerprint(decodeText(bytes));
  if (!found) {
    await mkdir(path.dirname(target), { recursive: true });
    try { await writeFile(target, bytes, { flag: 'wx' }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return exists;
      await rm(target, { force: true });
      throw error;
    }
    return { path: file, sha256 };
  }
  await access(target, constants.W_OK);
  const pending = path.join(path.dirname(target), temporaryName());
  try {
    await writeFile(pending, bytes, { flag: 'wx' });
    await chmod(pending, Number(found.mode & 0o7777n));
    if (!await untouched()) return changed;
    await rename(pending, target);
  } finally { await rm(pending, { force: true }); }
  return { path: file, sha256 };
}

/** Commits the worktree state as one complete step of an agent (local only, never pushed). */
export async function checkpointWork(root: string, agent: string, message: string): Promise<{ commit: string | null }> {
  await git(root, ['add', '-A', '--', ':(top)', `:(top,exclude,glob)${TEMPORARY}`]);
  try { await git(root, ['diff', '--cached', '--quiet']); return { commit: null }; } catch { /* staged changes */ }
  const name = agent.replace(/[^\w .:-]/g, '').slice(0, 64) || 'agent';
  await git(root, ['-c', `user.name=${name}`, '-c', 'user.email=agent@kimono.local', 'commit', '--quiet', '--no-verify', '-m', message.slice(0, 2000) || `${name}: step`]);
  return { commit: (await git(root, ['rev-parse', 'HEAD'])).trim() };
}

/** Files left uncommitted in a worktree (lease close journal); [] outside Git. Never commits. */
export async function uncommittedWork(root: string): Promise<string[]> {
  try {
    return (await git(root, ['status', '--porcelain', '--no-renames', '-z'])).split('\0').filter(Boolean).map(line => line.slice(3)).slice(0, 500);
  } catch { return []; }
}
