import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { registerChild } from './process.js';

interface WorkerResponse {
  version: 1;
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

/**
 * Lanes of one worker process. Queries (search, stats, embed, info, profile) run several at once and never wait
 * behind maintenance (update, rebuild, compact, analyze), which runs one request at a time.
 */
export type SemanticLane = 'query' | 'maintenance';

interface PendingRequest {
  id: string;
  lane: SemanticLane | 'control';
  resolve(value: unknown): void;
  reject(error: Error): void;
  onStderr?: (chunk: string) => void;
  timer: NodeJS.Timeout;
  /** Set when the caller gave up (cancelled): the reply is awaited only to free the slot. */
  abandoned: boolean;
  release(): void;
}

class LaneSlots {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  /** Requests accepted on this lane: waiting for a slot or running. */
  size = 0;

  constructor(readonly limit: number) {}

  /** Resolves with a release function once a slot is free; FIFO among waiters. */
  acquire(signal?: AbortSignal): Promise<() => void> {
    const take = () => {
      this.active++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.active--;
        this.waiting.shift()?.();
      };
    };
    if (this.active < this.limit) return Promise.resolve(take());
    return new Promise((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener('abort', abort);
        resolve(take());
      };
      const abort = () => {
        const index = this.waiting.indexOf(grant);
        if (index >= 0) this.waiting.splice(index, 1);
        reject(abortReason(signal!));
      };
      this.waiting.push(grant);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }
}

export interface SemanticWorkerStatus {
  phase: 'starting' | 'ready' | 'error' | 'restarting' | 'stopped' | 'disabled';
  pid?: number;
  error?: string;
}

/** Pool settings shared with the native worker (same variables, same defaults). */
export interface SemanticWorkerLimits {
  /** Query requests in flight at once (`KIMONO_SEMANTIC_QUERY_CONCURRENCY`, default 4, 1–64). */
  queryConcurrency: number;
  /** Requests accepted per lane, waiting or running (`KIMONO_SEMANTIC_QUEUE_LIMIT`, default 64, 1–4096). */
  queueLimit: number;
}

const workers = new Map<string, SemanticWorker>();
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const REQUEST_TAG = 'KIMONO_REQUEST ';

function bounded(environment: NodeJS.ProcessEnv, name: string, fallback: number, maximum: number): number {
  const value = environment[name]?.trim();
  if (!value || value === 'auto') return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new Error(`${name} must be auto or an integer between 1 and ${maximum}`);
  }
  return parsed;
}

export function semanticWorkerLimits(environment: NodeJS.ProcessEnv = process.env): SemanticWorkerLimits {
  return {
    queryConcurrency: bounded(environment, 'KIMONO_SEMANTIC_QUERY_CONCURRENCY', 4, 64),
    queueLimit: bounded(environment, 'KIMONO_SEMANTIC_QUEUE_LIMIT', 64, 4096),
  };
}

/** Lane of a native operation: read-only, short operations are queries. */
export function semanticLane(operation: unknown): SemanticLane {
  return ['search', 'stats', 'embed', 'info', 'profile'].includes(String(operation)) ? 'query' : 'maintenance';
}

function workerKey(model: string, environment: NodeJS.ProcessEnv): string {
  const binary = environment.KIMONO_SEMANTIC_BIN ?? 'kimono-semantic';
  return JSON.stringify([binary, model, ...[
    'ORT_DYLIB_PATH', 'KIMONO_SEMANTIC_DEVICE', 'KIMONO_SEMANTIC_WORKERS',
    'KIMONO_SEMANTIC_THREADS', 'KIMONO_SEMANTIC_BATCH',
    'KIMONO_SEMANTIC_CPU_PERCENT', 'KIMONO_SEMANTIC_MEMORY_PERCENT',
    'KIMONO_SEMANTIC_QUERY_CONCURRENCY', 'KIMONO_SEMANTIC_QUERY_SESSIONS', 'KIMONO_SEMANTIC_QUEUE_LIMIT',
  ].map(name => environment[name])]);
}

export function semanticWorkerEnabled(): boolean {
  return process.env.KIMONO_SEMANTIC_PERSISTENT_WORKER !== 'false';
}

