import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AikidoKnowledgeBase, FileMetadata, VisibleFile } from './knowledge.js';
import { AikidoKnowledgeBase as KnowledgeBase, classify } from './knowledge.js';
import { isExtractedDocument } from './documents.js';
import { UserOverlay, validateOwner } from './overlay.js';
import { sourceSnapshot, basisFingerprint } from './index-basis.js';
import { currentPrincipal } from './principal.js';
import { currentIdentity, currentRequestContext, ForbiddenError } from './request-context.js';
import { readRemoteSourceMetadata } from './project-policy.js';
import { synchronizationPaths, within } from './synchronization.js';
import { clearSearchCache } from './search-cache.js';
import { releaseSnapshotGraph } from './graph-tools.js';
import { nestedRepositories, repositoryOf } from './repositories.js';
import { authorizeWorkRoot, checkpointWork, exclusiveWork, uncommittedWork, workDifferences, workIdle, workText, writeWork, type WorkChange, type WorkTarget, type WorkView } from './work-view.js';

interface SnapshotManifest {
  snapshotId: string;
  version: string;
  expiresAt: number;
  bytes: number;
  documents: number;
}

export interface KnowledgeSnapshot {
  readonly snapshotId: string;
  readonly version: string;
  /** Per-document basis fingerprint (index-basis format), when the snapshot is the plain ROOT (no staged overlay). */
  readonly basisVersion?: string;
  /** Source state at capture (index-basis snapshot), to tell whether a released snapshot is still current. */
  readonly sourceBasis?: string;
  /** Staged overlay entries merged at capture (owner snapshots), to detect the owner's own new staged edits. */
  readonly overlayBasis?: string;
  readonly expiresAt: string;
  readonly capturedAt: string;
  readonly provenance: {
    source: 'filesystem';
    head: string | null;
    branch: string | null;
    dirty: boolean | null;
    statusFingerprint: string | null;
    indexedSource: {
      gitUrl: string;
      branch: string;
      commit: string;
      syncedAt: string;
      indexedAt?: string;
      corpusFingerprint: string;
    } | null;
    /** Present when the snapshot merges the shared ROOT with a user's staged overlay. */
    overlay?: { owner: string; files: number };
    /** Present for a work view: the task worktree read over the shared index (read-only, never published). */
    work?: { root: string; files: number; method: 'git' | 'compare' };
  };
  readonly knowledge: AikidoKnowledgeBase;
  /** Files visible under the Kimono ignore rules (indexed or not), overlay-merged, sorted by path. */
  readonly structure: readonly VisibleFile[];
  /** Fingerprint of the structure (paths, idx flags, sizes): changes when files appear, vanish or change. */
  readonly structureVersion: string;
  readonly bytes: number;
  readonly documents: number;
  readonly paths?: string[];
  /** Work view: canonical worktree and fingerprint of its differences with ROOT. */
  readonly workRoot?: string;
  readonly workBasis?: string;
  uses: number;
  closing: boolean;
}

/**
 * How long one snapshot serves a user (KIMONO_SNAPSHOT_SCOPE):
 * - prompt (default): begin reuses the user's snapshot while searches keep coming (idle gap below
 *   KIMONO_SNAPSHOT_IDLE_MS), so a prompt, its swarm and delegated agents share one consistent corpus;
 * - session: reused for the server session, until its lifetime ends;
 * - call: legacy, every begin captures and every end disposes.
 * In prompt and session scopes, end only releases: the snapshot closes by itself once idle, and the next begin
 * after that closes it too. The lifetime slides with use, capped by KIMONO_SNAPSHOT_MAX_MS.
 */
export type SnapshotScope = 'prompt' | 'session' | 'call';
export function snapshotScope(): SnapshotScope {
  const value = process.env.KIMONO_SNAPSHOT_SCOPE || 'prompt';
  if (value !== 'prompt' && value !== 'session' && value !== 'call') throw new Error('KIMONO_SNAPSHOT_SCOPE must be prompt, session or call');
  return value;
}
function durationEnv(name: string, fallback: number): number {
  const value = Number(process.env[name] || fallback);
  if (!Number.isSafeInteger(value) || value < 1000 || value > 24 * 60 * 60 * 1000) throw new Error(`${name} must be 1000..86400000 ms`);
  return value;
}
interface SnapshotLease { snapshotId: string; holders: number; lastUsed: number }
/**
 * Work session (Pilotage PIL-43): one stable id for a task and all its sub-agents over one worktree. Reads resolve to
 * the current capture; writes go through Kimono (serialized per worktree, optimistic per file) and the next read of any
 * session of that worktree sees them (these sessions share one `work`). Edits made without Kimono are picked up by the
 * read of a changed file, a write conflict or the next begin. Closed when the last holder ends.
 */
interface WorkSession { id: string; key: string; label: string; owner?: string; work: WorkTarget; paths?: string[]; snapshotId: string; holders: number; stale: boolean;
  openedAt: number; lastUsed: number }
/** Closed session journal entry (lease expiry, explicit close, worktree gone): uncommitted files are listed, never committed. */
export interface ClosedSession { sessionId: string; label: string; reason: 'idle' | 'closed' | 'ended' | 'worktree-gone'; uncommitted: string[]; closedAt: string }
/** Inactivity lease of work sessions (PIL-33): renewed by every operation; 30 min by default. */
export const sessionIdleMs = () => durationEnv('KIMONO_SESSION_IDLE_MS', 30 * 60 * 1000);

export class SnapshotManager {
  private readonly snapshots = new Map<string, KnowledgeSnapshot>();
  /** One shared snapshot per user and path scope (prompt/session scopes). */
  private readonly leases = new Map<string, SnapshotLease>();
  private readonly sessions = new Map<string, WorkSession>();
  /** Closure journal; the owner is kept to show each caller only its own entries (never returned). */
  private readonly closed: (ClosedSession & { owner?: string })[] = [];
  private sessionSweeper: NodeJS.Timeout | undefined;
  private sweeper: NodeJS.Timeout | undefined;
  private readonly snapshotsRoot: string;
  private readonly cacheRoot: string;
  private pending: Promise<unknown> = Promise.resolve();

