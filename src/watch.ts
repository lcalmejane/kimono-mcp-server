import { watch, type FSWatcher } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { unwatchedPath } from './graph/rules.js';

/**
 * Optional file watcher (KIMONO_WATCH=true; off by default on the server, on by default in the VS Code extension).
 * It only reports which ROOT-relative files changed, batched; the caller re-reads those files alone (code graph
 * `apply`, index update). Node's `fs.watch` (recursive), no dependency. Hidden, secret and temporary paths and
 * build/dependency folders are never reported.
 */

export interface WatchChange { path: string; deleted: boolean }

export interface WatchOptions {
  root: string;
  onChange(changes: WatchChange[]): void | Promise<void>;
  onError?(error: unknown): void;
  /** Quiet time before a batch is delivered (default 300 ms). */
  debounceMs?: number;
  /** Overrides KIMONO_WATCH. */
  enabled?: boolean;
  /** Extra filter on ROOT-relative paths (true = report). */
  filter?(file: string): boolean;
}

export interface Watcher { close(): void; flush(): Promise<void> }

/** Folders whose churn is never worth a graph update (Kimono never indexes them). */
const noisyDirectories = new Set(['node_modules', 'dist', 'build', 'coverage', 'target', '__pycache__', 'temp']);

export function watchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.KIMONO_WATCH;
  if (value === undefined || value === '' || value === 'false') return false;
  if (value === 'true') return true;
  throw new Error('KIMONO_WATCH must be true or false');
}

/** True when a ROOT-relative path may be reported. */
export function watchable(file: string): boolean {
  return !!file && !unwatchedPath(file) && !file.split('/').some(segment => noisyDirectories.has(segment));
}

/** Starts the watcher, or returns undefined when watching is disabled. */
export function startWatch(options: WatchOptions): Watcher | undefined {
  if (!(options.enabled ?? watchEnabled())) return undefined;
  const root = path.resolve(options.root);
  const delay = Math.max(0, options.debounceMs ?? 300);
  const pending = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let delivering: Promise<void> = Promise.resolve();

  const deliver = async () => {
    timer = undefined;
    if (!pending.size) return;
    const files = [...pending].sort();
    pending.clear();
    const changes = await Promise.all(files.map(async file => ({
      path: file, deleted: !(await stat(path.join(root, file)).then(info => info.isFile() || info.isDirectory(), () => false)),
    })));
    if (!closed) await options.onChange(changes);
  };
  const flush = () => {
    if (timer) clearTimeout(timer);
    delivering = delivering.then(deliver).catch(error => options.onError?.(error));
    return delivering;
  };

  let watcher: FSWatcher;
  try {
    watcher = watch(root, { recursive: true, persistent: false }, (_event, name) => {
      if (closed || !name) return;
      const file = name.toString().split(path.sep).join('/');
      if (!watchable(file) || (options.filter && !options.filter(file))) return;
      pending.add(file);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { void flush(); }, delay);
    });
  } catch (error) {
    options.onError?.(error);
    return undefined;
  }
  watcher.on('error', error => { options.onError?.(error); });
  return {
    close() { closed = true; if (timer) clearTimeout(timer); watcher.close(); },
    flush,
  };
}
