import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { hostname, tmpdir } from 'node:os';
import type { AikidoKnowledgeBase, KnowledgeKind, SearchMatch } from './knowledge.js';
import { processDied, runProcess } from './process.js';
import { within, type ChangeReport } from './synchronization.js';
import { basisPhase, IndexLockedError, indexInfos, processAlive, trackIndex } from './index-basis.js';
import { nativeDiagnostics } from './diagnostics.js';
import { decisiveSignature } from './legacy-languages.js';
import { semanticLane, semanticWorkerEnabled, semanticWorkerFor, semanticWorkerStatus, shutdownSemanticWorkers, type SemanticWorkerStatus } from './semantic-worker.js';
import { queryVectors, type QueryVector } from './search-cache.js';
import {
  EMBEDDING_CATALOGUE, assertEmbeddingMemory, configuredEmbeddingPolicy, corpusComposition, downloadProgress, embeddingPolicy,
  installEmbeddingModel, isCodeSource, modelInstalled, readEmbeddingSettings, RERANK_CATALOGUE, rerankModelInstalled, resolveEmbedding,
  saveEmbeddingSettings, type EmbeddingPolicy, type EmbeddingSelection, type ModelDownload, configuredCustomEmbedding, customEmbedding } from './embedding-models.js';

export interface SemanticRuntime {
  executionProvider: 'cpu' | 'cuda' | 'coreml';
  gpuExecutionVerified: boolean;
  workers: number; threads: number; batch: number;
  resources?: {
    availableCpus: number; cpuPercent: number; cpuBudget: number;
    availableMemoryBytes: number; memoryPercent: number;
    memoryBudgetBytes: number; estimatedMemoryBytes: number;
  };
  benchmarks: Array<{ executionProvider: string; medianMs: number | null; error: string | null }>;
}

export interface SemanticResult {
  engine: 'embsearch-core';
  version: string;
  model: string;
  indexVersion?: string;
  chunkerVersion?: string;
  candidatesExamined?: number;
  hotIndexes?: number;
  hotIndexEstimatedBytes?: number;
  chunks: number;
  embedded: number;
  skippedChunks?: number;
  runtime?: SemanticRuntime;
  count: number;
  results: Array<SearchMatch & { score: number }>;
  changes: ChangeReport;
}

export interface EmbeddingResult {
  engine: 'embsearch-core';
  version: string;
  model: string;
  usage: 'query' | 'document';
  dimensions: number;
  normalized: boolean;
  maxTokens: number;
  backend?: 'onnx' | 'model2vec';
  truncation?: boolean;
  vector: number[];
  runtime?: SemanticRuntime;
}

interface SemanticOptions {
  query?: string;
  vector?: number[];
  embeddingModel?: string;
  profile?: 'code';
  kind?: KnowledgeKind;
  limit?: number;
  paths?: string[];
  syncPaths?: string[];
  refreshed?: boolean;
}

interface Count { completed: number; total: number }
interface SemanticManifest {
  generation: string;
  model: string;
  indexVersion: string;
  documents: Record<string, string>;
  chunks: Record<string, unknown>;
  complete: boolean;
}
/** One embedding profile of the active selection; `mixed` selections run a documents and a code profile in turn. */
export interface SemanticEmbeddingProfile {
  id: 'multilingual' | 'code'; model: string; scope: 'all' | 'code' | 'documents';
  state: 'pending' | 'running' | 'done' | 'error';
  chunks?: number; embedded?: Count;
}
export interface SemanticEmbedding {
  policy: string; reason?: string; mixed: boolean; current?: 'multilingual' | 'code';
  profiles: SemanticEmbeddingProfile[];
}
const embeddingOf = (selection: EmbeddingSelection, state: SemanticEmbeddingProfile['state']): SemanticEmbedding => ({
  policy: selection.policy, reason: selection.reason, mixed: selection.profiles.length > 1,
  profiles: selection.profiles.map(profile => ({ id: profile.id, model: profile.model, scope: profile.scope, state })),
});

export interface SemanticStatus {
  phase: 'unknown' | 'running' | 'waiting' | 'ready' | 'error' | 'disabled';
  /** Embedding mode and per-profile state (Mixed = documents + code). */
  embedding?: SemanticEmbedding;
  /** Model downloads in progress, or finished within the last minute. */
  downloads?: ModelDownload[];
  operation?: string; stage?: string; startedAt?: string; completedAt?: string; indexedAt?: string;
  progress?: Count; error?: string;
  chunks?: number; model?: string;
  hotIndexes?: number; hotIndexEstimatedBytes?: number;
  skippedChunks?: number;
  runtime?: SemanticRuntime;
  batchMs?: number;
  /** Live counters: corpus files read, estimated tokens (UTF-8 bytes / 4) and embedded chunks (nodes). */
  files?: Count; estimatedTokens?: Count; embedded?: Count;
  chunksPerSecond?: number; etaSeconds?: number; updatedAt?: string;
  source?: 'this-process' | 'another-process';
  worker?: SemanticWorkerStatus;
}

/** Raised when the user stops an index operation; it is a normal outcome, not a failure to log. */
export class CancelledError extends Error {
  constructor() { super('Semantic indexing was cancelled; the previous index generation is unchanged.'); this.name = 'CancelledError'; }
}

const estimateTokens = (bytes: number) => Math.ceil(bytes / 4);
const codeSource = /\.(?:c|cc|cpp|cs|go|h|hpp|java|js|jsx|mjs|php|py|rb|rs|scala|sh|swift|ts|tsx|vue)$/i;

function semanticBasisFingerprint(documents: Record<string, string>): string {
  const hash = createHash('sha256');
  for (const [file, digest] of Object.entries(documents).sort(([a], [b]) => a.localeCompare(b))) {
    hash.update(JSON.stringify([file, digest]));
  }
  return hash.digest('hex');
}

function codeProfileEnabled(): boolean {
  return process.env.KIMONO_CODE_PROFILE_ENABLED === 'true'
    && Boolean(process.env.KIMONO_CODE_MODEL_DIR);
}

/** What one execution works on: maintenance uses the instance's fields, a read passes its own selection. */
interface ExecutionContext {
  selection?: EmbeddingSelection;
  managedDocuments?: Record<string, string>;
  signal?: AbortSignal;
}

export class SemanticIndex {
  private pending: Promise<unknown> = Promise.resolve();
  private state: SemanticStatus = { phase: 'unknown' };
  private persistedAt = 0;
  private embeddingStarted = 0;
  private rebuildRequested = false;
  private retry: NodeJS.Timeout | undefined;
  private unsettled = 0;
  private selection: EmbeddingSelection | undefined;
  private snapshotSelection: EmbeddingSelection | undefined;
  private managedDocuments: Record<string, string> | undefined;
  private modelTransition = false;
  private controller: AbortController | undefined;
  private knownEmbedding: SemanticEmbedding | undefined;
  /** Index builds of an unseeded snapshot, by cache directory, shared by its concurrent first searches. */
  private readonly seeding = new Map<string, Promise<void>>();
  constructor(private readonly knowledge: AikidoKnowledgeBase) {}

  private async activeSelection(): Promise<EmbeddingSelection | undefined> {
    if (this.knowledge.immutable) return this.snapshotSelection;
    return (await readEmbeddingSettings(this.knowledge))?.active;
  }

  private async selectionForOperation(): Promise<EmbeddingSelection | undefined> {
    const active = await this.activeSelection();
    if (active || this.knowledge.immutable) return active;
    const saved = await readEmbeddingSettings(this.knowledge);
    const policy = saved?.requestedPolicy ?? configuredEmbeddingPolicy();
    if (!saved && policy === 'e5') return undefined;
    try {
      await stat(path.join(this.knowledge.searchIndex.directory, 'semantic', 'state.json'));
      return undefined;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    const selection = resolveEmbedding(this.knowledge, policy, saved?.custom);
    for (const profile of selection.profiles) {
      if (!await modelInstalled(this.knowledge.root, profile.model)) {
        throw new Error(`Embedding model ${profile.model} requires a confirmed download; no fallback was selected.`);
      }
    }
    return selection;
  }

  async models(): Promise<Record<string, unknown>> {
    const saved = this.knowledge.immutable ? undefined : await readEmbeddingSettings(this.knowledge);
    const active = this.knowledge.immutable ? this.snapshotSelection : saved?.active;
    if (active && !this.state.embedding) this.knownEmbedding = embeddingOf(active, 'done');
    const requestedPolicy = saved?.requestedPolicy ?? configuredEmbeddingPolicy();
    const resolved = resolveEmbedding(this.knowledge, requestedPolicy, saved?.custom);
    const models = await Promise.all(EMBEDDING_CATALOGUE.map(async ({ files: _files, ...model }) =>
      ({ ...model, installed: await modelInstalled(this.knowledge.root, model.id) })));
    // D2 rerankers: optional, never required; offered for download with their licence and model card.
    const rerankers = await Promise.all(RERANK_CATALOGUE.map(async ({ files: _files, ...model }) =>
      ({ ...model, installed: await rerankModelInstalled(this.knowledge.root, model.id) })));
    const requiredModels = [...new Set(resolved.profiles.map(profile => profile.model))];
    const missingModels = requiredModels.filter(id => !models.find(model => model.id === id)?.installed);
    const reconstructionRequired = !active || active.signature !== resolved.signature || active.policy !== resolved.policy;
    const legacy = await stat(path.join(this.knowledge.searchIndex.directory, 'semantic', 'state.json')).then(() => true).catch(error => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
      throw error;
    });
    const index = this.status();
    const building = this.modelTransition || index.operation === 'rebuild'
      && (index.phase === 'running' || index.phase === 'waiting');
    const error = saved?.error ?? (index.phase === 'error' ? index.error : undefined);
    return {
      requestedPolicy, custom: saved?.custom ?? configuredCustomEmbedding(), activePolicy: active?.policy ?? (legacy ? 'e5' : null), reason: resolved.reason,
      corpus: corpusComposition(this.knowledge), requiredModels, missingModels, reconstructionRequired, models, rerankers,
      downloads: downloadProgress(),
      profiles: (active ?? resolved).profiles.map(profile => ({
        id: profile.id, model: profile.model, files: this.knowledge.list().filter(entry =>
          profile.scope === 'all' || isCodeSource(entry.path) === (profile.scope === 'code')).length,
      })),
      phase: building ? 'building' : missingModels.length ? 'download-required'
        : error ? 'error' : reconstructionRequired ? 'rebuild-required' : 'ready',
      ...(error ? { error } : {}),
    };
  }

