import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { registerChild } from './process.js';
import { rerankModel, rerankModelDirectory, rerankModelInstalled, type RerankCatalogueModel } from './embedding-models.js';

/**
 * D2 — optional cross-encoder reranker (code-graph plan, section 5.2). Off unless asked for: the `rerank` search
 * option, or KIMONO_SEMANTIC_RERANK=true for every search. It reorders only the first candidates of the D0 ranking,
 * with passages cut to a few tokens, inside a time budget. Whatever happens (model not installed, error, budget
 * exceeded), the search keeps the D0 order and says why in `metadata.rerank`; a search never fails because of it.
 */
export const RERANK_MAX_CANDIDATES = 20;
export const RERANK_DEFAULT_TOKENS = 128;
export const RERANK_MAX_TOKENS = 256;
export const RERANK_DEFAULT_BUDGET_MS = 2500;
/** RRF constant of the D0 rank / cross-encoder rank fusion of the pool. */
export const RERANK_FUSION_K = 10;

export interface RerankSettings {
  enabled: boolean; model: RerankCatalogueModel; candidates: number; tokens: number; budgetMs: number;
}

const integer = (value: string | undefined, fallback: number, min: number, max: number, name: string): number => {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new Error(`${name} must be an integer ${min}-${max}.`);
  return parsed;
};

/**
 * KIMONO_SEMANTIC_RERANK: `true` (or the policy name `rerank`) turns the reranker on for every search; `false` or
 * unset leaves it off. `option`, when given (the search's own `rerank` flag), wins over the variable.
 * KIMONO_SEMANTIC_RERANK_CANDIDATES (1-20, default 20), KIMONO_SEMANTIC_RERANK_TOKENS (16-256, default 128) and
 * KIMONO_SEMANTIC_RERANK_BUDGET_MS (50-60000, default 2500) tune the guards.
 */
export function rerankSettings(environment: NodeJS.ProcessEnv = process.env, option?: boolean): RerankSettings {
  const value = (environment.KIMONO_SEMANTIC_RERANK ?? '').trim().toLowerCase();
  if (!['', 'true', 'false', 'rerank', 'on', 'off', '1', '0'].includes(value)) {
    throw new Error('KIMONO_SEMANTIC_RERANK must be true, false or rerank.');
  }
  return {
    enabled: option ?? ['true', 'rerank', 'on', '1'].includes(value),
    model: rerankModel('rerank'),
    candidates: integer(environment.KIMONO_SEMANTIC_RERANK_CANDIDATES, RERANK_MAX_CANDIDATES, 1, RERANK_MAX_CANDIDATES,
      'KIMONO_SEMANTIC_RERANK_CANDIDATES'),
    tokens: integer(environment.KIMONO_SEMANTIC_RERANK_TOKENS, RERANK_DEFAULT_TOKENS, 16, RERANK_MAX_TOKENS,
      'KIMONO_SEMANTIC_RERANK_TOKENS'),
    budgetMs: integer(environment.KIMONO_SEMANTIC_RERANK_BUDGET_MS, RERANK_DEFAULT_BUDGET_MS, 50, 60_000,
      'KIMONO_SEMANTIC_RERANK_BUDGET_MS'),
  };
}

/** What happened to the reranker for one search (`metadata.rerank`). */
export interface RerankOutcome {
  status: 'applied' | 'model-missing' | 'timeout' | 'busy' | 'error' | 'skipped';
  model: string; candidates: number; tokens: number; budgetMs: number; ms: number;
  /** Rank (1-based) in the D0 order of the passage now first. */
  firstFromRank?: number;
  error?: string; install?: string;
}

/** Scores passages against a query; rejects on error. `signal` fires when the budget is exhausted. */
export type RerankScorer = (directory: string, query: string, passages: string[], tokens: number, signal: AbortSignal) => Promise<number[]>;

export interface Rerankable { path: string; line: number; excerpt: string; score: number; scoreDetails?: object }