  constructor(private readonly source: AikidoKnowledgeBase) {
    this.cacheRoot = path.dirname(source.searchIndex.directory);
    this.snapshotsRoot = path.join(source.searchIndex.directory, 'snapshots');
  }

  async begin(paths?: string[], owner?: string, fresh = false, workRoot?: string, session?: string): Promise<Record<string, unknown>> {
    const scopes = synchronizationPaths(paths);
    const user = owner === undefined ? undefined : validateOwner(owner);
    if (workRoot !== undefined && user !== undefined) throw new Error('workRoot and owner cannot be combined');
    if (session !== undefined && (workRoot === undefined || !/^[\w.:-]{1,128}$/.test(session))) throw new Error('session needs workRoot and a label of 1-128 [A-Za-z0-9_.:-]');
    const work = workRoot === undefined ? undefined : await authorizeWorkRoot(this.source.root, workRoot, this.cacheRoot);
    if (work) await authorizeCallerWorkRoot(this.source.root, work.root);
    if (session !== undefined) return this.serial(() => this.joinSession(session, work!, scopes, fresh));
    const action = this.pending.then(() => this.lease(scopes, user, fresh, work));
    this.pending = action.then(() => undefined, () => undefined);
    return action;
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const action = this.pending.then(task);
    this.pending = action.then(() => undefined, () => undefined);
    return action;
  }

  private async captureWithRoom(paths?: string[], work?: WorkTarget): Promise<Record<string, unknown>> {
    await this.makeRoom();
    try { return await this.capture(paths, undefined, work); }
    catch (error) {
      if (!(error instanceof Error && /limit|exceed/i.test(error.message)) || !await this.evictReleased(Infinity)) throw error;
      return this.capture(paths, undefined, work);
    }
  }

  private async joinSession(label: string, work: WorkTarget, paths: string[] | undefined, fresh: boolean): Promise<Record<string, unknown>> {
    const owner = currentIdentity();
    // D-13: a session label belongs to the identity that opened it; nobody else joins it.
    if ([...this.sessions.values()].some(item => item.label === label && item.owner !== owner)) throw foreignSession(label);
    const key = JSON.stringify([owner ?? null, label, work.root, paths ?? null]);
    const existing = [...this.sessions.values()].find(item => item.key === key);
    if (existing) {
      existing.holders++;
      existing.lastUsed = Date.now();
      const current = this.snapshots.get(existing.snapshotId);
      if (fresh || existing.stale || !current || !await this.sourceUnchanged(current, paths, undefined, existing.work)) await this.recapture(existing);
      return { ...this.describeSession(existing), joined: true };
    }
    work = [...this.sessions.values()].find(item => item.work.root === work.root)?.work ?? work;
    const { changes } = work;
    const created = await this.captureWithRoom(paths, work);
    const now = Date.now();
    const item: WorkSession = { id: randomUUID(), key, label, owner, work, paths, snapshotId: String(created.snapshotId), holders: 1,
      stale: work.changes !== changes, openedAt: now, lastUsed: now };
    this.sessions.set(item.id, item);
    this.scheduleSessions();
    return { ...this.describeSession(item), joined: false };
  }

  /** Replaces the session capture; reads in flight finish on the previous one, which closes after them. */
  private async recapture(session: WorkSession): Promise<void> {
    const previous = this.snapshots.get(session.snapshotId);
    if (previous) { previous.closing = true; if (previous.uses === 0) await this.dispose(previous); }
    this.requireOpen(session);
    // Before the capture: a write that lands meanwhile marks it again.
    session.stale = false;
    let created: string;
    try { created = String((await this.captureWithRoom(session.paths, session.work)).snapshotId); }
    catch (error) { session.stale = true; throw error; }
    if (!this.sessions.has(session.id)) await this.dispose(this.snapshots.get(created)!);
    this.requireOpen(session);
    session.snapshotId = created;
  }

  private requireOpen(session: WorkSession): void {
    if (!this.sessions.has(session.id)) throw new Error(`Work session ${session.label} is closed`);
  }

  /** Every session of a worktree takes a new capture at its next read; `changed` paths are compared with the disk from now on. */
  private outdate(work: WorkTarget, changed: string[]): void {
    work.changes++;
    for (const file of changed) work.compared.add(file);
    for (const session of this.sessions.values()) if (session.work === work) session.stale = true;
  }

  private describeSession(session: WorkSession) {
    const snapshot = this.snapshots.get(session.snapshotId)!;
    return { ...this.describe(snapshot), snapshotId: session.id, sessionId: session.id, capture: session.snapshotId, holders: session.holders };
  }

  private requireSession(id: string): WorkSession {
    const session = this.sessions.get(id);
    if (!session) throw new Error('write and checkpoint need a work session id (begin with session and workRoot)');
    ownSession(session);
    session.lastUsed = Date.now();
    return session;
  }

  /** Writes through the session: serialized per worktree, optimistic per file; the next read sees the result. */
  async write(id: string, changes: WorkChange[]): Promise<Record<string, unknown>> {
    const session = this.requireSession(id);
    if (!Array.isArray(changes) || !changes.length || changes.length > 2000) throw new Error('changes must hold 1-2000 entries');
    let result: Awaited<ReturnType<typeof writeWork>> | undefined;
    try { result = await exclusiveWork(session.work, () => writeWork(session.work.root, changes)); }
    finally {
      // Git does not list the new files of a plain copy.
      this.outdate(session.work, [...result?.conflicts ?? [], ...session.work.worktree ? [] : result?.written ?? []].map(item => item.path));
    }
    return { operation: 'write', sessionId: id, ...result };
  }