  /**
   * Starts the pinned download and returns without waiting for it: a 500 MB model outlives any RPC timeout.
   * Immediate failures (missing consent, held lock, bad cache location) are still thrown; later ones are published
   * in `downloads` of the index status for a minute. Poll `aikido_index status` to follow the progress.
   */
  async installModel(model: unknown, confirmed: unknown): Promise<Record<string, unknown>> {
    if (this.knowledge.immutable) throw new Error('Snapshot models are immutable.');
    const run = installEmbeddingModel(this.knowledge.root, model, confirmed);
    run.catch(error => console.error('Embedding model download failed:', error instanceof Error ? error.message : String(error)));
    let settled = false;
    await Promise.race([run.finally(() => { settled = true; }), new Promise(resolve => setTimeout(resolve, 750))]);
    return { ...await this.models(), installing: !settled };
  }

  async configureModels(policy: unknown, confirmed: unknown, customChoice?: unknown): Promise<Record<string, unknown>> {
    if (this.knowledge.immutable) throw new Error('Snapshot models are immutable.');
    if (confirmed !== true) throw new Error('Explicit confirmation is required to change models and rebuild the index.');
    // A new policy supersedes the running index operation (a 50-minute build must not block a mode change):
    // stop it, wait until it has released the queue, then apply the change.
    if (this.modelTransition || this.state.phase === 'running' || this.state.phase === 'waiting') {
      await this.cancel();
      await Promise.race([this.pending.catch(() => undefined), new Promise<void>(resolve => { setTimeout(resolve, 60_000).unref(); })]);
      if (this.modelTransition || this.state.phase === 'running' || this.state.phase === 'waiting') {
        throw new Error('The current index operation could not be stopped (owned by another process?). Retry in a moment.');
      }
    }
    const requestedPolicy = embeddingPolicy(policy);
    if (customChoice !== undefined && requestedPolicy !== 'custom') throw new Error('Code and documents models apply only to the custom policy.');
    const custom = requestedPolicy === 'custom' ? customChoice === undefined ? configuredCustomEmbedding() : customEmbedding(customChoice) : undefined;
    await this.knowledge.refresh();
    const candidate = { ...resolveEmbedding(this.knowledge, requestedPolicy, custom), generation: randomUUID() };
    assertEmbeddingMemory(candidate);
    await mkdir(this.knowledge.searchIndex.directory, { recursive: true, mode: 0o700 });
    const lockPath = path.join(this.knowledge.searchIndex.directory, 'embedding-settings.lock');
    const lock = await open(lockPath, 'wx', 0o600).catch(error => {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') throw new Error('Another process is changing this ROOT embedding policy. Retry after completion; after a crash an administrator must remove the embedding settings lock.');
      throw error;
    });
    const release = async () => { await lock.close(); await rm(lockPath, { force: true }); };
    let active: EmbeddingSelection | undefined;
    try { active = await this.activeSelection(); }
    catch (error) { await release(); throw error; }
    const settings = { version: 1 as const, requestedPolicy, ...(custom ? { custom } : {}), ...(active ? { active } : {}) };
    try {
      await saveEmbeddingSettings(this.knowledge, settings);
      for (const profile of candidate.profiles) {
        if (!await modelInstalled(this.knowledge.root, profile.model)) { await release(); return this.models(); }
      }
    } catch (error) { await release(); throw error; }
    this.modelTransition = true;
    const startedAt = new Date().toISOString();
    this.update({ ...this.state, phase: 'running', operation: 'rebuild', stage: 'model_transition', startedAt });
    const transition = this.pending.then(async () => {
      try {
        // Cancellable, so that a later policy change or a server shutdown can stop this rebuild.
        await this.cancellable(() => this.performManaged('rebuild', candidate));
        await saveEmbeddingSettings(this.knowledge, { ...settings, active: candidate });
      } catch (error) {
        await this.removeFailedGeneration(candidate);
        const message = error instanceof Error ? error.message : String(error);
        await saveEmbeddingSettings(this.knowledge, { ...settings, error: message });
        this.update({ phase: 'error', operation: 'rebuild', startedAt, error: message });
        throw error;
      } finally { this.modelTransition = false; await release(); }
    });
    this.pending = transition.then(() => undefined, () => undefined);
    void transition.catch(error => console.error('Embedding profile rebuild failed:', error instanceof Error ? error.message : String(error)));
    return this.models();
  }

  /** Shared with other Kimono processes on the same ROOT and with the VS Code panel. */
  get statusFile(): string {
    return process.env.KIMONO_STATUS_FILE ?? path.join(this.knowledge.searchIndex.directory, 'semantic-status.json');
  }

  status(): SemanticStatus {
    const own = structuredClone(this.state);
    let status = own;
    if (own.phase !== 'running' && !this.knowledge.immutable) {
      const shared = this.readShared();
      if (shared?.phase === 'running' || shared?.phase === 'waiting') status = shared;
      else if (own.phase === 'unknown' && shared) status = shared;
    }
    const worker = this.workerStatus();
    if (worker) status = { ...status, worker };
    if (!status.embedding && this.knownEmbedding) status = { ...status, embedding: structuredClone(this.knownEmbedding) };
    const downloads = downloadProgress();
    if (downloads.length) status = { ...status, downloads };
    return status;
  }

  private workerStatus(): SemanticWorkerStatus | undefined {
    const model = this.selection?.profiles[0]?.directory ?? process.env.KIMONO_MODEL_DIR;
    if (!model) return undefined;
    if (!semanticWorkerEnabled()) return { phase: 'disabled' };
    return semanticWorkerStatus(path.resolve(this.knowledge.root, model), process.env);
  }

  private readonly workerStatusChanged = (worker: SemanticWorkerStatus): void => this.persist(true, worker);

  private readShared(): SemanticStatus | undefined {
    try {
      const value: unknown = JSON.parse(readFileSync(this.statusFile, 'utf8'));
      if (!record(value) || typeof value.phase !== 'string' || value.pid === process.pid) return undefined;
      const { pid, host, ...status } = value;
      if ((status.phase === 'running' || status.phase === 'waiting') && (host !== hostname() || !processAlive(pid))) {
        return { ...status, phase: 'unknown', stage: 'interrupted', source: 'another-process' } as SemanticStatus;
      }
      return { ...status, source: 'another-process' } as SemanticStatus;
    } catch { return undefined; }
  }

  private update(next: SemanticStatus, force = true): void {
    this.state = next;
    this.persist(force);
  }

  private persist(force = true, worker = this.workerStatus()): void {
    if (this.knowledge.immutable) return;
    const now = Date.now();
    if (!force && now - this.persistedAt < 500) return;
    this.persistedAt = now;
    this.state.updatedAt = new Date(now).toISOString();
    const file = this.statusFile;
    const pending = `${file}.${randomUUID()}.pending`;
    try {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(pending, JSON.stringify({ ...this.state, worker, repositories: this.knowledge.repositoryCounts, source: undefined, pid: process.pid, host: hostname() }), { mode: 0o600 });
      renameSync(pending, file);
    } catch (error) {
      try { rmSync(pending, { force: true }); }
      catch (cleanupError) {
        console.error('Could not remove temporary semantic status file:',
          cleanupError instanceof Error ? cleanupError.message : String(cleanupError));
      }
      console.error('Could not publish semantic status:', error instanceof Error ? error.message : String(error));
    }
  }

  async idle(): Promise<void> { await this.pending; }

  /** Runs one maintenance operation under a cancellation signal. Operations are serialized by `pending`, so one slot suffices. */
  private async cancellable<T>(task: () => Promise<T>): Promise<T> {
    const controller = new AbortController();
    this.controller = controller;
    try { return await task(); }
    finally { if (this.controller === controller) this.controller = undefined; }
  }

  /**
   * Stops the index operation running in this process (native batch included) or the wait for another indexer.
   * The previous generation stays active. An operation owned by another process cannot be stopped from here.
   */
  async cancel(): Promise<SemanticStatus & { cancelRequested: boolean }> {
    if (this.knowledge.immutable) throw new Error('Snapshot indexes cannot be cancelled.');
    let cancelRequested = false;
    if (this.retry) { clearTimeout(this.retry); this.retry = undefined; }
    const controller = this.controller;
    if (controller && !controller.signal.aborted) {
      controller.abort(new CancelledError());
      cancelRequested = true;
    } else if (this.state.phase === 'waiting') {
      this.update({ phase: 'error', stage: 'cancelled', operation: this.state.operation, error: new CancelledError().message });
      cancelRequested = true;
    }
    if (cancelRequested) await Promise.race([this.pending, new Promise<void>(resolve => { setTimeout(resolve, 5000).unref(); })]);
    return { ...this.status(), cancelRequested };
  }

  /** Deletes every semantic generation of this ROOT (the lexical index and the embedding policy are kept). */
  async reset(): Promise<SemanticStatus> {
    if (this.knowledge.immutable) throw new Error('Snapshot indexes are immutable.');
    const status = this.status();
    if (this.modelTransition || status.phase === 'running' || status.phase === 'waiting') {
      throw new Error('An index operation is running: cancel it (aikido_index operation=cancel) before deleting the semantic index.');
    }
    const result = this.pending.then(async () => {
      // Workers keep hot indexes in memory and open files: stop them before deleting, they restart on demand.
      await shutdownSemanticWorkers();
      const directory = this.knowledge.searchIndex.directory;
      for (const name of ['semantic', 'semantic-code', 'semantic-models', 'semantic-basis.json']) {
        await rm(path.join(directory, name), { recursive: true, force: true });
      }
      const settings = await readEmbeddingSettings(this.knowledge);
      // The chosen policy survives; only the built generation is forgotten so the next build starts clean.
      if (settings?.active || settings?.error) await saveEmbeddingSettings(this.knowledge, { version: 1, requestedPolicy: settings.requestedPolicy, ...(settings.custom ? { custom: settings.custom } : {}) });
      rmSync(this.statusFile, { force: true });
      this.knownEmbedding = undefined;
      this.state = { phase: 'unknown', stage: 'reset' };
    });
    this.pending = result.then(() => undefined, () => undefined);
    await result;
    return this.status();
  }

