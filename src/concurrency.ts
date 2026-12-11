import { availableParallelism } from 'node:os';

/**
 * Concurrency pools shared by every caller of one Kimono instance (agents, users, sub-agents of a bound session).
 * Each pool is configured by an environment variable read when the pool is used, with a bounded default.
 */

/** Counting semaphore: at most `limit` holders at once, FIFO among waiters. */
export class Semaphore {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Semaphore limit must be a positive integer');
  }

  /** Holders right now (tests and diagnostics). */
  get inUse(): number { return this.active; }

  /** Callers waiting for a slot. */
  get queued(): number { return this.waiting.length; }

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire();
    try { return await task(); }
    finally { this.release(); }
  }

  private acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise(resolve => this.waiting.push(() => { this.active++; resolve(); }));
  }

  private release(): void {
    this.active--;
    this.waiting.shift()?.();
  }
}

/**
 * Readers share the lock, a writer holds it alone. Waiters are served in arrival order, so a writer is never
 * starved by a stream of readers and a reader that arrives after a writer sees the writer's result.
 */
export class ReadWriteLock {
  private readers = 0;
  private writer = false;
  private readonly waiting: Array<{ write: boolean; grant(): void }> = [];

  read<T>(task: () => Promise<T>): Promise<T> { return this.hold(false, task); }

  write<T>(task: () => Promise<T>): Promise<T> { return this.hold(true, task); }

  private async hold<T>(write: boolean, task: () => Promise<T>): Promise<T> {
    await new Promise<void>(grant => {
      this.waiting.push({ write, grant });
      this.pump();
    });
    try { return await task(); }
    finally {
      if (write) this.writer = false; else this.readers--;
      this.pump();
    }
  }

  private pump(): void {
    while (this.waiting.length && !this.writer) {
      const next = this.waiting[0]!;
      if (next.write) {
        if (this.readers) return;
        this.writer = true;
      } else this.readers++;
      this.waiting.shift();
      next.grant();
    }
  }
}

/** Maps `items` with at most `limit` calls in flight; results keep the input order. */
export async function mapBounded<T, R>(items: readonly T[], limit: number, task: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return results;
}

/** A bounded integer setting: unset, empty or `auto` gives the default. */
export function poolSetting(name: string, fallback: number, maximum: number, environment: NodeJS.ProcessEnv = process.env): number {
  const value = environment[name]?.trim();
  if (!value || value === 'auto') return Math.min(fallback, maximum);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new Error(`${name} must be auto or an integer between 1 and ${maximum}`);
  }
  return parsed;
}

/** Concurrent `aikido_search` queries of one `queries: [...]` batch (`KIMONO_SEARCH_BATCH_CONCURRENCY`, default 4). */
export function searchBatchConcurrency(): number {
  return poolSetting('KIMONO_SEARCH_BATCH_CONCURRENCY', 4, 20);
}

/** Graph neighbour lookups in flight for `expand=graph` (`KIMONO_EXPAND_CONCURRENCY`, default 8). */
export function expandConcurrency(): number {
  return poolSetting('KIMONO_EXPAND_CONCURRENCY', 8, 64);
}

const grepPools = new Map<number, Semaphore>();

/**
 * The pool of `fgr` processes of this instance (`KIMONO_GREP_CONCURRENCY`, default: the number of CPUs, at least 2).
 * Every search, batch and snapshot shares it, so parallel agents cannot fork an unbounded number of processes.
 */
export function grepPool(): Semaphore {
  const limit = poolSetting('KIMONO_GREP_CONCURRENCY', Math.max(2, availableParallelism()), 256);
  let pool = grepPools.get(limit);
  if (!pool) {
    pool = new Semaphore(limit);
    grepPools.set(limit, pool);
  }
  return pool;
}