  /** Commits one complete step of an agent in the session worktree (local commit, never pushed). */
  async checkpoint(id: string, agent: string, message: string): Promise<Record<string, unknown>> {
    const session = this.requireSession(id);
    if (!session.work.worktree) throw new Error('checkpoint needs a Git worktree');
    return { operation: 'checkpoint', sessionId: id, ...await exclusiveWork(session.work, () => checkpointWork(session.work.root, agent, message)) };
  }

  /**
   * Shared snapshot of one user (trusted principal), overlay owner and path scope, reused only while the source corpus
   * (and the owner's overlay) is unchanged: documented behaviour holds, a begin after any change sees it, and a prompt
   * and its delegates stop opening and closing snapshots when nothing changed. A swarm that must stay on one corpus
   * while files change passes its snapshotId to delegates (search skill).
   */
  private async lease(paths?: string[], owner?: string, fresh = false, work?: WorkTarget,
    forced?: SnapshotScope): Promise<Record<string, unknown>> {
    const scope = forced ?? snapshotScope();
    if (scope === 'call') return this.capture(paths, owner, work);
    this.sweep();
    const key = JSON.stringify([currentPrincipal() ?? null, owner ?? null, paths ?? null, work?.root ?? null]);
    const lease = this.leases.get(key);
    const current = lease && this.snapshots.get(lease.snapshotId);
    const live = Boolean(lease && current && !current.closing && Date.now() < Date.parse(current.expiresAt));
    const idle = durationEnv('KIMONO_SNAPSHOT_IDLE_MS', 120_000);
    const recent = scope === 'session' || Boolean(lease && Date.now() - lease.lastUsed <= idle);
    // fresh: an explicit new capture (e.g. after an edit), which becomes the user's shared snapshot.
    if (!fresh && lease && current && live && recent && await this.sourceUnchanged(current, paths, owner, work)) {
      lease.holders++;
      this.touch(lease, current);
      return { ...this.describe(current), reused: true, scope };
    }
    // A held snapshot replaced by fresh stays readable for its holders until they end it or it idles out.
    // A replaced snapshot (changed corpus or fresh) that still has holders stays readable for them.
    if (lease && lease.holders > 0) {
      // Re-keyed: still ended by its holders and closed by the sweep, but no longer handed out by begin.
      this.leases.delete(key);
      this.leases.set(`${key}#replaced:${lease.snapshotId}`, lease);
    } else if (lease) await this.drop(key);
    await this.makeRoom();
    let created: Record<string, unknown>;
    try { created = await this.capture(paths, owner, work); }
    catch (error) {
      // Count and byte budgets are shared: retry once after closing every released snapshot.
      if (!(error instanceof Error && /limit|exceed/i.test(error.message)) || !await this.evictReleased(Infinity)) throw error;
      created = await this.capture(paths, owner, work);
    }
    this.leases.set(key, { snapshotId: String(created.snapshotId), holders: 1, lastUsed: Date.now() });
    this.schedule();
    return { ...created, reused: false, scope };
  }

  /** Cheap check (Git fast path; dirty trees reread only changed files) that the source still matches the capture. */
  private async sourceUnchanged(snapshot: KnowledgeSnapshot, paths?: string[], owner?: string, work?: WorkTarget): Promise<boolean> {
    if (!snapshot.sourceBasis) return false;
    try {
      if (work && (await this.workView(work, paths)).basis !== snapshot.workBasis) return false;
      // An owner snapshot merges that user's overlay: a newly staged edit must also give a fresh snapshot.
      if (owner !== undefined && JSON.stringify(await new UserOverlay(this.cacheRoot_(), owner, this.source.config).entries()) !== snapshot.overlayBasis) return false;
      // The capture state is the baseline: clean Git reads nothing, a dirty tree rereads only changed files.
      const before = JSON.parse(snapshot.sourceBasis) as Awaited<ReturnType<typeof sourceSnapshot>>;
      const after = await sourceSnapshot(this.source, paths, before);
      return after.basisFingerprint === before.basisFingerprint && after.configFingerprint === before.configFingerprint;
    } catch { return false; }
  }

  /** Slides the lifetime with use, never beyond KIMONO_SNAPSHOT_MAX_MS after capture. */
  private touch(lease: SnapshotLease, snapshot: KnowledgeSnapshot): void {
    lease.lastUsed = Date.now();
    const cap = Date.parse(snapshot.capturedAt) + durationEnv('KIMONO_SNAPSHOT_MAX_MS', 60 * 60 * 1000);
    const slid = Math.min(cap, Date.now() + this.source.config.snapshotTtlMs);
    if (slid > Date.parse(snapshot.expiresAt)) (snapshot as { expiresAt: string }).expiresAt = new Date(slid).toISOString();
  }

  /** Removes a lease and closes its snapshot (after in-flight uses). */
  private async drop(key: string): Promise<void> {
    const lease = this.leases.get(key);
    if (!lease) return;
    this.leases.delete(key);
    const snapshot = this.snapshots.get(lease.snapshotId);
    if (snapshot) { snapshot.closing = true; if (snapshot.uses === 0) await this.dispose(snapshot); }
  }

  /** Keeps the count under maxSnapshots by closing released snapshots, least recently used first. */
  private async makeRoom(): Promise<void> {
    const excess = this.snapshots.size - this.source.config.maxSnapshots + 1;
    if (excess > 0) await this.evictReleased(excess);
  }

  private async evictReleased(count: number): Promise<boolean> {
    const released = [...this.leases].filter(([, lease]) => lease.holders === 0)
      .sort(([, a], [, b]) => a.lastUsed - b.lastUsed).slice(0, count);
    for (const [key] of released) await this.drop(key);
    return released.length > 0;
  }