export function semanticWorkerStatus(model: string, environment: NodeJS.ProcessEnv): SemanticWorkerStatus | undefined {
  return workers.get(workerKey(model, environment))?.status();
}

export function semanticWorkerFor(
  model: string,
  cwd: string,
  environment: NodeJS.ProcessEnv,
  onStatus?: (status: SemanticWorkerStatus) => void,
): SemanticWorker {
  const binary = environment.KIMONO_SEMANTIC_BIN ?? 'kimono-semantic';
  const key = workerKey(model, environment);
  let worker = workers.get(key);
  if (!worker) {
    worker = new SemanticWorker(binary, model, cwd, environment);
    workers.set(key, worker);
  }
  if (onStatus) worker.onStatus(onStatus);
  return worker;
}

export async function shutdownSemanticWorkers(): Promise<void> {
  const closing = [...workers.values()];
  workers.clear();
  await Promise.all(closing.map(worker => worker.close()));
}

/**
 * One persistent native process per model. Requests are correlated by id, so several can be in flight; each lane
 * bounds its own concurrency and queue. A cancelled request is cancelled in the native process without stopping it,
 * so the loaded model and the other requests survive.
 */
export class SemanticWorker {
  private child?: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<string, PendingRequest>();
  private stdout = '';
  private stderr = '';
  private stderrLine = '';
  private readonly outstanding = new Set<Promise<unknown>>();
  private lanes?: Record<SemanticLane, LaneSlots>;
  private closing = false;
  private warmed = false;
  private everStarted = false;
  private phase: SemanticWorkerStatus['phase'] = 'stopped';
  private lastError?: string;
  private readonly statusListeners = new Set<(status: SemanticWorkerStatus) => void>();

  get ready(): boolean { return this.warmed && Boolean(this.child && !this.child.killed); }