/** Text sent for one passage: its path (a strong signal for code) then its excerpt; the binary cuts it to `tokens`. */
export const rerankPassage = (hit: Pick<Rerankable, 'path' | 'excerpt'>): string => `${hit.path}\n${hit.excerpt}`.slice(0, 4096);

const round = (value: number) => Math.round(value * 10000) / 10000;

/**
 * Reorders the first `settings.candidates` hits (already in D0 order) by the fusion of their D0 rank and their
 * cross-encoder rank; the others keep their place after them. On any failure the hits are returned unchanged.
 */
export async function rerankHits<T extends Rerankable>(root: string, query: string, hits: readonly T[], settings: RerankSettings,
  scorer: RerankScorer = workerScorer): Promise<{ results: T[]; outcome: RerankOutcome }> {
  const started = performance.now();
  const pool = hits.slice(0, settings.candidates);
  const outcome = (status: RerankOutcome['status'], extra: Partial<RerankOutcome> = {}): RerankOutcome => ({
    status, model: `${settings.model.id}@${settings.model.revision}`, candidates: pool.length, tokens: settings.tokens,
    budgetMs: settings.budgetMs, ms: round(performance.now() - started), ...extra });
  if (pool.length < 2) return { results: [...hits], outcome: outcome('skipped') };
  try {
    if (!await rerankModelInstalled(root, settings.model.id)) {
      return { results: [...hits], outcome: outcome('model-missing', {
        install: `aikido_models install model=${settings.model.id} confirmed=true (${settings.model.license}, ${settings.model.card})` }) };
    }
  } catch (error) {
    return { results: [...hits], outcome: outcome('error', { error: message(error) }) };
  }
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => { controller.abort(); resolve('timeout'); }, Math.max(0, settings.budgetMs - (performance.now() - started)));
  });
  try {
    const scored = await Promise.race([
      scorer(rerankModelDirectory(root, settings.model.id), query, pool.map(rerankPassage), settings.tokens, controller.signal),
      expired,
    ]);
    if (scored === 'timeout') return { results: [...hits], outcome: outcome('timeout') };
    if (scored.length !== pool.length || scored.some(value => !Number.isFinite(value))) throw new Error('Reranker returned invalid scores.');
    const byCe = pool.map((_, index) => index).sort((a, b) => scored[b]! - scored[a]! || a - b);
    const ceRank = new Map(byCe.map((index, rank) => [index, rank + 1]));
    // The cross-encoder alone reordered code worse than D0 (K9 benchmark: hit@1 17 -> 10 of 28 in semantic mode):
    // its rank is fused with the D0 rank instead, 1 / (10 + rank) each, ties kept in D0 order.
    const order = pool.map((hit, index) => ({ hit, index, ce: scored[index]!,
      score: 1 / (RERANK_FUSION_K + index + 1) + 1 / (RERANK_FUSION_K + ceRank.get(index)!) }))
      .sort((a, b) => b.score - a.score || a.index - b.index);
    const reranked = order.map(({ hit, index, ce, score }) => ({ ...hit, score: round(score),
      scoreDetails: { ...(hit.scoreDetails ?? {}), rerank: round(ce), rerankRank: ceRank.get(index)!, d0: hit.score, d0Rank: index + 1 } }));
    return { results: [...reranked, ...hits.slice(pool.length)], outcome: outcome('applied', { firstFromRank: order[0]!.index + 1 }) };
  } catch (error) {
    const text = message(error);
    return { results: [...hits], outcome: outcome(text === BUSY ? 'busy' : 'error', text === BUSY ? {} : { error: text }) };
  } finally {
    clearTimeout(timer);
  }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500);
const BUSY = 'Reranker queue is full.';

// ---- the native process: `kimono-semantic --rerank <model directory>`, one JSON line per request ----