  /**
   * Guaranteed closing, whatever the clients do: a released snapshot closes once idle (session scope: at expiry);
   * a held one whose holder never ended (crashed or forgetful agent) after KIMONO_SNAPSHOT_HELD_IDLE_MS without use;
   * an expired one as soon as no search uses it.
   */
  private sweep(): void {
    const now = Date.now();
    const scope = snapshotScope();
    const idle = durationEnv('KIMONO_SNAPSHOT_IDLE_MS', 120_000);
    const heldIdle = durationEnv('KIMONO_SNAPSHOT_HELD_IDLE_MS', this.source.config.snapshotTtlMs);
    for (const [key, lease] of [...this.leases]) {
      const snapshot = this.snapshots.get(lease.snapshotId);
      const quiet = now - lease.lastUsed;
      if (!snapshot || now >= Date.parse(snapshot.expiresAt)
        || lease.holders === 0 && scope !== 'session' && quiet > idle
        || lease.holders > 0 && quiet > heldIdle) {
        this.leases.delete(key);
        if (snapshot) {
          snapshot.closing = true;
          if (snapshot.uses === 0) {
            const action = this.pending.then(() => this.dispose(snapshot));
            this.pending = action.then(() => undefined, () => undefined);
          }
        }
      }
    }
    if (!this.leases.size && this.sweeper) { clearInterval(this.sweeper); this.sweeper = undefined; }
  }

  private schedule(): void {
    if (this.sweeper) return;
    const every = Math.max(250, Math.min(30_000, Math.floor(durationEnv('KIMONO_SNAPSHOT_IDLE_MS', 120_000) / 4)));
    this.sweeper = setInterval(() => this.sweep(), every);
    this.sweeper.unref?.();
  }

  private leaseOf(snapshotId: string): [string, SnapshotLease] | undefined {
    return [...this.leases].find(([, lease]) => lease.snapshotId === snapshotId);
  }

  /** Closes every snapshot (server shutdown). */
  async closeAll(): Promise<void> {
    if (this.sweeper) { clearInterval(this.sweeper); this.sweeper = undefined; }
    if (this.sessionSweeper) { clearInterval(this.sessionSweeper); this.sessionSweeper = undefined; }
    this.sessions.clear();
    for (const key of [...this.leases.keys()]) await this.drop(key);
    for (const snapshot of [...this.snapshots.values()]) {
      snapshot.closing = true;
      if (snapshot.uses === 0) await this.dispose(snapshot);
    }
  }

  /** Differences of a task worktree with ROOT, limited to the begin paths and to files ROOT rules would index. */
  private async workView(work: WorkTarget, paths?: string[]): Promise<WorkView> {
    const entries = this.source.list().map(entry => entry.path).filter(file => within(file, paths));
    return workDifferences(this.source.root, work, entries, file => within(file, paths) && this.source.acceptsFile(file),
      nestedRepositories(this.source.config.repositories).map(repository => repository.path));
  }