  status(): SemanticWorkerStatus {
    return {
      phase: this.phase,
      ...(this.child?.pid ? { pid: this.child.pid } : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  onStatus(listener: (status: SemanticWorkerStatus) => void): void {
    this.statusListeners.add(listener);
    listener(this.status());
  }

  private setPhase(phase: SemanticWorkerStatus['phase']): void {
    this.phase = phase;
    const status = this.status();
    for (const listener of this.statusListeners) listener(status);
  }

  constructor(
    private readonly binary: string,
    private readonly model: string,
    private readonly cwd: string,
    private readonly environment: NodeJS.ProcessEnv,
  ) {}

  private slots(): Record<SemanticLane, LaneSlots> {
    if (!this.lanes) {
      const limits = semanticWorkerLimits(this.environment);
      this.lanes = { query: new LaneSlots(limits.queryConcurrency), maintenance: new LaneSlots(1) };
      this.queueLimit = limits.queueLimit;
    }
    return this.lanes;
  }

  private queueLimit = 0;

  /**
   * Sends one request on `lane` (maintenance by default: one at a time, in order). `signal` interrupts this request
   * only: queued, it never starts; running, the native worker is told to cancel it and the caller is released at once.
   */
  request(requestPath: string, timeout: number, onStderr?: (chunk: string) => void, signal?: AbortSignal,
    lane: SemanticLane = 'maintenance'): Promise<unknown> {
    if (this.closing) return Promise.reject(new Error('Semantic worker is shutting down'));
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    let slots: LaneSlots;
    try { slots = this.slots()[lane]; }
    catch (error) { return Promise.reject(error); }
    if (slots.size >= this.queueLimit) {
      return Promise.reject(new Error(`Semantic worker ${lane} queue is full (maximum ${this.queueLimit})`));
    }
    slots.size++;
    const deadline = Date.now() + timeout;
    const result = (async () => {
      const release = await slots.acquire(signal);
      const remaining = deadline - Date.now();
      if (signal?.aborted || remaining <= 0) {
        release();
        if (signal?.aborted) throw abortReason(signal);
        throw new Error('Semantic worker request timed out after waiting in the queue');
      }
      return this.send({ version: 1, id: randomUUID(), operation: 'request', requestPath, priority: lane },
        remaining, lane, release, onStderr, signal);
    })();
    const settled = result.then(() => undefined, () => undefined).finally(() => {
      slots.size--;
      this.outstanding.delete(settled);
    });
    this.outstanding.add(settled);
    return result;
  }

  /** Requests waiting or running on each lane (diagnostics and tests). */
  load(): Record<SemanticLane, number> {
    const slots = this.slots();
    return { query: slots.query.size, maintenance: slots.maintenance.size };
  }

  async close(): Promise<void> {
    if (this.closing) {
      await this.drain();
      return;
    }
    this.closing = true;
    await this.drain();
    const child = this.child;
    if (!child) {
      this.lastError = undefined;
      this.setPhase('stopped');
      return;
    }
    try {
      await this.send({ version: 1, id: randomUUID(), operation: 'shutdown' }, 1000, 'control', () => undefined);
    } catch {
      child.kill('SIGTERM');
    }
    if (this.child === child) {
      const exited = once(child, 'close').then(() => true, () => false);
      if (await Promise.race([exited, delay(1000).then(() => false)])) return;
      child.kill('SIGTERM');
    }
  }

  private async drain(): Promise<void> {
    while (this.outstanding.size) await Promise.all([...this.outstanding]);
  }

  private async send(
    message: { version: 1; id: string; operation: string; requestPath?: string; priority?: SemanticLane; target?: string },
    timeout: number,
    lane: PendingRequest['lane'],
    release: () => void,
    onStderr?: (chunk: string) => void,
    signal?: AbortSignal,
  ): Promise<unknown> {
    let child: ChildProcessWithoutNullStreams;
    try { child = this.ensureChild(); }
    catch (error) { release(); throw error; }
    const result = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(new Error(`Semantic worker request timed out after ${timeout} ms`), true);
      }, timeout);
      timer.unref();
      this.pending.set(message.id, { id: message.id, lane, resolve, reject, onStderr, timer, abandoned: false, release });
    });
    if (signal) {
      const interrupt = () => this.abandon(message.id, abortReason(signal));
      signal.addEventListener('abort', interrupt, { once: true });
      void result.then(() => undefined, () => undefined).finally(() => signal.removeEventListener('abort', interrupt));
      if (signal.aborted) interrupt();
    }
    try {
      if (!child.stdin.write(`${JSON.stringify(message)}\n`)) await once(child.stdin, 'drain');
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)), true);
    }
    return result;
  }

  /** The caller stops waiting now; the native request is cancelled and keeps its slot until it answers. */
  private abandon(id: string, reason: Error): void {
    const entry = this.pending.get(id);
    if (!entry || entry.abandoned) return;
    entry.abandoned = true;
    entry.reject(reason);
    const child = this.child;
    if (!child || child.killed) return;
    const cancel = { version: 1 as const, id: randomUUID(), operation: 'cancel', target: id };
    const timer = setTimeout(() => this.settle(cancel.id), 1000);
    timer.unref();
    // The reply to a cancel message only confirms it: nobody waits for it.
    this.pending.set(cancel.id, { id: cancel.id, lane: 'control', resolve: () => undefined, reject: () => undefined,
      timer, abandoned: true, release: () => undefined });
    try { child.stdin.write(`${JSON.stringify(cancel)}\n`); }
    catch (error) { this.fail(error instanceof Error ? error : new Error(String(error)), true); }
  }

  private settle(id: string): PendingRequest | undefined {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.release();
    return entry;
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child && !this.child.killed) return this.child;
    const phase = this.everStarted ? 'restarting' : 'starting';
    this.lastError = undefined;
    const child = spawn(this.binary, ['--worker', this.model], {
      cwd: this.cwd,
      env: { ...this.environment, GIT_TERMINAL_PROMPT: '0' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    this.everStarted = true;
    this.warmed = false;
    this.stdout = '';
    this.stderr = '';
    this.stderrLine = '';
    this.setPhase(phase);
    registerChild(child);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { if (this.child === child) this.onStdout(chunk); });
    child.stderr.on('data', (chunk: string) => { if (this.child === child) this.onStderr(chunk); });
    child.once('error', error => { if (this.child === child) this.fail(error, true); });
    child.once('close', (code, signal) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.warmed = false;
      if (this.closing && !this.hasWork()) {
        this.lastError = undefined;
        this.setPhase('stopped');
      } else {
        const error = new Error(`Semantic worker exited with ${code ?? signal}\n${this.stderr}`);
        this.fail(error, false);
        this.lastError = error.message.slice(0, 2048);
        this.setPhase('error');
      }
    });
    return child;
  }

  private hasWork(): boolean {
    return [...this.pending.values()].some(entry => entry.lane !== 'control');
  }

  /** Tagged diagnostic lines go to their request; untagged ones (start-up) to the oldest pending request. */
  private onStderr(chunk: string): void {
    this.stderr = (this.stderr + chunk).slice(-MAX_STDERR_BYTES);
    this.stderrLine += chunk;
    let newline: number;
    while ((newline = this.stderrLine.indexOf('\n')) >= 0) {
      const line = this.stderrLine.slice(0, newline);
      this.stderrLine = this.stderrLine.slice(newline + 1);
      if (line.startsWith(REQUEST_TAG)) {
        const space = line.indexOf(' ', REQUEST_TAG.length);
        const id = space < 0 ? line.slice(REQUEST_TAG.length) : line.slice(REQUEST_TAG.length, space);
        const entry = this.pending.get(id);
        if (entry && !entry.abandoned) entry.onStderr?.(`${space < 0 ? '' : line.slice(space + 1)}\n`);
        continue;
      }
      const owner = [...this.pending.values()].find(entry => entry.lane !== 'control' && !entry.abandoned);
      owner?.onStderr?.(`${line}\n`);
    }
    if (this.stderrLine.length > MAX_STDERR_BYTES) this.stderrLine = '';
  }

  private onStdout(chunk: string): void {
    this.stdout += chunk;
    if (Buffer.byteLength(this.stdout) > MAX_RESPONSE_BYTES && !this.stdout.includes('\n')) {
      this.fail(new Error('Semantic worker response exceeded the protocol limit'), true);
      return;
    }
    let newline: number;
    while ((newline = this.stdout.indexOf('\n')) >= 0) {
      const line = this.stdout.slice(0, newline);
      this.stdout = this.stdout.slice(newline + 1);
      if (Buffer.byteLength(line) > MAX_RESPONSE_BYTES) {
        this.fail(new Error('Semantic worker response exceeded the protocol limit'), true);
        return;
      }
      if (!this.accept(line)) return;
    }
  }

  private accept(line: string): boolean {
    let value: unknown;
    try { value = JSON.parse(line); }
    catch (error) {
      this.fail(new Error('Semantic worker emitted invalid JSON', { cause: error }), true);
      return false;
    }
    if (!isResponse(value)) {
      this.fail(new Error('Semantic worker response did not match the protocol'), true);
      return false;
    }
    const entry = this.settle(value.id);
    if (!entry) {
      this.fail(new Error('Semantic worker emitted an unsolicited protocol response'), true);
      return false;
    }
    if (entry.lane === 'control' && entry.abandoned) return true;
    this.warmed = true;
    this.lastError = undefined;
    this.setPhase('ready');
    if (entry.abandoned) return true;
    if (!value.ok) entry.reject(new Error(value.error ?? 'Semantic worker request failed'));
    else entry.resolve(value.result);
    return true;
  }

  /** A process-level fault: every pending request fails; `stop` also kills the process. */
  private fail(error: Error, stop: boolean): void {
    this.lastError = error.message.slice(0, 2048);
    this.setPhase('error');
    for (const id of [...this.pending.keys()]) {
      const entry = this.settle(id);
      if (entry && !entry.abandoned) entry.reject(error);
    }
    if (stop) {
      const child = this.child;
      this.child = undefined;
      child?.kill('SIGTERM');
    }
  }
}

function isResponse(value: unknown): value is WorkerResponse {
  return value !== null && typeof value === 'object'
    && (value as WorkerResponse).version === 1
    && typeof (value as WorkerResponse).id === 'string'
    && typeof (value as WorkerResponse).ok === 'boolean'
    && ((value as WorkerResponse).ok
      ? 'result' in value
      : typeof (value as WorkerResponse).error === 'string');
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Semantic worker request cancelled');
}

function delay(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}