  warmup(operation: 'update' | 'rebuild' = 'update'): void {
    if (operation === 'rebuild' && this.rebuildRequested) throw new Error('Semantic rebuild is already running or queued.');
    if (operation === 'update' && this.state.phase === 'running') return;
    if (this.retry) { clearTimeout(this.retry); this.retry = undefined; }
    if (operation === 'rebuild') this.rebuildRequested = true;
    const startedAt = new Date().toISOString();
    this.update({ phase: 'running', operation, stage: 'checking_index', startedAt });
    const result = this.pending.then(() => this.cancellable(async () => {
      try {
        const settings = await readEmbeddingSettings(this.knowledge);
        const active = settings?.active;
        if (active) {
          if (operation === 'rebuild') await this.rebuildManaged(active);
          else await this.performManaged(operation, active);
          return;
        }
        if (settings || configuredEmbeddingPolicy() !== 'e5') {
          if (!settings) {
            try {
              await stat(path.join(this.knowledge.searchIndex.directory, 'semantic', 'state.json'));
              await this.perform(operation);
              return;
            } catch (error) {
              if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
            }
          }
          const policy = settings?.requestedPolicy ?? configuredEmbeddingPolicy();
          const desired = resolveEmbedding(this.knowledge, policy, settings?.custom);
          for (const profile of desired.profiles) {
            if (!await modelInstalled(this.knowledge.root, profile.model)) {
              throw new Error(`Embedding model ${profile.model} requires an explicitly confirmed download. Open Kimono model settings; lexical search remains available.`);
            }
            if (!process.env.KIMONO_MODEL_DIR) {
              this.update({ phase: 'disabled', error: 'KIMONO_MODEL_DIR is not configured; semantic search is unavailable.' });
              return;
            }
          }
          // A new ROOT may build the default policy, but an existing generation is never migrated implicitly.
          try {
            await stat(path.join(this.knowledge.searchIndex.directory, 'semantic', 'state.json'));
            if (!settings) { await this.perform(operation); return; }
            throw new Error('Confirm the requested embedding policy to rebuild; the previous generation is retained.');
          } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
          }
          await this.performManaged(operation, desired);
          await saveEmbeddingSettings(this.knowledge, { version: 1, requestedPolicy: policy, ...(settings?.custom ? { custom: settings.custom } : {}), active: desired });
          return;
        }
        const info = operation === 'update' ? await indexInfos(this.knowledge) : undefined;
        const semantic = info?.indexes.semantic;
        if (record(semantic) && semantic.freshness === 'fresh') {
          const basis = record(semantic.basis) ? semantic.basis : undefined;
          const previous = this.readShared();
          const corpus = this.knowledge.corpusStatus;
          this.update({
            ...(previous?.phase === 'ready' ? previous : {}), source: undefined,
            phase: 'ready', operation: 'update', startedAt, completedAt: new Date().toISOString(),
            files: { completed: corpus.files, total: corpus.files },
            estimatedTokens: { completed: estimateTokens(corpus.bytes), total: estimateTokens(corpus.bytes) },
            ...(typeof basis?.indexedAt === 'string' ? { indexedAt: basis.indexedAt } : {}),
          });
          return;
        }
        await this.perform(operation);
      } catch (error) {
        if (error instanceof IndexLockedError) {
          // Another Kimono process on this ROOT is writing: wait and re-check freshness instead of failing.
          this.update({ phase: 'waiting', operation, stage: 'waiting_for_other_indexer', startedAt, error: error.message });
          this.retry = setTimeout(() => { this.retry = undefined; this.warmup(operation); }, 2000);
          this.retry.unref();
          return;
        }
        if (error instanceof CancelledError) {
          this.update({ phase: 'error', operation, stage: 'cancelled', startedAt, completedAt: new Date().toISOString(), error: error.message });
          return;
        }
        this.update({ phase: 'error', operation, startedAt, completedAt: new Date().toISOString(),
          error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    })).finally(() => { if (operation === 'rebuild') this.rebuildRequested = false; });
    this.pending = result.then(() => undefined, () => undefined);
    void result.catch(error => {
      console.error('Semantic index preparation failed:', error instanceof Error ? error.message : String(error));
    });
  }

  /**
   * An index whose files changed while it was built is not searchable: say so and check it again, later each time,
   * instead of reporting it ready.
   */
  private async settle(operation: SemanticStatus['operation']): Promise<void> {
    if (await basisPhase(this.knowledge, 'semantic') !== 'concurrent-change') { this.unsettled = 0; return; }
    const seconds = Math.min(60, 2 ** ++this.unsettled);
    this.update({ ...this.state, phase: 'waiting', operation, stage: 'files_changed_during_index',
      error: `Files changed while the semantic index was built; Kimono checks it again in ${seconds} s. Lexical search remains available.` });
    if (this.retry) clearTimeout(this.retry);
    this.retry = setTimeout(() => { this.retry = undefined; this.warmup(); }, seconds * 1000);
    this.retry.unref();
  }

  /**
   * Seeds a snapshot from the live index when both describe the same corpus. The corpus fingerprint is null after
   * an incremental update of a dirty tree (only changed documents are reread), so the per-document basis is accepted too.
   */
  async seedFrom(source: SemanticIndex, fingerprint: string, basis?: string): Promise<boolean> {
    this.snapshotSelection = await source.activeSelection();
    const status = source.status();
    const retained = status.phase === 'error' && status.operation === 'rebuild' && Boolean(this.snapshotSelection);
    if (status.phase !== 'ready' && !retained) return false;
    const basisVersion = basis;
    const copy = source.pending.then(async () => {
      const basis: unknown = JSON.parse(await readFile(path.join(source.knowledge.searchIndex.directory, 'semantic-basis.json'), 'utf8'));
      if (!record(basis) || basis.phase !== 'ready' && !retained || !record(basis.lastSuccessful)
        || basis.lastSuccessful.corpusFingerprint !== fingerprint
          && !(basisVersion && basis.lastSuccessful.basisFingerprint === basisVersion)) return false;
      const directories = this.snapshotSelection
        ? this.snapshotSelection.profiles.map(profile => path.join('semantic-models', this.snapshotSelection!.signature,
          this.snapshotSelection!.generation ?? 'initial', profile.id))
        : ['semantic'];
      for (const relative of directories) {
      const from = path.join(source.knowledge.searchIndex.directory, relative);
      const to = path.join(this.knowledge.searchIndex.directory, relative);
      const state: unknown = JSON.parse(await readFile(path.join(from, 'state.json'), 'utf8'));
      if (!record(state) || typeof state.generation !== 'string' || !/^store-[a-f0-9]{24}$/.test(state.generation)) {
        throw new Error('Invalid semantic cache generation');
      }
      await mkdir(to, { recursive: true, mode: 0o700 });
      await cp(path.join(from, state.generation), path.join(to, state.generation), { recursive: true });
      await writeFile(path.join(to, 'state.json'), JSON.stringify(state), { mode: 0o600 });
      }
      this.state = { ...source.state, phase: 'ready' };
      return true;
    });
    source.pending = copy.then(() => undefined, () => undefined);
    return copy;
  }

  async info(): Promise<Record<string, unknown>> {
    const selection = await this.selectionForOperation();
    const model = selection?.profiles.find(profile => profile.id === 'multilingual')?.directory
      ?? selection?.profiles[0]?.directory ?? process.env.KIMONO_MODEL_DIR;
    if (!model) throw new Error('Model introspection requires KIMONO_MODEL_DIR with a local ONNX model');
    const result = this.pending.then(async () => {
      const raw = await invokeSemantic({ operation: 'info', model }, this.knowledge.root, this.workerStatusChanged);
      if (!validModelInfo(raw)) {
        throw new Error('Invalid model introspection response');
      }
      this.state.runtime = readRuntime(raw.runtime);
      if (selection ? selection.profiles.length < 2 : !codeProfileEnabled()) return raw;
      const codeModel = await invokeSemantic({ operation: 'info', model: selection?.profiles.find(profile => profile.id === 'code')?.directory ?? process.env.KIMONO_CODE_MODEL_DIR },
        this.knowledge.root, this.workerStatusChanged);
      if (!validModelInfo(codeModel)) throw new Error('Invalid code model introspection response');
      return { ...raw, profiles: { multilingual: raw, code: codeModel } };
    });
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }

  async embed(text: string, usage: 'query' | 'document' = 'query'): Promise<EmbeddingResult> {
    if (!text.trim() || Buffer.byteLength(text) > 32_768) throw new Error('text must be non-empty and at most 32768 UTF-8 bytes');
    if (usage !== 'query' && usage !== 'document') throw new Error('usage must be query or document');
    const selection = await this.selectionForOperation();
    const model = selection?.profiles.find(profile => profile.id === 'multilingual')?.directory
      ?? selection?.profiles[0]?.directory ?? process.env.KIMONO_MODEL_DIR;
    if (!model) throw new Error('Embedding requires KIMONO_MODEL_DIR with a local ONNX model');
    // A query-lane request: it runs beside maintenance instead of waiting for it.
    return this.embedWith(model, text, usage);
  }

  /**
   * Query embeddings of several texts in ONE native request (one model call), with the model `embed` uses.
   * Order is preserved. Used to embed the queries of an `aikido_search` batch at once.
   */
  async embedQueries(texts: string[]): Promise<EmbeddingResult[]> {
    if (!texts.length || texts.length > 32
      || !texts.every(text => text.trim() && Buffer.byteLength(text) <= 32_768)) {
      throw new Error('texts must hold 1-32 non-empty texts of at most 32768 UTF-8 bytes');
    }
    const selection = await this.selectionForOperation();
    const model = selection?.profiles.find(profile => profile.id === 'multilingual')?.directory
      ?? selection?.profiles[0]?.directory ?? process.env.KIMONO_MODEL_DIR;
    if (!model) throw new Error('Embedding requires KIMONO_MODEL_DIR with a local ONNX model');
    return this.embedManyWith(model, texts);
  }

  /**
   * Primes the query vector cache of every profile of a multi-profile index (code and documents) for `texts`:
   * one native request per profile model. Single-model indexes are primed by planned search itself.
   */
  async primeProfileVectors(texts: string[]): Promise<void> {
    const selection = await this.selectionForOperation();
    if (!selection || selection.profiles.length < 2) return;
    await Promise.all(selection.profiles.map(profile => queryVectors.prime(profile.model, texts,
      async missing => (await this.embedManyWith(profile.directory, missing))
        .map(embedded => ({ model: embedded.model, vector: embedded.vector })))));
  }

  /** One embedding by the native engine with the model at `model` (a directory), on the worker's query lane. */
  private async embedWith(model: string, text: string, usage: 'query' | 'document'): Promise<EmbeddingResult> {
    const raw = await invokeSemantic({ operation: 'embed', model, text, usage }, this.knowledge.root,
      this.workerStatusChanged);
    if (!record(raw) || !Array.isArray(raw.vector)) throw new Error('Invalid embedding engine response');
    return embeddingResult(raw, raw.vector, usage);
  }

  private async embedManyWith(model: string, texts: string[]): Promise<EmbeddingResult[]> {
    const raw = await invokeSemantic({ operation: 'embed', model, texts, usage: 'query' }, this.knowledge.root,
      this.workerStatusChanged);
    if (!record(raw) || !Array.isArray(raw.vectors) || raw.vectors.length !== texts.length) {
      throw new Error('Invalid embedding engine response');
    }
    return raw.vectors.map((vector: unknown) => embeddingResult(raw, vector, 'query'));
  }

  /**
   * Query vector of one embedding profile, through the process-wide cache (keyed by the profile's model, as the
   * single-model path of planned search). Undefined when the embedding fails: the profile then searches by text.
   */
  private profileVector(profile: EmbeddingSelection['profiles'][number], query: string): Promise<QueryVector | undefined> {
    return queryVectors.get(profile.model, query, async () => {
      const embedded = await this.embedWith(profile.directory, query, 'query');
      return { model: embedded.model, vector: embedded.vector };
    }).catch(() => undefined);
  }

  async run(
    operation: 'search' | 'update' | 'rebuild' | 'compact' | 'stats',
    options: SemanticOptions = {},
  ): Promise<SemanticResult> {
    // Reads run at once, beside each other and beside maintenance: they read the published generation.
    if (operation === 'search' || operation === 'stats') {
      const selection = await this.selectionForOperation();
      return selection ? this.performManaged(operation, selection, options) : this.performProfiles(operation, options);
    }
    const result = this.pending.then(() => this.cancellable(async () => {
      const selection = await this.selectionForOperation();
      const result = selection ? operation === 'rebuild' && !this.knowledge.immutable
        ? await this.rebuildManaged(selection, options) : await this.performManaged(operation, selection, options)
        : await this.performProfiles(operation, options);
      if (selection && !this.knowledge.immutable
        && !options.syncPaths && !await this.activeSelection()) {
        const custom = (await readEmbeddingSettings(this.knowledge))?.custom;
        await saveEmbeddingSettings(this.knowledge, { version: 1, requestedPolicy: selection.policy, ...(custom ? { custom } : {}), active: selection });
      }
      return result;
    }));
    this.pending = result.then(() => undefined, () => undefined);
    return result;
  }

  private async rebuildManaged(selection: EmbeddingSelection, options: SemanticOptions = {}): Promise<SemanticResult> {
    const candidate = { ...selection, generation: randomUUID() };
    const lockPath = path.join(this.knowledge.searchIndex.directory, 'embedding-settings.lock');
    await mkdir(this.knowledge.searchIndex.directory, { recursive: true, mode: 0o700 });
    const lock = await open(lockPath, 'wx', 0o600).catch(error => {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') throw new Error('Another process is changing this ROOT embedding policy; retry after completion.');
      throw error;
    });
    try {
      const result = await this.performManaged('rebuild', candidate, options);
      const saved = await readEmbeddingSettings(this.knowledge);
      await saveEmbeddingSettings(this.knowledge, { version: 1, requestedPolicy: saved?.requestedPolicy ?? selection.policy, ...(saved?.custom ? { custom: saved.custom } : {}), active: candidate });
      return result;
    } catch (error) {
      await this.removeFailedGeneration(candidate);
      throw error;
    } finally { await lock.close(); await rm(lockPath, { force: true }); }
  }

  private async removeFailedGeneration(selection: EmbeddingSelection & { generation: string }): Promise<void> {
    try {
      await rm(path.join(this.knowledge.searchIndex.directory, 'semantic-models', selection.signature, selection.generation),
        { recursive: true, force: true });
    } catch (error) {
      console.error('Could not remove the inactive embedding generation; its files may still be open in a native worker:',
        error instanceof Error ? error.message : String(error));
    }
  }

  private async performManaged(
    operation: 'search' | 'update' | 'rebuild' | 'compact' | 'stats',
    selection: EmbeddingSelection, options: SemanticOptions = {},
  ): Promise<SemanticResult> {
    const maintenance = operation !== 'search' && operation !== 'stats';
    // Maintenance publishes its selection on the instance (status, progress); a read carries its own.
    if (maintenance) this.selection = selection;
    const context: ExecutionContext | undefined = maintenance ? undefined : { selection };
    const startedAt = new Date().toISOString();
    if (maintenance) {
      this.knownEmbedding = undefined;
      this.update({ phase: 'running', operation, stage: operation, startedAt, embedding: embeddingOf(selection, 'pending') });
    }
    try {
      const execute = async (observed?: (fingerprint: string, partial?: boolean) => void,
        reusableFingerprint?: string, reusableDocuments?: Record<string, string>) => {
        if (maintenance && !options.refreshed) await this.knowledge.refresh(options.syncPaths);
        if (maintenance) this.managedDocuments = {};
        const outputs: SemanticResult[] = [];
        const profiles = options.vector ? [selection.profiles.find(profile => profile.id === 'multilingual') ?? selection.profiles[0]!]
          : selection.profiles;
        for (const profile of profiles) {
          const scope = this.knowledge.list().filter(entry => profile.scope === 'all'
            || isCodeSource(entry.path) === (profile.scope === 'code')).map(entry => entry.path);
          const paths = operation === 'search' ? scope.filter(file => !options.paths || options.paths.includes(file)) : options.paths;
          const published = maintenance ? this.state.embedding?.profiles.find(item => item.id === profile.id) : undefined;
          if (maintenance && this.state.embedding && published) {
            // Each profile restarts its own counters; the embedding guard in execute() would otherwise freeze the second bar.
            published.state = 'running';
            this.state.embedding.current = profile.id;
            delete this.state.progress; delete this.state.embedded; delete this.state.etaSeconds; delete this.state.chunksPerSecond;
            this.state.stage = 'checking_index';
            this.embeddingStarted = 0;
            this.persist();
          }
          const profileOptions: SemanticOptions = { ...options, profile: profile.id === 'code' ? 'code' : undefined,
            refreshed: true, ...(paths ? { paths } : {}) };
          // Two profiles: each embeds the query once per process (cache), then searches by vector; a refused vector
          // (model changed under the same name) is forgotten and that profile searches by text.
          const vector = operation === 'search' && profiles.length > 1 && options.query && !options.vector
            ? await this.profileVector(profile, options.query) : undefined;
          let output: SemanticResult | undefined;
          if (vector) {
            const { query: _query, ...byVector } = profileOptions;
            output = await this.execute(operation, { ...byVector, vector: vector.vector, embeddingModel: vector.model },
              undefined, undefined, undefined, context)
              .catch(error => {
                if (error instanceof CancelledError) throw error;
                queryVectors.delete(profile.model, options.query!);
                return undefined;
              });
          }
          output ??= await this.execute(operation, profileOptions, undefined, reusableFingerprint, reusableDocuments, context);
          outputs.push(output);
          if (published) {
            published.state = 'done'; published.chunks = output.chunks;
            published.embedded = { completed: output.embedded, total: output.chunks };
            this.persist();
          }
        }
        const result = combineProfiles(outputs, options.limit ?? 25);
        observed?.(semanticBasisFingerprint(this.managedDocuments ?? {}), Boolean(result.skippedChunks));
        if (maintenance) {
          if (result.skippedChunks) throw new Error('Embedding profile generation is incomplete; the active model selection was retained.');
          if (this.state.embedding) delete this.state.embedding.current;
          this.update({ ...this.state, phase: 'ready', operation, startedAt, completedAt: new Date().toISOString(),
            indexedAt: new Date().toISOString(), chunks: result.chunks, model: result.model, etaSeconds: 0,
            embedded: { completed: result.chunks, total: result.chunks },
            files: { completed: this.knowledge.corpusStatus.files, total: this.knowledge.corpusStatus.files } });
        }
        return result;
      };
      if (!maintenance) return await execute();
      const result = await trackIndex(this.knowledge, 'semantic', options.syncPaths, execute);
      await this.settle(operation);
      return result;
    } catch (error) {
      if (maintenance) {
        const embedding = this.state.embedding;
        const failed = embedding?.profiles.find(item => item.id === embedding.current);
        if (failed) failed.state = 'error';
        this.update({ phase: 'error', operation, startedAt, error: error instanceof Error ? error.message : String(error),
          ...(error instanceof CancelledError ? { stage: 'cancelled' } : {}), ...(embedding ? { embedding } : {}) });
      }
      throw error;
    } finally {
      if (maintenance) { this.selection = undefined; this.managedDocuments = undefined; }
    }
  }

  private async performProfiles(
    operation: 'search' | 'update' | 'rebuild' | 'compact' | 'stats',
    options: SemanticOptions,
  ): Promise<SemanticResult> {
    const enabled = codeProfileEnabled();
    if (options.profile === 'code' && !enabled) {
      throw new Error('The code embedding profile is paused; explicitly set KIMONO_CODE_PROFILE_ENABLED=true to enable it.');
    }
    if (options.profile || !enabled || options.vector) {
      return this.perform(operation, options);
    }

    const document = await this.perform(operation, options);
    const code = await this.perform(operation, {
      ...options,
      profile: 'code',
      refreshed: operation === 'search' ? options.refreshed : true,
      ...(operation === 'search' ? {
        paths: this.knowledge.list().filter(entry => codeSource.test(entry.path)
          && (!options.kind || entry.kind === options.kind)
          && (!options.paths || options.paths.includes(entry.path))).map(entry => entry.path),
      } : {}),
    });
    const results = fuseByRank([document.results, code.results], options.limit ?? 25);
    const unique = (values: string[]) => [...new Set(values)].sort();
    const combined: SemanticResult = {
      ...document,
      model: `${document.model}+${code.model}`,
      version: `${document.version}+${code.version}`,
      chunks: document.chunks + code.chunks,
      embedded: document.embedded + code.embedded,
      count: results.length,
      results,
      changes: {
        added: unique([...document.changes.added, ...code.changes.added]),
        modified: unique([...document.changes.modified, ...code.changes.modified]),
        deleted: unique([...document.changes.deleted, ...code.changes.deleted]),
      },
    };
    const read = operation === 'search' || operation === 'stats';
    // A read never rewrites the status of a maintenance run in progress.
    if (!read || this.state.phase !== 'running') this.state = { ...this.state, model: combined.model, chunks: combined.chunks };
    if (!read) this.persist();
    return combined;
  }

  private async perform(operation: 'search' | 'update' | 'rebuild' | 'compact' | 'stats',
    options: SemanticOptions = {}): Promise<SemanticResult> {
    const startedAt = new Date().toISOString();
    const tracked = operation !== 'search' && operation !== 'stats';
    const maintenance = operation === 'update' || operation === 'rebuild' || operation === 'compact';
    // A read runs beside maintenance: it only reports into the status when no maintenance is running.
    const running: SemanticStatus = { phase: 'running', operation, stage: operation, startedAt };
    if (tracked) { this.state = running; this.persist(); }
    try {
      const output = maintenance
        ? options.profile
          ? await this.execute(operation, options)
          : await trackIndex(this.knowledge, 'semantic', options.syncPaths,
            (observed, reusableFingerprint, reusableDocuments) =>
              this.execute(operation, options, observed, reusableFingerprint, reusableDocuments))
        : await this.execute(operation, options);
      if (tracked) {
        const corpus = this.knowledge.corpusStatus;
        this.update({ ...this.state, phase: 'ready', completedAt: new Date().toISOString(),
          indexedAt: new Date().toISOString(), chunks: output.chunks, model: output.model,
          ...(output.hotIndexes !== undefined ? { hotIndexes: output.hotIndexes } : {}),
          ...(output.hotIndexEstimatedBytes !== undefined ? { hotIndexEstimatedBytes: output.hotIndexEstimatedBytes } : {}),
          skippedChunks: output.skippedChunks ?? 0, etaSeconds: 0,
          files: { completed: corpus.files, total: corpus.files },
          estimatedTokens: { completed: estimateTokens(corpus.bytes), total: estimateTokens(corpus.bytes) },
          embedded: { completed: output.chunks, total: output.chunks } });
        if (maintenance && !options.profile) await this.settle(operation);
      } else if (this.state.phase !== 'running') {
        const latest = this.state;
        this.state = { ...(latest.phase === 'ready' ? latest : {}), ...running, phase: 'ready',
          completedAt: new Date().toISOString(), chunks: output.chunks, model: output.model,
          ...(output.hotIndexes !== undefined ? { hotIndexes: output.hotIndexes } : {}),
          ...(output.hotIndexEstimatedBytes !== undefined ? { hotIndexEstimatedBytes: output.hotIndexEstimatedBytes } : {}) };
        if (output.hotIndexes !== undefined && (output.hotIndexes !== latest.hotIndexes
          || output.hotIndexEstimatedBytes !== latest.hotIndexEstimatedBytes)) this.persist();
      }
      return output;
    } catch (error) {
      const next: SemanticStatus = { ...(tracked ? this.state : running), phase: 'error', completedAt: new Date().toISOString(),
        ...(error instanceof CancelledError ? { stage: 'cancelled' } : {}),
        error: error instanceof Error ? error.message : String(error) };
      if (tracked) this.update(next); else if (this.state.phase !== 'running') this.state = next;
      throw error;
    }
  }

  private async execute(
    operation: string,
    options: SemanticOptions,
    observed?: (fingerprint: string, partial?: boolean) => void,
    reusableFingerprint?: string,
    reusableDocuments?: Record<string, string>,
    context: ExecutionContext = { selection: this.selection, managedDocuments: this.managedDocuments, signal: this.controller?.signal },
  ): Promise<SemanticResult> {
    const selection = context.selection;
    const selectedProfile = selection?.profiles.find(profile => profile.id === (options.profile ?? 'multilingual'));
    const model = selectedProfile?.directory ?? (options.profile === 'code' ? process.env.KIMONO_CODE_MODEL_DIR : process.env.KIMONO_MODEL_DIR);
    if (!model) throw new Error(options.profile === 'code'
      ? 'Code semantic search requires KIMONO_CODE_MODEL_DIR with model.onnx, tokenizer.json and model.json.'
      : 'Semantic search requires KIMONO_MODEL_DIR with model.onnx, tokenizer.json and model.json. Use the Kimono Docker image or install a local model.');
    const maintenance = operation === 'update' || operation === 'rebuild' || operation === 'compact';
    const parent = this.knowledge.searchIndex.directory;
    const cache = selection ? path.join(parent, 'semantic-models', selection.signature, selection.generation ?? 'initial', selectedProfile!.id)
      : path.join(parent, options.profile === 'code' ? 'semantic-code' : 'semantic');
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const knowledge = this.knowledge;
    const tracked = maintenance;
    let profileFingerprint: string | undefined;
    let manifest: SemanticManifest | undefined;
    if (operation === 'update') {
      const profile = await invokeSemantic({ operation: 'profile', model, cache }, this.knowledge.root,
        this.workerStatusChanged);
      if (!record(profile) || profile.engine !== 'embsearch-core' || typeof profile.fingerprint !== 'string'
        || !/^[a-f0-9]{64}$/.test(profile.fingerprint)) throw new Error('Invalid semantic model profile response');
      profileFingerprint = profile.fingerprint;
      manifest = await readSemanticManifest(cache);
    }

    const expectedPaths = operation === 'update' && reusableFingerprint !== undefined
      && knowledge.isInitialized && (!options.profile || selection)
      ? knowledge.list().filter(entry => within(entry.path, options.syncPaths)
        && (selectedProfile ? selectedProfile.scope === 'all'
          || isCodeSource(entry.path) === (selectedProfile.scope === 'code')
          : options.profile !== 'code' || codeSource.test(entry.path)))
        .map(entry => entry.path).sort()
      : undefined;
    const manifestPaths = manifest ? Object.keys(manifest.documents).sort() : undefined;
    let raw: unknown;
    const reusedFreshIndex = operation === 'update' && reusableFingerprint !== undefined
      && (!options.profile || selection) && !options.syncPaths && manifest?.complete === true
      && manifest.model === profileFingerprint && manifest.generation !== ''
      && expectedPaths !== undefined && manifestPaths !== undefined
      && expectedPaths.length === manifestPaths.length
      && expectedPaths.every((file, index) => file === manifestPaths[index]);
    if (reusedFreshIndex) {
      if (context.managedDocuments && manifest) Object.assign(context.managedDocuments, manifest.documents);
      observed?.(reusableFingerprint);
      raw = await invokeSemantic({ operation: 'stats', model, cache }, this.knowledge.root, this.workerStatusChanged);
    } else {
      if (maintenance && !options.refreshed) await knowledge.refresh(options.syncPaths);
    }
    if (operation === 'search' && knowledge.immutable) {
      try {
        await readFile(path.join(cache, 'state.json'), 'utf8');
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
        // Concurrent first searches of an unseeded snapshot share one index build.
        let seeding = this.seeding.get(cache);
        if (!seeding) {
          seeding = this.execute('update', { ...options, refreshed: true }, undefined, undefined, undefined,
            { selection }).then(() => undefined).finally(() => this.seeding.delete(cache));
          this.seeding.set(cache, seeding);
        }
        await seeding;
      }
    }
    const selected = knowledge.list().filter(entry => within(entry.path, options.syncPaths))
      .filter(entry => selectedProfile ? selectedProfile.scope === 'all'
        || isCodeSource(entry.path) === (selectedProfile.scope === 'code')
        : options.profile !== 'code' || codeSource.test(entry.path))
      .sort((a, b) => a.path.localeCompare(b.path));
    let incremental = reusedFreshIndex;
    let deletedPaths: string[] = [];
    let previousDocuments: Record<string, string> = {};
    if (operation === 'update' && !reusedFreshIndex) {
      if (manifest?.complete && manifest.model === profileFingerprint && manifest.generation
        && Object.values(manifest.documents).every(value => /^[a-f0-9]{64}$/.test(value))) {
        incremental = true;
        previousDocuments = manifest.documents;
        const selectedPaths = new Set(selected.map(entry => entry.path));
        deletedPaths = Object.keys(previousDocuments).filter(file => within(file, options.syncPaths)
          && !selectedPaths.has(file));
      }
    }
    const selectedPaths = new Set(selected.map(entry => entry.path));
    const reusableDocumentFingerprints = incremental && reusableDocuments
      ? Object.fromEntries(Object.entries(reusableDocuments)
        .filter(([file, digest]) => selectedPaths.has(file)
          && previousDocuments[file] === digest))
      : {};
    if (tracked && !reusedFreshIndex) {
      const corpusBytes = options.syncPaths ? 0 : knowledge.corpusStatus.bytes;
      this.state.stage = 'reading_documents';
      this.state.files = { completed: 0, total: selected.length };
      this.state.estimatedTokens = { completed: 0, total: estimateTokens(corpusBytes) };
      this.persist();
    }
    const counted = (bytes: number) => {
      if (!tracked || !this.state.files || !this.state.estimatedTokens) return;
      this.state.files.completed++;
      this.state.estimatedTokens.completed += estimateTokens(bytes);
      this.state.estimatedTokens.total = Math.max(this.state.estimatedTokens.total, this.state.estimatedTokens.completed);
      this.persist(false);
    };
    let indexedFingerprint: string | undefined;
    let readSkipped = false;
    const managedDocuments = context.managedDocuments;
    const signal = context.signal;
    async function* documents() {
      let bytes = 0;
      const currentDocuments: Record<string, string> = {};
      for (const entry of selected) {
        if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new CancelledError();
        const reusable = reusableDocumentFingerprints[entry.path];
        if (reusable) {
          currentDocuments[entry.path] = reusable;
          if (managedDocuments) managedDocuments[entry.path] = reusable;
          counted(0);
          continue;
        }
        // An unreadable document is traced and skipped; it must not abort the whole run.
        const document = await knowledge.tryRead(entry.id);
        if (!document) { readSkipped = true; counted(0); continue; }
        const { content } = document;
        const size = Buffer.byteLength(content);
        bytes += size;
        counted(size);
        if (bytes > knowledge.config.maxCorpusBytes) throw new Error('Semantic corpus exceeds maxCorpusBytes; narrow include/exclude in the host config.');
        const digest = createHash('sha256').update(JSON.stringify([entry.kind, content])).digest('hex');
        currentDocuments[entry.path] = digest;
        if (managedDocuments) managedDocuments[entry.path] = digest;
        if (incremental && previousDocuments[entry.path] === digest) continue;
        yield { path: entry.path, kind: entry.kind, content };
      }
      indexedFingerprint = semanticBasisFingerprint(currentDocuments);
    }
    const payload = {
      operation, model, cache,
      ...(operation === 'update' ? { incremental, deletedPaths } : {}),
      ...Object.fromEntries(Object.entries(options).filter(([key]) => key !== 'profile')),
    };
    if (!reusedFreshIndex) {
      raw = await invokeSemantic(payload, this.knowledge.root, this.workerStatusChanged, (progress) => {
        // A read only learns the runtime: its stages must not overwrite a maintenance run's progress.
        if (!maintenance) {
          if (progress.runtime) this.state.runtime = progress.runtime;
          return;
        }
        if (progress.stage === 'document_embedding' && this.state.stage === progress.stage
          && (this.state.progress?.completed ?? 0) > progress.completed) return;
        this.state.progress = { completed: progress.completed, total: progress.total };
        if (progress.stage) this.state.stage = progress.stage;
        if (progress.runtime) this.state.runtime = progress.runtime;
        if (progress.batchMs !== undefined) this.state.batchMs = progress.batchMs;
        if (tracked && progress.stage !== 'document_embedding') this.persist(false);
        if (!tracked || progress.stage !== 'document_embedding') return;
        if (progress.completed === 0 || !this.embeddingStarted) this.embeddingStarted = Date.now();
        this.state.embedded = { completed: progress.completed, total: progress.total };
        const seconds = (Date.now() - this.embeddingStarted) / 1000;
        if (progress.completed > 0 && seconds > 0) {
          const rate = progress.completed / seconds;
          this.state.chunksPerSecond = Math.round(rate * 10) / 10;
          this.state.etaSeconds = Math.ceil((progress.total - progress.completed) / rate);
        }
        this.persist(progress.completed === progress.total);
      }, operation === 'search' ? 60_000 : 3_600_000, maintenance ? documents() : undefined, maintenance ? signal : undefined);
    }
    if (!record(raw) || raw.engine !== 'embsearch-core' || typeof raw.model !== 'string'
      || typeof raw.version !== 'string' || typeof raw.chunks !== 'number'
      || !Number.isSafeInteger(raw.chunks) || raw.chunks < 0 || typeof raw.embedded !== 'number'
      || !Number.isSafeInteger(raw.embedded) || raw.embedded < 0 || raw.embedded > raw.chunks
      || !Array.isArray(raw.results) || raw.count !== raw.results.length) throw new Error('Invalid semantic engine response');
    const skippedChunks = raw.skippedChunks ?? 0;
    const runtime = readRuntime(raw.runtime);
    if (runtime) this.state.runtime = runtime;
    if (typeof skippedChunks !== 'number' || !Number.isSafeInteger(skippedChunks) || skippedChunks < 0) {
      throw new Error('Invalid semantic skipped chunk count');
    }
    if (skippedChunks > 0) console.error(`Kimono: ${skippedChunks} semantic passages could not be embedded; lexical and metadata retrieval remain available`);
    if (indexedFingerprint) observed?.(indexedFingerprint, skippedChunks > 0 || readSkipped);
    const results: SemanticResult['results'] = raw.results.map((hit: unknown) => {
      if (!record(hit) || typeof hit.path !== 'string' || !Number.isInteger(hit.line)
        || typeof hit.line !== 'number' || hit.line < 1 || typeof hit.score !== 'number'
        || !Number.isFinite(hit.score) || typeof hit.excerpt !== 'string') throw new Error('Invalid semantic hit');
      const entry = this.knowledge.list(options.kind).find((item) => item.path === hit.path && (!options.paths || options.paths.includes(item.path)));
      if (!entry) throw new Error(`Semantic engine returned an out-of-scope document: ${hit.path}`);
      return { ...entry, line: hit.line, score: hit.score, excerpt: hit.excerpt };
    });
    if (results.length > (options.limit ?? 25)) throw new Error('Semantic engine exceeded the result limit');
    const changes = changeReport(raw.changes, options.syncPaths);
    if ((raw.indexVersion !== undefined && typeof raw.indexVersion !== 'string')
      || (raw.chunkerVersion !== undefined && typeof raw.chunkerVersion !== 'string')
      || (raw.candidatesExamined !== undefined && (!Number.isSafeInteger(raw.candidatesExamined)
        || Number(raw.candidatesExamined) < 0 || Number(raw.candidatesExamined) > 4096))
      || (raw.hotIndexes !== undefined && (!Number.isSafeInteger(raw.hotIndexes)
        || Number(raw.hotIndexes) < 0 || Number(raw.hotIndexes) > 4))
      || (raw.hotIndexEstimatedBytes !== undefined && (!Number.isSafeInteger(raw.hotIndexEstimatedBytes)
        || Number(raw.hotIndexEstimatedBytes) < 0 || Number(raw.hotIndexEstimatedBytes) > 512 * 1024 * 1024))) {
      throw new Error('Invalid semantic index diagnostics');
    }
    return {
      engine: 'embsearch-core', model: raw.model, version: raw.version,
      chunks: raw.chunks, embedded: raw.embedded, count: results.length, results,
      ...(typeof raw.indexVersion === 'string' ? { indexVersion: raw.indexVersion } : {}),
      ...(typeof raw.chunkerVersion === 'string' ? { chunkerVersion: raw.chunkerVersion } : {}),
      ...(typeof raw.candidatesExamined === 'number' ? { candidatesExamined: raw.candidatesExamined } : {}),
      ...(typeof raw.hotIndexes === 'number' ? { hotIndexes: raw.hotIndexes } : {}),
      ...(typeof raw.hotIndexEstimatedBytes === 'number' ? { hotIndexEstimatedBytes: raw.hotIndexEstimatedBytes } : {}),
      ...(raw.skippedChunks !== undefined ? { skippedChunks } : {}),
      ...(runtime ? { runtime } : {}),
      changes,
    };
  }
}

function embeddingResult(raw: Record<string, unknown>, vector: unknown, usage: 'query' | 'document'): EmbeddingResult {
  if (raw.engine !== 'embsearch-core' || typeof raw.version !== 'string'
    || typeof raw.model !== 'string' || raw.usage !== usage || typeof raw.normalized !== 'boolean'
    || typeof raw.dimensions !== 'number' || !Number.isSafeInteger(raw.dimensions) || raw.dimensions < 1
    || typeof raw.maxTokens !== 'number' || !Number.isSafeInteger(raw.maxTokens) || raw.maxTokens < 1
    || !Array.isArray(vector) || vector.length !== raw.dimensions
    || !vector.every((value: unknown): value is number => typeof value === 'number' && Number.isFinite(value))) {
    throw new Error('Invalid embedding engine response');
  }
  return { engine: 'embsearch-core' as const, version: raw.version, model: raw.model, usage,
    dimensions: raw.dimensions, normalized: raw.normalized, maxTokens: raw.maxTokens, vector,
    ...(raw.backend === 'onnx' || raw.backend === 'model2vec' ? { backend: raw.backend } : {}),
    ...(typeof raw.truncation === 'boolean' ? { truncation: raw.truncation } : {}),
    ...(raw.runtime ? { runtime: readRuntime(raw.runtime) } : {}) };
}

const runtimeSelections = new Map<string, Promise<SemanticRuntime | undefined>>();

/** One symbol of a code-graph/1 file analysis (schemas/code-graph-1.schema.json `symbol`). */
export interface CodeSymbol {
  name: string;
  kind: string;
  range: { start: number; end: number };
  parent?: string;
  signature?: string;
}

/** One outgoing reference of a code-graph/1 file analysis (schemas/code-graph-1.schema.json `reference`). */
export interface CodeReference {
  to: string[];
  kind: string;
  weak?: true;
  confidence: 'explicit' | 'import' | 'local' | 'name';
  line: number;
  from?: string;
}

/** Raw per-file analysis (code-graph/1 `fileAnalysis`): symbols, link references and calls, unresolved against the graph. */
export interface FileAnalysis {
  path: string;
  language: string;
  symbols: CodeSymbol[];
  references: CodeReference[];
  /** Names the file calls or includes that no file of the workspace defines: a later definition concerns it. */
  unknown?: string[];
  /** The analyser broke on this file: nothing is known of its content. */
  failed?: true;
}

export interface AnalyzeOptions {
  /** Working directory of the native process (defaults to the current directory). */
  cwd?: string;
  /** Model directory: when set and the persistent worker is enabled, the request reuses that worker. */
  model?: string;
  /** Repository paths used to check call and link targets; defaults to the analysed documents. */
  files?: string[];
  /** Symbols of files outside the request, for call resolution (incremental analysis). */
  context?: ReadonlyArray<{ path: string; symbols: readonly CodeSymbol[] }>;
  signal?: AbortSignal;
  timeout?: number;
  /** Content bytes per native request. */
  batchBytes?: number;
}

/**
 * Analyses repository files with the native worker (`operation: analyze`). Paths are repository-relative.
 * Files without a grammar or under a hidden path get no analysis. When the documents need several native requests,
 * a first pass reads their symbols alone and each batch then gets those of the others, so calls resolve as in a
 * single request. A file that breaks the analyser is answered as `failed`, without a word on the others.
 */
export async function analyzeFiles(
  documents: ReadonlyArray<{ path: string; content: string }>, options: AnalyzeOptions = {},
): Promise<FileAnalysis[]> {
  const budget = options.batchBytes ?? 8 * 1024 * 1024;
  const batches: Array<Array<{ path: string; content: string }>> = [];
  let size = 0;
  for (const document of documents) {
    const bytes = Buffer.byteLength(document.content);
    if (!batches.length || size + bytes > budget && batches.at(-1)!.length) { batches.push([]); size = 0; }
    batches.at(-1)!.push({ path: document.path, content: document.content });
    size += bytes;
  }
  const files = options.files ?? documents.map(document => document.path);
  const failed = new Set<string>();
  const send = async (batch: Batch, given: Record<string, unknown>) =>
    readAnalyses(await invokeSemantic({ operation: 'analyze', ...(options.model ? { model: options.model } : {}),
      ...given, documents: batch }, options.cwd ?? process.cwd(), undefined, undefined, options.timeout, undefined, options.signal));
  const request = async (all: Batch, given: Record<string, unknown>) => {
    const batch = all.filter(document => !failed.has(document.path));
    if (!batch.length) return [];
    try { return await send(batch, given); }
    catch (error) {
      if (!processDied(error)) throw error;
      // An analyser that dies on an empty file is broken itself: no file is guilty.
      await send([{ path: batch[0]!.path, content: '' }], given);
      const culprits = await deadly(batch, part => send(part, given));
      // No file alone: the batch as a whole asks too much of this machine.
      if (!culprits.length) throw error;
      for (const document of culprits) failed.add(document.path);
      const rest = batch.filter(document => !failed.has(document.path));
      return rest.length ? send(rest, given) : [];
    }
  };
  // Sequential: one native process (or one worker queue slot) at a time.
  const analyses: FileAnalysis[] = [];
  try {
    const context = (options.context ?? []).map(symbolTable);
    if (batches.length === 1) analyses.push(...await request(batches[0]!, { files, context }));
    else {
      for (const batch of batches) context.push(...(await request(batch, { symbolsOnly: true })).filter(file => !file.failed).map(symbolTable));
      for (const batch of batches) {
        const inside = new Set(batch.map(document => document.path));
        analyses.push(...await request(batch, { files, context: context.filter(file => !inside.has(file.path)) }));
      }
    }
  } catch (error) {
    if (!processDied(error) || budget <= SMALLEST_BATCH) throw error;
    const smaller = await analyzeFiles(documents.filter(document => !failed.has(document.path)), { ...options, files, batchBytes: Math.ceil(budget / 8) });
    return [...smaller, ...[...failed].map(brokenAnalysis)];
  }
  return [...analyses, ...[...failed].map(brokenAnalysis)];
}

type Batch = ReadonlyArray<{ path: string; content: string }>;
/** Under this, cutting the batches again would not help a request that dies. */
const SMALLEST_BATCH = 64 * 1024;

const brokenAnalysis = (file: string): FileAnalysis => ({ path: file, language: 'unknown', symbols: [], references: [], failed: true });

/** The documents of a batch that make the native process die even alone, found by cutting it in eight again and again. */
async function deadly(batch: Batch, send: (part: Batch) => Promise<unknown>): Promise<Batch> {
  if (batch.length === 1) return batch;
  const found: Array<Batch[number]> = [];
  const size = Math.ceil(batch.length / 8);
  for (let start = 0; start < batch.length; start += size) {
    const part = batch.slice(start, start + size);
    try { await send(part); }
    catch (error) {
      if (!processDied(error)) throw error;
      found.push(...await deadly(part, send));
    }
  }
  return found;
}

/** What call resolution reads of another file: its symbols, with the signatures that count. */
const symbolTable = (file: { path: string; symbols: readonly CodeSymbol[] }) => ({ path: file.path,
  symbols: file.symbols.map(({ name, kind, range, parent, signature }) => {
    const decisive = decisiveSignature(file.path, signature);
    return { name, kind, range, ...(parent === undefined ? {} : { parent }), ...(decisive === undefined ? {} : { signature: decisive }) };
  }) });

function readAnalyses(raw: unknown): FileAnalysis[] {
  if (!record(raw) || !Array.isArray(raw.analyses)
    || raw.failed !== undefined && !(Array.isArray(raw.failed) && raw.failed.every(file => typeof file === 'string'))) {
    throw new Error('Invalid semantic analyze response');
  }
  const broken = ((raw.failed ?? []) as string[]).map(brokenAnalysis);
  return raw.analyses.map((value: unknown) => {
    if (!record(value) || typeof value.path !== 'string' || typeof value.language !== 'string'
      || !Array.isArray(value.symbols) || !Array.isArray(value.references)
      || !value.symbols.every(symbol => record(symbol) && typeof symbol.name === 'string' && typeof symbol.kind === 'string'
        && record(symbol.range) && Number.isSafeInteger(symbol.range.start) && Number.isSafeInteger(symbol.range.end))
      || !value.references.every(reference => record(reference) && Array.isArray(reference.to) && reference.to.length > 0
        && reference.to.every(target => typeof target === 'string') && typeof reference.kind === 'string'
        && ['explicit', 'import', 'local', 'name'].includes(String(reference.confidence))
        && Number.isSafeInteger(reference.line))
      || value.unknown !== undefined && !(Array.isArray(value.unknown) && value.unknown.every(name => typeof name === 'string'))) {
      throw new Error('Invalid semantic file analysis');
    }
    return value as unknown as FileAnalysis;
  }).concat(broken);
}

async function invokeSemantic(
  payload: Record<string, unknown>, cwd: string,
  onWorkerStatus?: (status: SemanticWorkerStatus) => void,
  progress?: (value: { completed: number; total: number; stage?: string; batchMs?: number; runtime?: SemanticRuntime }) => void,
  timeout = 60_000,
  documents?: AsyncIterable<{ path: string; kind: string; content: string }>,
  signal?: AbortSignal,
): Promise<unknown> {
  const diagnostics = nativeDiagnostics();
  const workingDirectoryExists = await stat(cwd).then(info => {
    if (!info.isDirectory()) throw new Error(`Semantic working directory is not a directory: ${cwd}`);
    return true;
  }).catch(error => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  });
  const workingDirectory = workingDirectoryExists ? cwd : process.cwd();
  const temporary = await mkdtemp(path.join(tmpdir(), 'kimono-semantic-request-'));
  let finishSelection: ((value: SemanticRuntime | undefined) => void) | undefined;
  // `analyze` needs no model: without one it runs one-shot instead of requiring the persistent worker.
  const useWorker = semanticWorkerEnabled() && (payload.operation !== 'analyze' || typeof payload.model === 'string');
  const workerModel = typeof payload.model === 'string' ? path.resolve(cwd, payload.model) : undefined;
  const requestPayload = (useWorker || !workingDirectoryExists) && workerModel
    ? { ...payload, model: workerModel } : payload;
  const key = JSON.stringify([requestPayload.model, ...['KIMONO_SEMANTIC_BIN', 'ORT_DYLIB_PATH',
    'KIMONO_SEMANTIC_WORKERS', 'KIMONO_SEMANTIC_THREADS', 'KIMONO_SEMANTIC_BATCH',
    'KIMONO_SEMANTIC_CPU_PERCENT', 'KIMONO_SEMANTIC_MEMORY_PERCENT'].map(name => process.env[name])]);
  try {
    const request = path.join(temporary, 'request.json');
    if (documents) {
      const handle = await open(request, 'wx', 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(requestPayload).slice(0, -1)},"documents":[`);
        let first = true;
        for await (const document of documents) {
          await handle.writeFile(`${first ? '' : ','}${JSON.stringify(document)}`);
          first = false;
        }
        await handle.writeFile(']}');
      } finally { await handle.close(); }
    } else await writeFile(request, JSON.stringify(requestPayload), { mode: 0o600 });
    let stderrBuffer = '';
    const handleStderr = (chunk: string) => {
      stderrBuffer += chunk;
      let newline: number;
      while ((newline = stderrBuffer.indexOf('\n')) >= 0) {
        const line = stderrBuffer.slice(0, newline);
        stderrBuffer = stderrBuffer.slice(newline + 1);
        diagnostics.line(line);
        if (!line.startsWith('KIMONO_PROGRESS ')) continue;
        try {
          const value: unknown = JSON.parse(line.slice(16));
          if (record(value) && typeof value.completed === 'number' && typeof value.total === 'number'
            && Number.isSafeInteger(value.completed) && Number.isSafeInteger(value.total)
            && value.completed >= 0 && value.total >= value.completed) {
            progress?.({ completed: value.completed, total: value.total,
              ...(value.runtime ? { runtime: readRuntime(value.runtime) } : {}),
              ...(typeof value.batchMs === 'number' && Number.isFinite(value.batchMs) && value.batchMs >= 0
                ? { batchMs: value.batchMs } : {}),
              ...(typeof value.phase === 'string' ? { stage: value.phase.slice(0, 64) } : {}) });
          } else console.error('Invalid semantic progress event');
        } catch (error) {
          console.error('Invalid semantic progress JSON:', error instanceof Error ? error.message : String(error));
        }
      }
      if (stderrBuffer.length > 64 * 1024) {
        stderrBuffer = '';
        console.error('Kimono: oversized semantic diagnostic line omitted');
      }
    };
    const automatic = !process.env.KIMONO_SEMANTIC_DEVICE || process.env.KIMONO_SEMANTIC_DEVICE === 'auto';
    let selected: SemanticRuntime | undefined;
    if (!useWorker) {
      while (automatic && runtimeSelections.has(key)) {
        selected = await runtimeSelections.get(key);
        if (selected) break;
      }
      if (automatic && !selected) {
        runtimeSelections.set(key, new Promise(resolve => { finishSelection = resolve; }));
      }
    }
    let raw: unknown;
    if (useWorker) {
      if (!workerModel) throw new Error('Persistent semantic worker requires a model directory');
      const worker = semanticWorkerFor(workerModel, workingDirectory, process.env, onWorkerStatus);
      raw = await worker.request(request, automatic && !worker.ready ? Math.max(timeout, 120_000) : timeout, handleStderr, signal,
        semanticLane(payload.operation));
    } else {
      const response = await runProcess(process.env.KIMONO_SEMANTIC_BIN ?? 'kimono-semantic',
        [request], workingDirectory, [0], automatic && !selected ? Math.max(timeout, 120_000) : timeout, handleStderr,
        selected ? { ...process.env, KIMONO_SEMANTIC_DEVICE: selected.executionProvider } : process.env,
        // An analysis answers with every symbol and reference of its batch: several times the source it read.
        (payload.operation === 'analyze' ? 256 : 4) * 1024 * 1024, true, signal);
      raw = JSON.parse(response.stdout);
    }
    if (record(raw)) {
      const runtime = readRuntime(raw.runtime);
      if (runtime) {
        if (selected) runtime.benchmarks = selected.benchmarks;
        raw.runtime = runtime;
        finishSelection?.(runtime);
        finishSelection = undefined;
      }
    }
    return raw;
  } catch (error) {
    // Whatever the transport reports (killed child, worker queue), a requested stop surfaces as one recognizable error.
    if (signal?.aborted && signal.reason instanceof Error) throw signal.reason;
    throw error;
  } finally {
    diagnostics.flush();
    if (finishSelection) {
      runtimeSelections.delete(key);
      finishSelection(undefined);
    }
    await rm(temporary, { recursive: true, force: true });
  }
}

function readRuntime(value: unknown): SemanticRuntime | undefined {
  if (value === undefined) return undefined;
  if (!record(value) || !['cpu', 'cuda', 'coreml'].includes(String(value.executionProvider))
    || typeof value.gpuExecutionVerified !== 'boolean'
    || ![value.workers, value.threads, value.batch].every(count => typeof count === 'number' && Number.isSafeInteger(count) && count > 0)
    || !Array.isArray(value.benchmarks)) throw new Error('Invalid semantic runtime response');
  const benchmarks = value.benchmarks.map((item: unknown) => {
    if (!record(item) || !['cpu', 'cuda', 'coreml'].includes(String(item.executionProvider))
      || !(item.medianMs === null || typeof item.medianMs === 'number' && Number.isFinite(item.medianMs) && item.medianMs > 0)
      || !(item.error === null || typeof item.error === 'string')
      || (item.medianMs === null) === (item.error === null)) throw new Error('Invalid semantic device benchmark');
    return { executionProvider: String(item.executionProvider), medianMs: item.medianMs, error: item.error };
  });
  let resources: SemanticRuntime['resources'];
  if (value.resources !== undefined) {
    const raw = value.resources;
    const keys = ['availableCpus', 'cpuPercent', 'cpuBudget', 'availableMemoryBytes',
      'memoryPercent', 'memoryBudgetBytes', 'estimatedMemoryBytes'];
    if (!record(raw) || !keys.every(key => typeof raw[key] === 'number' && Number.isSafeInteger(raw[key]) && raw[key] > 0)
      || Number(raw.cpuPercent) > 100 || Number(raw.memoryPercent) > 100
      || Number(raw.estimatedMemoryBytes) > Number(raw.memoryBudgetBytes)
      || Number(raw.memoryBudgetBytes) > Number(raw.availableMemoryBytes)) throw new Error('Invalid semantic resource budget');
    resources = {
      availableCpus: Number(raw.availableCpus), cpuPercent: Number(raw.cpuPercent), cpuBudget: Number(raw.cpuBudget),
      availableMemoryBytes: Number(raw.availableMemoryBytes), memoryPercent: Number(raw.memoryPercent),
      memoryBudgetBytes: Number(raw.memoryBudgetBytes), estimatedMemoryBytes: Number(raw.estimatedMemoryBytes),
    };
  }
  return { executionProvider: value.executionProvider as SemanticRuntime['executionProvider'],
    gpuExecutionVerified: value.gpuExecutionVerified, workers: Number(value.workers),
    threads: Number(value.threads), batch: Number(value.batch), benchmarks,
    ...(resources ? { resources } : {}) };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validModelInfo(value: unknown): value is Record<string, unknown> {
  if (!record(value) || value.engine !== 'embsearch-core' || typeof value.version !== 'string'
    || typeof value.model !== 'string' || typeof value.name !== 'string'
    || typeof value.dimensions !== 'number' || !Number.isSafeInteger(value.dimensions) || value.dimensions < 1
    || typeof value.normalized !== 'boolean' || typeof value.maxTokens !== 'number'
    || !Number.isSafeInteger(value.maxTokens) || value.maxTokens < 1
    || !['mean', 'cls'].includes(String(value.pooling))
    || !(value.queryPrefix === null || typeof value.queryPrefix === 'string')
    || !(value.documentPrefix === null || typeof value.documentPrefix === 'string')
    || typeof value.compatibility !== 'string' || !record(value.sha256)) return false;
  for (const file of [value.backend === 'model2vec' ? 'model.safetensors' : 'model.onnx', 'tokenizer.json', 'model.json']) {
    const digest = value.sha256[file];
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return false;
  }
  return true;
}

/**
 * Reciprocal-rank fusion of embedding profiles (k = 60). A tie (the n-th passage of two profiles) keeps the order of
 * the lists, then each list's own order: never the file name, which used to put `CHANGELOG.md`, `README*` and `docs/`
 * before `src/`. Planned search splits the result back per profile and re-fuses it with its own weights.
 */
function fuseByRank(lists: ReadonlyArray<SemanticResult['results']>, limit: number): SemanticResult['results'] {
  const fused = new Map<string, { result: SemanticResult['results'][number]; list: number; rank: number }>();
  lists.forEach((results, list) => results.forEach((result, rank) => {
    const key = `${result.path}:${result.line}`, prior = fused.get(key);
    fused.set(key, prior ? { ...prior, result: { ...prior.result, score: prior.result.score + 1 / (60 + rank + 1) } }
      : { result: { ...result, score: 1 / (60 + rank + 1) }, list, rank });
  }));
  return [...fused.values()].sort((a, b) => b.result.score - a.result.score || a.rank - b.rank || a.list - b.list)
    .slice(0, limit).map(item => item.result);
}

function combineProfiles(profiles: SemanticResult[], limit: number): SemanticResult {
  const first = profiles[0];
  if (!first) throw new Error('No embedding profile selected.');
  if (profiles.length === 1) return first;
  const results = fuseByRank(profiles.map(profile => profile.results), limit);
  const paths = (kind: keyof ChangeReport) => [...new Set(profiles.flatMap(profile => profile.changes[kind]))].sort();
  return { ...first, model: profiles.map(profile => profile.model).join('+'),
    version: profiles.map(profile => profile.version).join('+'),
    chunks: profiles.reduce((sum, profile) => sum + profile.chunks, 0),
    embedded: profiles.reduce((sum, profile) => sum + profile.embedded, 0),
    skippedChunks: profiles.reduce((sum, profile) => sum + (profile.skippedChunks ?? 0), 0),
    count: results.length, results, changes: { added: paths('added'), modified: paths('modified'), deleted: paths('deleted') } };
}

async function readSemanticManifest(cache: string): Promise<SemanticManifest | undefined> {
  let contents: string;
  try { contents = await readFile(path.join(cache, 'state.json'), 'utf8'); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
  let value: unknown;
  try { value = JSON.parse(contents); }
  catch (error) { throw new Error('Invalid semantic index manifest JSON', { cause: error }); }
  if (!record(value) || typeof value.generation !== 'string'
    || value.generation !== '' && !/^store-[a-f0-9]{24}$/.test(value.generation)
    || typeof value.model !== 'string' || !/^[a-f0-9]{64}$/.test(value.model)
    || value.index_version !== undefined && (typeof value.index_version !== 'string' || !value.index_version)
    || !record(value.documents) || !record(value.chunks)) {
    throw new Error('Invalid semantic index manifest');
  }
  const documents: Record<string, string> = {};
  for (const [file, digest] of Object.entries(value.documents)) {
    if (!file || path.posix.isAbsolute(file) || /[\\\0\r\n]/.test(file)
      || file.split('/').some(part => !part || part === '.' || part === '..')
      || typeof digest !== 'string') throw new Error('Invalid semantic document manifest');
    documents[file] = digest;
  }
  for (const [id, chunk] of Object.entries(value.chunks)) {
    if (!record(chunk) || typeof chunk.path !== 'string' || !chunk.path
      || path.posix.isAbsolute(chunk.path) || /[\\\0\r\n]/.test(chunk.path)
      || chunk.path.split('/').some(part => !part || part === '.' || part === '..')
      || !id.startsWith(`${chunk.path}#`) || !/^\d+$/.test(id.slice(chunk.path.length + 1))
      || typeof chunk.kind !== 'string' || !chunk.kind || typeof chunk.line !== 'number'
      || !Number.isSafeInteger(chunk.line) || chunk.line < 1 || typeof chunk.text !== 'string'
      || typeof chunk.hash !== 'string' || !/^[a-f0-9]{64}$/.test(chunk.hash)) {
      throw new Error('Invalid semantic chunk manifest');
    }
  }
  // Pre-v0.9 manifests have no index_version: validate them but require a full migration.
  const indexVersion = typeof value.index_version === 'string' ? value.index_version : '';
  if (!indexVersion) console.error('Kimono: legacy semantic manifest requires a full index migration.');
  const complete = indexVersion !== '' && Object.values(value.chunks).every(chunk =>
    record(chunk) && /^[a-f0-9]{64}$/.test(documents[String(chunk.path)] ?? ''));
  return {
    generation: value.generation, model: value.model, indexVersion,
    documents, chunks: value.chunks, complete,
  };
}

function changeReport(value: unknown, scopes?: string[]): ChangeReport {
  if (!record(value)) throw new Error('Invalid semantic synchronization report');
  for (const key of ['added', 'modified', 'deleted']) {
    const files = value[key];
    if (!Array.isArray(files) || !files.every(file => typeof file === 'string' && file
      && !path.isAbsolute(file) && !/[\\\0\r\n]/.test(file)
      && !file.split('/').some(part => !part || part === '..' || part === '.')
      && within(file, scopes))) throw new Error('Invalid semantic synchronization report');
  }
  return { added: value.added as string[], modified: value.modified as string[], deleted: value.deleted as string[] };
}