  private async capture(paths?: string[], owner?: string, work?: WorkTarget): Promise<Record<string, unknown>> {
    const limits = this.source.config;
    await this.collectExpired();
    if (this.snapshots.size >= limits.maxSnapshots) throw new Error(`Snapshot limit reached (maximum ${limits.maxSnapshots}); end an unused snapshot`);

    await this.source.refresh();
    const before = await sourceSnapshot(this.source, paths);
    const visible = new Map((await this.source.visibleFiles(paths)).map(file => [file.path, file]));
    const entries = this.source.list().filter(entry => within(entry.path, paths)).sort((a, b) => a.path.localeCompare(b.path));
    const id = randomUUID();
    const directory = path.join(this.snapshotsRoot, id);
    const corpusRoot = path.join(directory, 'corpus');
    let bytes = 0;
    let documents = 0;
    const metadata = new Map<string, FileMetadata>();
    let snapshotCache: string | undefined;
    const inUseBytes = [...this.snapshots.values()].reduce((total, item) => total + item.bytes, 0);
    try {
      await mkdir(corpusRoot, { recursive: true, mode: 0o700 });
      const canonicalCache = await realpath(this.cacheRoot);
      const canonicalSnapshotRoot = await realpath(this.snapshotsRoot);
      if (!isWithin(canonicalCache, canonicalSnapshotRoot) || canonicalSnapshotRoot === canonicalCache) {
        throw new Error('Snapshot directory must remain inside the external cache');
      }
      const canonicalCorpus = await realpath(corpusRoot);
      if (!isWithin(canonicalSnapshotRoot, canonicalCorpus)) throw new Error('Snapshot corpus escaped its cache directory');

      // The user's staged overlay (replica workflow) is merged over the shared ROOT: puts replace or add files,
      // deletes hide them. Stability is still checked against the ROOT alone, so the shared state is what must not move.
      const overlay = owner === undefined ? undefined : new UserOverlay(this.cacheRoot_(), owner, this.source.config);
      const view = work ? await this.workView(work, paths) : undefined;
      // A work view reuses the overlay merge: worktree differences act as staged puts and deletes.
      const staged: Record<string, { op: string }> = view
        ? Object.fromEntries([...view.changes].map(([file, content]) => [file, { op: content === null ? 'delete' : 'put' }]))
        : overlay ? await overlay.entries() : {};
      const contentOf = async (file: string) => view ? view.changes.get(file) as string : (await overlay!.content(file)) as string;
      const stagedPaths = Object.keys(staged).filter(file => within(file, paths)).sort();
      const store = async (file: string, content: string) => {
        bytes += Buffer.byteLength(content);
        if (bytes > limits.snapshotMaxBytes) throw new Error(`Snapshot exceeds the ${limits.snapshotMaxBytes} byte corpus limit; use begin paths or raise snapshotMaxBytes`);
        if (inUseBytes + bytes > limits.snapshotsTotalBytes) throw new Error(`Active snapshots exceed the ${limits.snapshotsTotalBytes} byte total limit`);
        const destination = path.resolve(canonicalCorpus, file);
        if (!isWithin(canonicalCorpus, destination)) throw new Error(`Unsafe snapshot document path: ${file}`);
        await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
        await writeFile(destination, content, { mode: 0o600, flag: 'wx' });
        documents++;
      };

      const fingerprint = createHash('sha256');
      const documentFingerprints: Record<string, string> = {};
      const merged: Array<{ path: string; kind: string; content: string }> = [];
      const handled = new Set<string>();
      for (const entry of entries) {
        const document = await this.source.tryRead(entry.path);
        if (!document) continue;
        handled.add(entry.path);
        fingerprint.update(JSON.stringify([entry.path, entry.kind, document.content]));
        documentFingerprints[entry.path] = createHash('sha256').update(JSON.stringify([entry.kind, document.content])).digest('hex');
        const change = Object.hasOwn(staged, entry.path) ? staged[entry.path] : undefined;
        if (change?.op === 'delete') continue;
        const content = change ? await contentOf(entry.path) : document.content;
        await store(entry.path, content);
        if (!change && document.entry.metadata) metadata.set(entry.path, { ...document.entry.metadata });
        merged.push({ path: entry.path, kind: entry.kind, content });
      }
      for (const file of stagedPaths) {
        if (handled.has(file) || staged[file].op === 'delete') continue;
        const content = await contentOf(file);
        await store(file, content);
        merged.push({ path: file, kind: classify(file), content });
      }
      for (const file of stagedPaths) {
        if (staged[file].op === 'delete') visible.delete(file);
        else visible.set(file, { path: file, indexed: true, size: Buffer.byteLength(await contentOf(file)) });
      }
      const structure = [...visible.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
      const structureHash = createHash('sha256');
      for (const file of structure) structureHash.update(`${file.path}\0${file.indexed ? 1 : 0}\0${file.size ?? ''}\n`);
      const structureVersion = structureHash.digest('hex');

      const rootVersion = fingerprint.digest('hex');
      let version = rootVersion;
      if (stagedPaths.length) {
        const combined = createHash('sha256');
        for (const item of merged.sort((a, b) => a.path.localeCompare(b.path))) {
          combined.update(JSON.stringify([item.path, item.kind, item.content]));
        }
        version = combined.digest('hex');
      }
      const after = await sourceSnapshot(this.source, paths);
      if (JSON.stringify(before) !== JSON.stringify(after) || before.corpusFingerprint !== rootVersion) {
        throw new Error('Knowledge base changed while the snapshot was being captured; retry');
      }
      const remoteSource = paths ? null : await readRemoteSourceMetadata(this.source.searchIndex.directory);
      const indexedSource = remoteSource?.corpusFingerprint === version
        ? { ...remoteSource, corpusFingerprint: version }
        : null;

      // Preserve original paths while storing only canonical extracted UTF-8 text.
      const knowledge = new KnowledgeBase(corpusRoot, true, this.source.config, this.source.isMemoryRoot, true, metadata);
      snapshotCache = knowledge.searchIndex.directory;
      await knowledge.initialize();
      const basisVersion = stagedPaths.length ? undefined : basisFingerprint(documentFingerprints);
      await knowledge.semanticIndex.seedFrom(this.source.semanticIndex, version, basisVersion);
      const expiresAt = Date.now() + limits.snapshotTtlMs;
      const snapshot: KnowledgeSnapshot = {
        snapshotId: id,
        version,
        ...(basisVersion ? { basisVersion } : {}),
        sourceBasis: JSON.stringify(before),
        overlayBasis: JSON.stringify(staged),
        expiresAt: new Date(expiresAt).toISOString(),
        capturedAt: new Date().toISOString(),
        provenance: {
          source: 'filesystem',
          head: before.head,
          branch: before.branch,
          dirty: before.dirty,
          statusFingerprint: before.statusFingerprint,
          indexedSource,
          ...(overlay && stagedPaths.length ? { overlay: { owner: overlay.owner, files: stagedPaths.length } } : {}),
          ...(view ? { work: { root: view.root, files: stagedPaths.length, method: view.method } } : {}),
        },
        knowledge,
        structure,
        structureVersion,
        bytes,
        documents,
        ...(paths ? { paths } : {}),
        ...(view ? { workRoot: view.root, workBasis: view.basis } : {}),
        uses: 0,
        closing: false,
      };
      const manifest: SnapshotManifest = { snapshotId: id, version, expiresAt, bytes, documents };
      await writeFile(path.join(directory, 'snapshot.json'), JSON.stringify(manifest), { mode: 0o600, flag: 'wx' });
      this.snapshots.set(id, snapshot);
      return this.describe(snapshot);
    } catch (error) {
      if (snapshotCache) await this.removeArtifacts(directory, snapshotCache);
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  async end(snapshotId: string): Promise<Record<string, unknown>> {
    const session = this.sessions.get(snapshotId);
    if (session) {
      ownSession(session);
      session.holders = Math.max(0, session.holders - 1);
      if (session.holders > 0) return { operation: 'end', snapshotId, ended: true, retained: true, holders: session.holders };
      const entry = await this.closeSession(session, 'ended');
      return { operation: 'end', snapshotId, ended: true, closed: true, uncommitted: entry.uncommitted };
    }
    this.ownCapture(snapshotId);
    const snapshot = this.require(snapshotId);
    const leased = this.leaseOf(snapshotId);
    if (leased) {
      // Shared snapshot: release only; it closes once idle (or at the user's next begin after that).
      const [, lease] = leased;
      lease.holders = Math.max(0, lease.holders - 1);
      lease.lastUsed = Date.now();
      return { operation: 'end', snapshotId, ended: true, retained: true, holders: lease.holders,
        closesAfterIdleMs: snapshotScope() === 'session' ? null : durationEnv('KIMONO_SNAPSHOT_IDLE_MS', 120_000) };
    }
    snapshot.closing = true;
    if (snapshot.uses === 0) await this.dispose(snapshot);
    return { operation: 'end', snapshotId, ended: true };
  }

  /**
   * Closes a work session whatever its holders (task finished, failed or cancelled): explicit close by the host.
   * D-13: only the caller's sessions. An explicit session id of another identity is refused (403, like end and write);
   * by label, sessions of other identities are skipped silently, so a cleanup in a finally path (end, failure,
   * cancellation) never fails and never tells whether another identity uses the same label.
   */
  async close(sessionId: string | undefined, label?: string, workRoot?: string): Promise<Record<string, unknown>> {
    if (!sessionId && !label) throw new Error('close needs snapshotId, or session (with optional workRoot)');
    const explicit = sessionId ? this.sessions.get(sessionId) : undefined;
    if (explicit) ownSession(explicit);
    const owner = currentIdentity();
    const root = workRoot ? await realpath(workRoot).catch(() => workRoot) : undefined;
    const targets = [...this.sessions.values()].filter(item => item.owner === owner && (sessionId ? item.id === sessionId
      : item.label === label && (root === undefined || item.work.root === root || item.work.root === workRoot)));
    const closed = [];
    for (const item of targets) closed.push(await this.closeSession(item, 'closed'));
    return { operation: 'close', ...(sessionId ? { sessionId } : { session: label }), closed: closed.length > 0, known: closed.length > 0,
      sessions: closed.map(entry => entry.sessionId), uncommitted: [...new Set(closed.flatMap(entry => entry.uncommitted))] };
  }

  /**
   * The caller's open work sessions (label, worktree, holders, idle time) and recent closures with their uncommitted
   * files (D-13). Sessions of other identities are only counted (`otherSessions`), without label or path.
   */
  status(): Record<string, unknown> {
    const now = Date.now();
    const owner = currentIdentity();
    const all = [...this.sessions.values()];
    const mine = all.filter(item => item.owner === owner);
    return { operation: 'status', idleMs: sessionIdleMs(), otherSessions: all.length - mine.length,
      sessions: mine.map(item => ({ sessionId: item.id, label: item.label, workRoot: item.work.root, holders: item.holders,
        openedAt: new Date(item.openedAt).toISOString(), idleForMs: now - item.lastUsed, expiresInMs: Math.max(0, sessionIdleMs() - (now - item.lastUsed)) })),
      closed: this.closed.filter(entry => entry.owner === owner).slice(-20).map(({ owner: _owner, ...entry }) => entry) };
  }

  /** Lease sweep: closes sessions idle beyond the lease or whose worktree disappeared. */
  async sweepSessions(): Promise<void> {
    const now = Date.now();
    for (const session of [...this.sessions.values()]) {
      const gone = !await stat(session.work.root).then(() => true, () => false);
      if (gone) await this.closeSession(session, 'worktree-gone');
      else if (now - session.lastUsed > sessionIdleMs()) await this.closeSession(session, 'idle');
    }
    if (!this.sessions.size && this.sessionSweeper) { clearInterval(this.sessionSweeper); this.sessionSweeper = undefined; }
  }

  private scheduleSessions(): void {
    if (this.sessionSweeper) return;
    const every = Math.max(250, Math.min(60_000, Math.floor(sessionIdleMs() / 4)));
    this.sessionSweeper = setInterval(() => { void this.sweepSessions().catch(() => undefined); }, every);
    this.sessionSweeper.unref?.();
  }

  private async closeSession(session: WorkSession, reason: ClosedSession['reason']): Promise<ClosedSession> {
    if (!this.sessions.delete(session.id)) {
      const { owner: _owner, ...entry } = this.closed.find(item => item.sessionId === session.id)!;
      return entry;
    }
    await workIdle(session.work);
    const current = this.snapshots.get(session.snapshotId);
    if (current) { current.closing = true; if (current.uses === 0) await this.dispose(current); }
    // Never committed automatically: the journal keeps what was left for the person or the host to decide.
    const entry: ClosedSession = { sessionId: session.id, label: session.label, reason,
      uncommitted: reason === 'worktree-gone' ? [] : await uncommittedWork(session.work.root), closedAt: new Date().toISOString() };
    this.closed.push({ ...entry, owner: session.owner });
    if (this.closed.length > 100) this.closed.splice(0, this.closed.length - 100);
    if (entry.uncommitted.length) console.error(`Kimono work session ${session.label} closed (${reason}) with ${entry.uncommitted.length} uncommitted file(s)`);
    return entry;
  }

  /**
   * Bound sessions (K0b): the work session named by `x-kimono-work-session`, owned by the caller (D-13). Several
   * captures of one label and worktree (other paths) resolve to the most recently used; several worktrees are refused.
   */
  boundSession(label: string): string {
    const matches = [...this.sessions.values()].filter(item => item.label === label);
    if (!matches.length) throw new Error(`Work session ${label} is not open; the host opens it with aikido_snapshot begin (session, workRoot)`);
    const owned = matches.filter(item => item.owner === currentIdentity());
    if (!owned.length) throw foreignSession(label);
    if (owned.some(item => item.work !== owned[0]!.work)) throw new Error(`Work session ${label} is open on several worktrees; give the snapshotId of yours (aikido_snapshot status lists them)`);
    return owned.reduce((latest, item) => item.lastUsed > latest.lastUsed ? item : latest).id;
  }

  /** Session that a write or a checkpoint goes to: the explicit id, else the bound work session. */
  targetSession(explicit?: string): string {
    if (explicit !== undefined) return explicit;
    const label = currentRequestContext().workSession;
    if (label === undefined) throw new Error('snapshotId is required outside a bound work session');
    return this.boundSession(label);
  }

  /** True when the label names an open session that the caller does not own (transport-level 403). */
  isForeignSession(label: string): boolean {
    const owner = currentIdentity();
    return [...this.sessions.values()].some(item => item.label === label && item.owner !== owner);
  }

  /**
   * K0b snapshot resolution: explicit snapshotId, else the bound work session (request header), else the caller's
   * live snapshot (prompt scope, opened implicitly and released after the call). The action gets the id used.
   * `files`: see {@link withSnapshot}.
   */
  async withResolvedSnapshot<T>(explicit: string | undefined,
    action: (snapshot: KnowledgeSnapshot, snapshotId: string, source: 'explicit' | 'session' | 'implicit') => Promise<T>, files?: string[]): Promise<T> {
    if (explicit !== undefined) return this.withSnapshot(explicit, snapshot => action(snapshot, explicit, 'explicit'), files);
    const label = currentRequestContext().workSession;
    if (label !== undefined) {
      const id = this.boundSession(label);
      return this.withSnapshot(id, snapshot => action(snapshot, id, 'session'), files);
    }
    const id = String((await this.serial(() => this.lease(undefined, undefined, false, undefined, 'prompt'))).snapshotId);
    try {
      return await this.withSnapshot(id, snapshot => action(snapshot, id, 'implicit'));
    } finally {
      const leased = this.leaseOf(id);
      if (leased) leased[1].holders = Math.max(0, leased[1].holders - 1);
    }
  }

  /** `files`: paths the action reads; a work session first takes a new capture when one of them changed on disk. */
  async withSnapshot<T>(snapshotId: string, action: (snapshot: KnowledgeSnapshot) => Promise<T>, files: string[] = []): Promise<T> {
    const session = this.sessions.get(snapshotId);
    if (session) { ownSession(session); session.lastUsed = Date.now(); }
    else this.ownCapture(snapshotId);
    // A long session outlives one capture: an expired or written-to capture is replaced, the id stays.
    const due = (item: WorkSession) => item.stale || !this.snapshots.has(item.snapshotId)
      || Date.now() >= Date.parse(this.snapshots.get(item.snapshotId)!.expiresAt);
    const renew = async (item: WorkSession) => { if (due(item)) await this.serial(async () => { if (due(item)) await this.recapture(item); }); };
    if (session) {
      await renew(session);
      const changed = await this.changedOnDisk(session, files);
      if (changed.length) { this.outdate(session.work, changed); await renew(session); }
      this.requireOpen(session);
    }
    const snapshot = this.require(session ? session.snapshotId : snapshotId);
    if (snapshot.closing) throw new Error(`Snapshot ${snapshotId} has ended`);
    if (Date.now() >= Date.parse(snapshot.expiresAt)) {
      snapshot.closing = true;
      if (snapshot.uses === 0) await this.dispose(snapshot);
      throw new Error(`Snapshot ${snapshotId} has expired; begin a new snapshot`);
    }
    snapshot.uses++;
    const leased = this.leaseOf(snapshotId);
    if (leased) this.touch(leased[1], snapshot);
    try {
      return await action(snapshot);
    } finally {
      snapshot.uses--;
      if (snapshot.closing && snapshot.uses === 0) await this.dispose(snapshot);
    }
  }

  /** Which of these files of a session differ from its capture, among those its worktree shows. */
  private async changedOnDisk(session: WorkSession, files: string[]): Promise<string[]> {
    const snapshot = this.snapshots.get(session.snapshotId);
    if (!snapshot || !files.length) return [];
    const { root } = session.work;
    const shown = this.source.exclusionProbe(root);
    const compared = await Promise.all([...new Set(files)].map(async name => {
      const captured = await snapshot.knowledge.read(name).catch(() => undefined);
      // Neither carries the text of the file.
      if (captured && (captured.entry.metadata || isExtractedDocument(captured.entry.path))) return undefined;
      const file = captured?.entry.path ?? name.replaceAll('\\', '/').replace(/^\/+/, '');
      if (!captured && (!within(file, session.paths) || !this.source.acceptsFile(file))) return undefined;
      if (!captured) {
        const { exists, reason } = await shown(file);
        return exists && !reason && await workText(root, file) !== null ? file : undefined;
      }
      const text = await workText(root, file);
      if (text !== null) return text === captured.content ? undefined : file;
      // A nested repository without its own worktree is read from ROOT.
      const repository = repositoryOf(file, this.source.config.repositories);
      return repository && !await stat(path.join(root, repository, '.git')).then(() => true, () => false) ? undefined : file;
    }));
    return compared.filter(file => file !== undefined);
  }

  /** The capture of a session is as private as the session. */
  private ownCapture(snapshotId: string): void {
    for (const session of this.sessions.values()) if (session.snapshotId === snapshotId) ownSession(session);
  }

  private require(snapshotId: string): KnowledgeSnapshot {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(snapshotId)) {
      throw new Error('snapshotId must be a UUID returned by aikido_snapshot begin');
    }
    const snapshot = this.snapshots.get(snapshotId);
    if (!snapshot) throw new Error(`Snapshot ${snapshotId} is unknown or stale; begin a new snapshot`);
    return snapshot;
  }

  private cacheRoot_(): string {
    return this.source.searchIndex.directory;
  }

  private describe(snapshot: KnowledgeSnapshot) {
    return {
      operation: 'begin',
      snapshotId: snapshot.snapshotId,
      version: snapshot.version,
      structureVersion: snapshot.structureVersion,
      expiresAt: snapshot.expiresAt,
      capturedAt: snapshot.capturedAt,
      documents: snapshot.documents,
      bytes: snapshot.bytes,
      ...(snapshot.workRoot ? { workRoot: snapshot.workRoot } : {}),
      paths: snapshot.paths ?? null,
      limits: {
        maxBytes: this.source.config.snapshotMaxBytes,
        totalBytes: this.source.config.snapshotsTotalBytes,
        maxSnapshots: this.source.config.maxSnapshots,
        ttlMs: this.source.config.snapshotTtlMs,
      },
      provenance: snapshot.provenance,
    };
  }

  private async collectExpired(): Promise<void> {
    for (const snapshot of this.snapshots.values()) {
      if (Date.now() >= Date.parse(snapshot.expiresAt)) {
        snapshot.closing = true;
        if (snapshot.uses === 0) await this.dispose(snapshot);
      }
    }
    await mkdir(this.snapshotsRoot, { recursive: true, mode: 0o700 });
    const canonicalCache = await realpath(this.cacheRoot);
    const canonicalRoot = await realpath(this.snapshotsRoot);
    if (!isWithin(canonicalCache, canonicalRoot) || canonicalRoot === canonicalCache) {
      throw new Error('Snapshot directory must remain inside the external cache');
    }
    for (const name of await readdir(canonicalRoot)) {
      if (!/^[0-9a-f-]{36}$/i.test(name)) continue;
      const directory = path.join(canonicalRoot, name);
      try {
        if (!(await lstat(directory)).isDirectory()) continue;
        const raw: unknown = JSON.parse(await readFile(path.join(directory, 'snapshot.json'), 'utf8'));
        if (!isManifest(raw)) continue;
        if (raw.expiresAt <= Date.now() || !this.snapshots.has(raw.snapshotId)) {
          const indexDirectory = new KnowledgeBase(path.join(directory, 'corpus'), true, this.source.config).searchIndex.directory;
          await this.removeArtifacts(directory, indexDirectory);
        }
      } catch (error) {
        if (missing(error) || error instanceof SyntaxError) continue;
        throw error;
      }
    }
  }

  private async dispose(snapshot: KnowledgeSnapshot): Promise<void> {
    if (this.snapshots.get(snapshot.snapshotId) !== snapshot) return;
    this.snapshots.delete(snapshot.snapshotId);
    clearSearchCache(snapshot.knowledge);
    releaseSnapshotGraph(this.source, snapshot.snapshotId);
    await this.removeArtifacts(path.join(this.snapshotsRoot, snapshot.snapshotId), snapshot.knowledge.searchIndex.directory);
  }

  private async removeArtifacts(directory: string, cacheDirectory: string): Promise<void> {
    const cacheRoot = path.resolve(this.cacheRoot);
    if (path.dirname(path.resolve(cacheDirectory)) !== cacheRoot) {
      throw new Error('Refusing to remove a snapshot index outside the cache root');
    }
    await rm(cacheDirectory, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  }
}

const managers = new WeakMap<AikidoKnowledgeBase, SnapshotManager>();

export function snapshotsFor(knowledge: AikidoKnowledgeBase): SnapshotManager {
  let manager = managers.get(knowledge);
  if (!manager) {
    manager = new SnapshotManager(knowledge);
    managers.set(knowledge, manager);
  }
  return manager;
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function isManifest(value: unknown): value is SnapshotManifest {
  return Boolean(value && typeof value === 'object'
    && typeof (value as SnapshotManifest).snapshotId === 'string'
    && typeof (value as SnapshotManifest).version === 'string'
    && typeof (value as SnapshotManifest).expiresAt === 'number'
    && Number.isSafeInteger((value as SnapshotManifest).expiresAt)
    && typeof (value as SnapshotManifest).bytes === 'number'
    && typeof (value as SnapshotManifest).documents === 'number');
}

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function foreignSession(label: string): ForbiddenError {
  return new ForbiddenError(`work session ${label} belongs to another principal`);
}
function ownSession(session: WorkSession): void {
  if (session.owner !== currentIdentity()) throw foreignSession(session.label);
}

/**
 * KIMONO_WORK_ROOT_TEMPLATE (off by default): defense in depth for direct clients. When set, every `workRoot` must lie
 * strictly under the caller's own root, the template with `{principal}` (the trusted `x-kimono-principal`, required)
 * and `{project}` (ROOT folder name) replaced, for example `/workspaces/{principal}/.{project}.tasks`. Values are
 * checked before substitution: one path segment each, never `.` or `..`, so no placeholder can climb the tree.
 */
export function workRootTemplate(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const template = env.KIMONO_WORK_ROOT_TEMPLATE;
  if (template === undefined || template === '') return undefined;
  const placeholders: string[] = template.match(/\{[^}]*\}/g) ?? [];
  if (!path.isAbsolute(template) || template.includes('\0') || !placeholders.includes('{principal}')
    || placeholders.some(item => item !== '{principal}' && item !== '{project}')
    || template.split('/').some(segment => segment === '.' || segment === '..'))
    throw new Error('KIMONO_WORK_ROOT_TEMPLATE must be an absolute path holding {principal} (and optionally {project}), without . or .. segments');
  return template;
}
const SEGMENT = /^[A-Za-z0-9_.@:-]{1,128}$/;
const safeSegment = (value: string) => SEGMENT.test(value) && !/^\.+$/.test(value);

/** Throws unless the canonical work root lies under the caller's own root (KIMONO_WORK_ROOT_TEMPLATE set). */
export async function authorizeCallerWorkRoot(sourceRoot: string, canonicalWorkRoot: string): Promise<void> {
  const template = workRootTemplate();
  if (template === undefined) return;
  const principal = currentPrincipal();
  if (principal === undefined) throw new ForbiddenError('workRoot needs a trusted principal (KIMONO_WORK_ROOT_TEMPLATE)');
  const project = path.basename(await realpath(sourceRoot).catch(() => sourceRoot));
  if (!safeSegment(principal) || !safeSegment(project)) throw new ForbiddenError('workRoot owner cannot be derived safely');
  const base = template.replaceAll('{principal}', principal).replaceAll('{project}', project);
  const real = await realpath(base).catch(() => undefined);
  if (!real || real === canonicalWorkRoot || !isWithin(real, canonicalWorkRoot))
    throw new ForbiddenError('workRoot is outside the caller work root (KIMONO_WORK_ROOT_TEMPLATE)');
}