const MAX_QUEUED = 4;
const MAX_LINE_BYTES = 1024 * 1024;
const workers = new Map<string, RerankWorker>();

class RerankWorker {
  private child?: ChildProcessWithoutNullStreams;
  private buffer = '';
  private stderr = '';
  private readonly waiting = new Map<string, { resolve(scores: number[]): void; reject(error: Error): void }>();
  private chain: Promise<unknown> = Promise.resolve();
  private queued = 0;

  constructor(private readonly binary: string, private readonly directory: string, private readonly environment: NodeJS.ProcessEnv) {}

  /** Requests run one at a time; an aborted one is still answered by the process and then ignored. */
  score(query: string, passages: string[], tokens: number, signal: AbortSignal): Promise<number[]> {
    if (this.queued >= MAX_QUEUED) return Promise.reject(new Error(BUSY));
    this.queued += 1;
    const run = this.chain.then(() => signal.aborted ? Promise.reject(new Error('Reranker budget exceeded before start.'))
      : this.send(query, passages, tokens));
    this.chain = run.catch(() => undefined).finally(() => { this.queued -= 1; });
    return run;
  }

  private send(query: string, passages: string[], tokens: number): Promise<number[]> {
    const child = this.ensure();
    const id = randomUUID();
    return new Promise<number[]>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ version: 1, id, query, passages, maxTokens: tokens })}\n`);
    });
  }

  private ensure(): ChildProcessWithoutNullStreams {
    if (this.child && !this.child.killed && this.child.exitCode === null) return this.child;
    const child = spawn(this.binary, ['--rerank', this.directory], { env: { ...this.environment, GIT_TERMINAL_PROMPT: '0' },
      stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    this.buffer = '';
    this.stderr = '';
    registerChild(child);
    // Never keeps the server alive: on exit stdin closes and the process ends at end of input.
    child.unref();
    for (const stream of [child.stdin, child.stdout, child.stderr]) (stream as unknown as { unref?: () => void }).unref?.();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.read(chunk));
    child.stderr.on('data', (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-8192); });
    child.stdin.on('error', () => undefined);
    const fail = (error: Error) => {
      if (this.child === child) this.child = undefined;
      for (const pending of this.waiting.values()) pending.reject(error);
      this.waiting.clear();
    };
    child.once('error', fail);
    child.once('close', code => fail(new Error(`Reranker exited with ${code}${this.stderr ? `: ${this.stderr.trim()}` : ''}`)));
    return child;
  }

  private read(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE_BYTES) { this.child?.kill('SIGKILL'); return; }
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      let value: { id?: unknown; ok?: unknown; scores?: unknown; error?: unknown };
      try { value = JSON.parse(line); } catch { continue; }
      const pending = typeof value.id === 'string' ? this.waiting.get(value.id) : undefined;
      if (!pending) continue;
      this.waiting.delete(value.id as string);
      if (value.ok === true && Array.isArray(value.scores) && value.scores.every(score => typeof score === 'number')) {
        pending.resolve(value.scores as number[]);
      } else pending.reject(new Error(typeof value.error === 'string' ? value.error : 'Reranker request failed.'));
    }
  }

  close(): void {
    this.child?.stdin.end();
    this.child = undefined;
  }
}

/** Default scorer: one persistent process per model directory, started on first use. */
export const workerScorer: RerankScorer = (directory, query, passages, tokens, signal) => {
  const binary = process.env.KIMONO_SEMANTIC_BIN ?? 'kimono-semantic';
  const key = JSON.stringify([binary, directory, process.env.ORT_DYLIB_PATH, process.env.KIMONO_SEMANTIC_RERANK_DEVICE]);
  let worker = workers.get(key);
  if (!worker) workers.set(key, worker = new RerankWorker(binary, directory, process.env));
  return worker.score(query, passages, tokens, signal);
};

export function shutdownRerankWorkers(): void {
  for (const worker of workers.values()) worker.close();
  workers.clear();
}
