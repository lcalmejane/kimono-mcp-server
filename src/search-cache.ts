import type { AikidoKnowledgeBase, SearchMatch } from './knowledge.js';

export interface SearchResult {
  results: Array<SearchMatch & { score?: number }>;
  metadata: Record<string, unknown>;
}

export class SearchCache {
  private readonly entries = new Map<string, { promise: Promise<SearchResult>; bytes: number }>();
  private bytes = 0;
  private closed = false;

  constructor(private readonly maxEntries = 128, private readonly maxBytes = 8 * 1024 * 1024) {}

  async search(key: string, compute: () => Promise<SearchResult>): Promise<SearchResult> {
    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.entries.set(key, existing);
      return structuredClone(await existing.promise);
    }
    this.evict(Buffer.byteLength(key));
    if (this.closed || this.entries.size >= this.maxEntries || this.bytes + Buffer.byteLength(key) > this.maxBytes) {
      return compute();
    }
    const entry = { promise: Promise.resolve().then(compute), bytes: Buffer.byteLength(key) };
    this.entries.set(key, entry);
    this.bytes += entry.bytes;
    try {
      const result = await entry.promise;
      if (this.closed || this.entries.get(key) !== entry) return result;
      if (result.metadata.status !== undefined && result.metadata.status !== 'ok') {
        this.remove(key);
      } else {
        const bytes = Buffer.byteLength(JSON.stringify(result));
        this.bytes += bytes;
        entry.bytes += bytes;
        this.evict(0);
      }
      return structuredClone(result);
    } catch (error) {
      if (this.entries.get(key) === entry) this.remove(key);
      throw error;
    }
  }

  clear(): void {
    this.closed = true;
    this.entries.clear();
    this.bytes = 0;
  }

  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (entry) {
      this.bytes -= entry.bytes;
      this.entries.delete(key);
    }
  }

  private evict(reserve: number): void {
    for (const [key, entry] of this.entries) {
      if (this.bytes + reserve <= this.maxBytes && (reserve === 0 || this.entries.size < this.maxEntries)) break;
      // Pending computations are kept for single-flight deduplication.
      if (entry.bytes > Buffer.byteLength(key)) this.remove(key);
    }
  }
}

const caches = new WeakMap<AikidoKnowledgeBase, SearchCache>();

export function searchCacheFor(knowledge: AikidoKnowledgeBase): SearchCache {
  let cache = caches.get(knowledge);
  if (!cache) {
    cache = new SearchCache();
    caches.set(knowledge, cache);
  }
  return cache;
}

export function clearSearchCache(knowledge: AikidoKnowledgeBase): void {
  caches.get(knowledge)?.clear();
  caches.delete(knowledge);
}

/** A query embedding: the vector and the model identifier the native engine checks before a vector search. */
export interface QueryVector { model: string; vector: number[] }

/**
 * LRU of query embeddings, shared by every snapshot of the process: the same query on another snapshot (or after the
 * per-snapshot search cache was dropped) skips the embedding. Keyed by model and exact text; a vector is only reused
 * for the model that produced it, and the native engine refuses any other model identifier.
 */
export class QueryVectorCache {
  private readonly entries = new Map<string, Promise<QueryVector>>();

  constructor(private readonly maxEntries = 256) {}

  get size(): number { return this.entries.size; }

  /** The cached vector of (model, text), or the one `compute` returns; concurrent identical requests share one call. */
  async get(model: string, text: string, compute: () => Promise<QueryVector>): Promise<QueryVector> {
    const key = JSON.stringify([model, text]);
    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.entries.set(key, existing);
      return existing;
    }
    const pending = compute();
    this.entries.set(key, pending);
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
    try {
      return await pending;
    } catch (error) {
      if (this.entries.get(key) === pending) this.entries.delete(key);
      throw error;
    }
  }

  /**
   * Caches the vectors of `texts` for `model`, computing the missing ones with ONE `computeMany` call (one native
   * request for a search batch). Concurrent `get` calls for these texts wait for that call. A failed batch is
   * forgotten, so each query can still embed itself.
   */
  async prime(model: string, texts: string[], computeMany: (texts: string[]) => Promise<QueryVector[]>): Promise<void> {
    const missing = [...new Set(texts)].filter(text => !this.entries.has(JSON.stringify([model, text])));
    if (!missing.length) return;
    const batch = computeMany(missing).then(vectors => {
      if (vectors.length !== missing.length) throw new Error('Query embedding batch returned the wrong number of vectors');
      return vectors;
    });
    const pending = missing.map((text, index) => {
      const key = JSON.stringify([model, text]);
      const vector = batch.then(vectors => vectors[index]!);
      this.entries.set(key, vector);
      vector.catch(() => { if (this.entries.get(key) === vector) this.entries.delete(key); });
      return vector;
    });
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
    await Promise.all(pending);
  }

  /** Forgets a vector the engine refused (model changed under the same name). */
  delete(model: string, text: string): void { this.entries.delete(JSON.stringify([model, text])); }

  clear(): void { this.entries.clear(); }
}

/** Process-wide query vector cache (across snapshots and corpora: the key holds the model). */
export const queryVectors = new QueryVectorCache();
