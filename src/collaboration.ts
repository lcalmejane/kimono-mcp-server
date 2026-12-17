import { access, mkdir, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { AikidoKnowledgeBase } from './knowledge.js';
import { synchronizeKnowledgeRoot } from './remote-sync.js';
import { detectSyncMode, type SyncModeResult } from './sync-mode.js';
import { UserOverlay, validateOwner, type OverlayChange, type OverlayItem } from './overlay.js';
import {
  comparePath, isMissing, isRecord, sha256, validatePath, validateStoredPath, writeAtomic, type CollaborationConfig,
} from './collab-util.js';
import { DOCUMENT_EXTENSIONS } from './documents.js';

const MAX_PAGE_SIZE = 100;

type Manifest = Record<string, string>;
interface Revision {
  version: string;
  manifest: Manifest;
}
interface Change {
  path: string;
  content: string | null;
}
type ChangeKind = 'addition' | 'modification' | 'deletion' | 'conflict';
interface ComparedChange {
  path: string;
  kind: ChangeKind;
  baseHash: string | null;
  localHash: string | null;
  sharedHash: string | null;
}
interface Comparison {
  localChanges: ComparedChange[];
  sharedChanges: ComparedChange[];
  conflicts: ComparedChange[];
}
interface RootConflict {
  path: string;
  baseHash: string | null;
  rootHash: string | null;
  sharedHash: string | null;
}
interface RefreshResult {
  local: { manifest: Manifest };
  shared: Revision;
  rootConflicts: RootConflict[];
}

export class KnowledgeCollaboration {
  private readonly directory: string;
  private readonly blobs: string;

  constructor(private readonly knowledge: AikidoKnowledgeBase) {
    this.directory = path.join(knowledge.searchIndex.directory, 'collaboration');
    this.blobs = path.join(this.directory, 'blobs');
  }

  private get config(): CollaborationConfig { return this.knowledge.config; }

  private checkPath(value: unknown): string { return validatePath(value, this.config); }

  /** No global caps: the corpus config bounds files; requests page through `limit`/`offset` and repeated stage calls. */
  private limits() {
    return { perFileBytes: this.config.maxFileBytes, pageSize: MAX_PAGE_SIZE };
  }

  /**
   * The eligibility rule clients apply to their own workspace so they carry the same files as this server: corpus
   * extensions (Office/PDF originals removed) and filenames, the per-file size, and whether `spec/` stays private.
   * Clients also skip sensitive paths, binary files and invalid UTF-8, as the server does.
   */
  private corpusRule() {
    return {
      mode: this.config.mode,
      extensions: this.config.extensions.filter(extension => !DOCUMENT_EXTENSIONS.includes(extension)),
      filenames: [...this.config.filenames],
      maxFileBytes: this.config.maxFileBytes,
      excludesSpec: this.config.mode === 'aikido' && process.env.AIKIDO_INCLUDE_SPEC !== 'true',
    };
  }

  async call(input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const operation = input.operation;
    if (operation === 'guidance') {
      rejectUnknown(input, ['operation']);
      return {
        workflow: [
          'Call status before editing to capture the shared base revision.',
          'Compare a local manifest with the base and current shared revision; read shared file contents before pulling.',
          'Write pulled content using the client’s own file tools, then publish explicitly; publication materializes the accepted merged revision in this configured shared ROOT.',
          'Shared knowledge publication and Git publication are separate; no Git operation is performed here.',
          'Never resolve conflicts by last-write-wins. Refresh status and compare after a stale revision response.',
          'If the client edits the exact configured local ROOT (verified embedded stdio only), do not reconcile or publish a replica: call aikido_index update after edits. Never infer same-directory access for HTTP or another remote MCP endpoint.',
          'Collaboration revisions never mutate ROOT or an existing research snapshot. After shared-directory edits, update indexes and begin a new aikido_snapshot to see the changes; an existing snapshot remains pinned.',
          'Replica workflow without manual manifests: mode detects same-root vs replica; sync stages optional changes in your per-user overlay, drops what the shared ROOT already contains, publishes the rest and reports conflicts (resolve only with explicit local/shared choices). In same-root, stage/sync write nothing and only reindex.',
          'Collaboration carries every UTF-8 text file the index accepts (corpus extensions and filenames), except sensitive paths and Office/PDF originals; binary files travel by another channel.',
          'Large change sets: page them by calling stage several times (each call adds to your overlay), then call sync without changes to publish everything in one revision.',
        ],
        modes: {
          sharedDirectory: 'Embedded stdio with verified access to this exact ROOT: edit files with client tools, then call aikido_index update. No pull/publish or replica conflict workflow.',
          personalReplica: 'Any remote endpoint or separate workspace: use status, compare, read and explicit publish. Maintain baseVersion in the client.',
        },
        model: 'base, local and shared are distinct versions; publish uses an optimistic shared-version guard and explicit conflict resolutions, then synchronizes the merged documents into the configured shared ROOT.',
        limits: this.limits(),
        corpus: this.corpusRule(),
      };
    }
    if (operation === 'status') {
      rejectUnknown(input, ['operation', 'sharedVersion']);
      const { local, shared, rootConflicts } = await this.refreshCurrentRevision();
      const requestedVersion = input.sharedVersion === undefined ? shared.version : string(input.sharedVersion, 'sharedVersion');
      const requestedRevision = requestedVersion === shared.version ? shared : await this.readRevision(requestedVersion);
      return {
        localVersion: manifestVersion(local.manifest),
        localManifest: local.manifest,
        sharedVersion: shared.version,
        sharedManifest: shared.manifest,
        requestedRevision: { version: requestedRevision.version, manifest: requestedRevision.manifest },
        revisionIsCurrent: requestedRevision.version === shared.version,
        rootConflicts,
        limits: this.limits(),
      };
    }
    if (operation === 'compare') {
      rejectUnknown(input, ['operation', 'localManifest', 'baseVersion', 'offset', 'limit']);
      const snapshot = await this.refreshCurrentRevision();
      const local = input.localManifest === undefined ? snapshot.local.manifest : validateManifest(input.localManifest, this.config);
      const shared = snapshot.shared;
      const base = input.baseVersion === undefined ? undefined : await this.readRevision(string(input.baseVersion, 'baseVersion'));
      const offset = integer(input.offset, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
      const limit = integer(input.limit, 'limit', MAX_PAGE_SIZE, 1, MAX_PAGE_SIZE);
      const comparison = compareManifests(local, shared.manifest, base?.manifest);
      const records = comparisonRecords(comparison);
      const page = records.slice(offset, offset + limit);
      const manifestEntries = Object.entries(shared.manifest).sort(([a], [b]) => comparePath(a, b));
      const manifestPage = Object.fromEntries(manifestEntries.slice(offset, offset + limit));
      return {
        sharedVersion: shared.version,
        baseVersion: base?.version ?? null,
        rootConflicts: snapshot.rootConflicts,
        manifestPage,
        manifestCount: manifestEntries.length,
        changes: page.map(record => ({
          path: record.path,
          status: record.conflict ? 'conflict' : record.localChange && !record.sharedChange ? 'local' : 'shared',
          ...(record.conflict ?? record.sharedChange ?? record.localChange),
        })),
        additions: page.flatMap(record => record.sharedChange?.kind === 'addition' ? [record.sharedChange] : []),
        modifications: page.flatMap(record => record.sharedChange?.kind === 'modification' ? [record.sharedChange] : []),
        deletions: page.flatMap(record => record.sharedChange?.kind === 'deletion' ? [record.sharedChange] : []),
        localChanges: page.flatMap(record => record.localChange ? [record.localChange] : []),
        conflicts: page.flatMap(record => record.conflict ? [record.conflict] : []),
        changeCount: records.length,
        nextOffset: offset + limit < Math.max(records.length, manifestEntries.length) ? offset + limit : null,
      };
    }
    if (operation === 'read') {
      rejectUnknown(input, ['operation', 'sharedVersion', 'paths']);
      const version = string(input.sharedVersion, 'sharedVersion');
      const revision = await this.readRevision(version);
      if (!Array.isArray(input.paths) || input.paths.length < 1 || input.paths.length > MAX_PAGE_SIZE
        || !input.paths.every((value): value is string => typeof value === 'string')) {
        throw new Error(`paths must contain 1-${MAX_PAGE_SIZE} relative knowledge paths`);
      }
      const files: Record<string, string | null> = {};
      for (const raw of input.paths) {
        const file = this.checkPath(raw);
        const hash = revision.manifest[file];
        files[file] = hash === undefined ? null : await this.readBlob(hash);
      }
      return { sharedVersion: revision.version, files };
    }
    if (operation === 'publish') {
      rejectUnknown(input, ['operation', 'expectedSharedVersion', 'baseVersion', 'localManifest', 'changes', 'resolutions']);
      return this.publish(input);
    }
    if (operation === 'mode') {
      rejectUnknown(input, ['operation', 'clientRoot']);
      return { ...await this.syncMode(input) };
    }
    if (operation === 'stage' || operation === 'overlay' || operation === 'discard' || operation === 'sync') {
      return this.delta(operation, input);
    }
    throw new Error('operation must be guidance, mode, status, compare, read, publish, stage, overlay, sync or discard');
  }

  private async syncMode(input: Record<string, unknown>): Promise<SyncModeResult> {
    return detectSyncMode({
      root: this.knowledge.root,
      transport: process.env.MCP_TRANSPORT ?? 'stdio',
      clientRoot: input.clientRoot === undefined ? undefined : string(input.clientRoot, 'clientRoot'),
    });
  }

  /**
   * Automated delta synchronization. same-root: nothing is staged or published (files are already in ROOT; the caller
   * only reindexes). replica: per-user overlay -> shared ROOT, with explicit conflict handling and no last-write-wins.
   */
  private async delta(operation: 'stage' | 'overlay' | 'discard' | 'sync', input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const allowed = {
      stage: ['operation', 'owner', 'clientRoot', 'changes'],
      overlay: ['operation', 'owner', 'clientRoot'],
      discard: ['operation', 'owner', 'clientRoot', 'paths'],
      sync: ['operation', 'owner', 'clientRoot', 'changes', 'resolutions'],
    }[operation];
    rejectUnknown(input, allowed);
    const detected = await this.syncMode(input);
    if (detected.mode === 'same-root') {
      return {
        ...detected, operation, skipped: true,
        ...(operation === 'sync' ? { reindexPaths: null } : {}),
        note: 'The client workspace is this ROOT: files are already synchronized, nothing is staged or published. Reindex with aikido_index update (sync does it).',
      };
    }
    return this.retryBusy(() => this.deltaReplica(operation, input, detected));
  }

  /** Concurrent users serialize on the collaboration lock: retry the whole (idempotent) operation with a short backoff. */
  private async retryBusy<T>(action: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try { return await action(); }
      catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (attempt >= 20 || !/Another collaboration publication is active|Shared knowledge changed|AIKIDO_ROOT changed while/.test(message)) throw error;
        await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1) + Math.floor(Math.random() * 25)));
      }
    }
  }

  private async deltaReplica(operation: 'stage' | 'overlay' | 'discard' | 'sync', input: Record<string, unknown>,
    detected: SyncModeResult): Promise<Record<string, unknown>> {
    const overlay = new UserOverlay(this.knowledge.searchIndex.directory, input.owner === undefined ? 'default' : validateOwner(input.owner), this.config);
    const changes = input.changes === undefined ? [] : this.overlayChanges(input.changes);
    if (operation === 'stage' && !changes.length) throw new Error('stage requires at least one change');

    if (operation === 'discard') {
      if (!Array.isArray(input.paths) || !input.paths.length) throw new Error('paths must contain at least one relative knowledge path');
      const discarded = await overlay.remove(input.paths.map(validateStoredPath));
      const { shared } = await this.refreshCurrentRevision();
      return { ...detected, operation, owner: overlay.owner, discarded, sharedVersion: shared.version, items: await overlay.items(shared.manifest) };
    }
    if (operation === 'stage' || operation === 'overlay') {
      const { shared } = await this.refreshCurrentRevision();
      const result = operation === 'stage' ? await overlay.stage(changes, shared.manifest) : {};
      return { ...detected, operation, owner: overlay.owner, ...result, sharedVersion: shared.version, items: await overlay.items(shared.manifest) };
    }

    const resolutions = validateResolutions(input.resolutions, this.config);
    if (changes.length) await overlay.stage(changes, (await this.refreshCurrentRevision()).shared.manifest);
    {
      const { shared } = await this.refreshCurrentRevision();
      const items = await overlay.items(shared.manifest);
      const integrated = items.filter(item => item.status === 'integrated').map(item => item.path);
      const discarded = items.filter(item => item.status === 'conflict' && resolutions[item.path] === 'shared').map(item => item.path);
      const conflicts = items.filter(item => item.status === 'conflict' && !resolutions[item.path]);
      const unrelated = Object.keys(resolutions).filter(file => !items.some(item => item.path === file && item.status === 'conflict'));
      if (unrelated.length) throw new Error(`Resolution does not apply to a conflict: ${unrelated[0]}`);
      const toPublish = items.filter(item => item.status === 'pending' || item.status === 'conflict' && resolutions[item.path] === 'local');
      const published: string[] = [];
      if (toPublish.length) {
        const manifest: Manifest = { ...shared.manifest };
        const publishChanges: OverlayChange[] = [];
        for (const item of toPublish) {
          if (item.op === 'delete') { delete manifest[item.path]; publishChanges.push({ path: item.path, content: null }); }
          else { manifest[item.path] = item.hash!; publishChanges.push({ path: item.path, content: (await overlay.content(item.path)) as string }); }
        }
        const result = await this.publish({ expectedSharedVersion: shared.version, baseVersion: shared.version, localManifest: manifest, changes: publishChanges }, true);
        if (result.published !== true) throw new Error('Overlay publication was not accepted; refresh and retry');
        published.push(...toPublish.map(item => item.path));
      }
      await overlay.remove([...published, ...integrated, ...discarded]);
      const current = (await this.refreshCurrentRevision()).shared;
      return {
        ...detected, operation, owner: overlay.owner, published, integrated, discarded,
        conflicts: conflicts.map(item => ({ path: item.path, baseHash: item.baseHash, stagedHash: item.hash, sharedHash: item.sharedHash })),
        remaining: (await overlay.items(current.manifest)).map(withoutBlobInfo),
        sharedVersion: current.version,
        reindexPaths: [...published, ...integrated],
      };
    }
  }

  private overlayChanges(value: unknown): OverlayChange[] {
    if (!Array.isArray(value)) throw new Error('changes must be an array');
    return value as OverlayChange[];
  }

  /**
   * Collaborative manifest of ROOT: every file the index holds as text under the corpus config (see
   * isCollaborativeFile), hashed one at a time with cached hashes for unchanged files. Contents are not kept in
   * memory; {@link rootContent} reads one file when its blob is needed.
   */
  private async localManifest(): Promise<{ manifest: Manifest }> {
    await this.knowledge.refresh();
    return { manifest: await this.knowledge.collaborativeManifest() };
  }

  /** Current ROOT content of a manifest entry; refuses a file that changed since it was hashed. */
  private async rootContent(file: string, hash: string): Promise<string> {
    const text = await this.knowledge.readCollaborative(file);
    if (!text || sha256(text.content) !== hash) {
      throw new Error(`AIKIDO_ROOT changed while collaboration read ${file}; refresh and compare before retrying`);
    }
    return text.content;
  }

  private async refreshCurrentRevision(): Promise<RefreshResult> {
    return this.withLock(() => this.refreshCurrentRevisionLocked());
  }

  private async refreshCurrentRevisionLocked(): Promise<RefreshResult> {
    const [local, previous] = await Promise.all([this.localManifest(), this.readCurrentPointer()]);
    const rootBaseline = await this.readRootBaseline(previous?.manifest);
    const rootConflicts = await this.readRootConflicts();
    if (manifestVersion(rootBaseline) === manifestVersion(local.manifest)) {
      if (previous) {
        await this.writeRootBaseline(rootBaseline);
        return { local, shared: previous, rootConflicts };
      }
      for (const [file, hash] of Object.entries(local.manifest)) {
        if (!await this.hasBlob(hash)) await this.writeBlob(hash, await this.rootContent(file, hash));
      }
      const revision: Revision = { version: manifestVersion(local.manifest), manifest: sortedManifest(local.manifest) };
      await this.saveRevision(revision);
      await this.writePointer(revision.version);
      await this.writeRootBaseline(local.manifest);
      return { local, shared: revision, rootConflicts };
    }

    const merged: Manifest = { ...(previous?.manifest ?? rootBaseline) };
    const conflictsByPath = new Map(rootConflicts.map(conflict => [conflict.path, conflict]));
    const changedPaths = changedManifestPaths(rootBaseline, local.manifest);
    for (const file of changedPaths) {
      const baseHash = rootBaseline[file] ?? null;
      const rootHash = local.manifest[file] ?? null;
      const sharedHash = (previous?.manifest ?? rootBaseline)[file] ?? null;
      if (sharedHash !== baseHash && sharedHash !== rootHash) {
        conflictsByPath.set(file, { path: file, baseHash, rootHash, sharedHash });
      } else {
        conflictsByPath.delete(file);
      }
      if (rootHash === null) delete merged[file];
      else merged[file] = rootHash;
      if (rootHash !== null && !await this.hasBlob(rootHash)) await this.writeBlob(rootHash, await this.rootContent(file, rootHash));
    }
    const sortedMerged = sortedManifest(merged);
    let shared = previous;
    if (!previous || previous.version !== manifestVersion(sortedMerged)) {
      shared = { version: manifestVersion(sortedMerged), manifest: sortedMerged };
      await this.saveRevision(shared);
      await this.writePointer(shared.version);
    }
    await this.writeRootBaseline(local.manifest);
    await this.writeRootConflicts([...conflictsByPath.values()]);
    return { local, shared: shared!, rootConflicts: [...conflictsByPath.values()] };
  }

  private async readRootBaseline(fallback?: Manifest): Promise<Manifest> {
    try {
      const parsed: unknown = JSON.parse(await readFile(path.join(this.directory, 'root-baseline.json'), 'utf8'));
      return validateManifest(parsed, null);
    } catch (error) {
      if (isMissing(error)) return fallback ? sortedManifest(fallback) : {};
      throw error;
    }
  }

  private async writeRootBaseline(manifest: Manifest): Promise<void> {
    await writeAtomic(path.join(this.directory, 'root-baseline.json'), Buffer.from(JSON.stringify(sortedManifest(manifest))));
  }

  private async readRootConflicts(): Promise<RootConflict[]> {
    try {
      const parsed: unknown = JSON.parse(await readFile(path.join(this.directory, 'root-conflicts.json'), 'utf8'));
      if (!Array.isArray(parsed)) throw new Error('Invalid stored ROOT collaboration conflicts');
      return parsed.map(value => {
        if (!isRecord(value)) throw new Error('Invalid stored ROOT collaboration conflict');
        const file = validateStoredPath(value.path);
        const hash = (candidate: unknown): string | null => {
          if (candidate !== null && (typeof candidate !== 'string' || !/^[a-f0-9]{64}$/.test(candidate))) {
            throw new Error(`Invalid stored ROOT conflict hash for ${file}`);
          }
          return candidate;
        };
        return {
          path: file,
          baseHash: hash(value.baseHash),
          rootHash: hash(value.rootHash),
          sharedHash: hash(value.sharedHash),
        };
      });
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  }

  private async writeRootConflicts(conflicts: RootConflict[]): Promise<void> {
    await writeAtomic(path.join(this.directory, 'root-conflicts.json'), Buffer.from(JSON.stringify(conflicts)));
  }

  private async publish(input: Record<string, unknown>, internal = false): Promise<Record<string, unknown>> {
    const expected = string(input.expectedSharedVersion, 'expectedSharedVersion');
    const local = internal ? input.localManifest as Manifest : validateManifest(input.localManifest, this.config);
    const changes = validateChanges(input.changes, local, this.config);
    const resolutions = validateResolutions(input.resolutions, this.config);
    const base = input.baseVersion === undefined ? undefined : await this.readRevision(string(input.baseVersion, 'baseVersion'));

    return this.withLock(async () => {
      const { local: refreshedLocal, shared, rootConflicts: refreshedRootConflicts } = await this.refreshCurrentRevisionLocked();
      if (shared.version !== expected) throw new Error(`Shared knowledge changed: expected ${expected}, current ${shared.version}; refresh status and compare before publishing`);

      const changedPaths = base
        ? changedManifestPaths(base.manifest, local)
        : changes.map(change => change.path);
      const contentByPath = new Map(changes.map(change => [change.path, change.content]));
      const changedSet = new Set(changedPaths);
      const unrepresented = changedPaths.filter(file => !contentByPath.has(file));
      const unexpected = changes.map(change => change.path).filter(file => !changedSet.has(file));
      if (unrepresented.length) throw new Error(`publish is missing content for local changes: ${unrepresented.slice(0, 10).join(', ')}`);
      if (base && unexpected.length) throw new Error(`publish contains paths that are unchanged from baseVersion: ${unexpected.slice(0, 10).join(', ')}`);

      const resultManifest: Manifest = { ...shared.manifest };
      const conflicts: ComparedChange[] = [];
      const conflictPaths = new Set<string>();
      const blobsToWrite = new Map<string, string>();
      for (const file of changedPaths) {
        const baseHash = base?.manifest[file] ?? null;
        const localHash = local[file] ?? null;
        const sharedHash = shared.manifest[file] ?? null;
        const localChanged = !base ? true : localHash !== baseHash;
        const sharedChanged = !base
          ? sharedHash !== null && sharedHash !== localHash
          : sharedHash !== baseHash;
        const divergent = localChanged && sharedChanged && localHash !== sharedHash;
        if (divergent) {
          conflictPaths.add(file);
          const choice = resolutions[file];
          if (!choice) {
            conflicts.push({ path: file, kind: 'conflict', baseHash, localHash, sharedHash });
            continue;
          }
          if (choice === 'shared') continue;
        }
        const content = contentByPath.get(file)!;
        if (content === null) delete resultManifest[file];
        else {
          const hash = sha256(content);
          blobsToWrite.set(hash, content);
          resultManifest[file] = hash;
        }
      }
      const unexpectedResolution = Object.keys(resolutions).find(file => !conflictPaths.has(file));
      if (unexpectedResolution) throw new Error(`Resolution does not apply to a conflict: ${unexpectedResolution}`);
      if (conflicts.length) return {
        sharedVersion: shared.version,
        manifest: shared.manifest,
        conflicts,
        published: false,
        message: 'Resolve each conflict explicitly as local or shared, then retry against the current sharedVersion.',
      };
      for (const [hash, content] of blobsToWrite) await this.writeBlob(hash, content);
      const revision = { version: manifestVersion(resultManifest), manifest: sortedManifest(resultManifest) };
      // Only the files whose ROOT content differs from the revision are written or removed.
      const rootChanges = new Map<string, string | null>();
      for (const file of changedManifestPaths(refreshedLocal.manifest, revision.manifest)) {
        const hash = revision.manifest[file];
        rootChanges.set(file, hash === undefined ? null : blobsToWrite.get(hash) ?? await this.readBlob(hash));
      }
      const rootPublication = await synchronizeKnowledgeRoot(this.knowledge, rootChanges, refreshedLocal.manifest);
      try {
        await this.saveRevision(revision);
        await this.writeRootBaseline(revision.manifest);
        await this.writeRootConflicts([]);
        await this.writePointer(revision.version);
        await rootPublication.finalize();
      } catch (error) {
        await rootPublication.rollback();
        await this.writeRootBaseline(refreshedLocal.manifest);
        await this.writeRootConflicts(refreshedRootConflicts);
        throw error;
      }
      return { sharedVersion: revision.version, manifest: revision.manifest, conflicts: [], published: true };
    });
  }

  private async readCurrentPointer(): Promise<Revision | null> {
    try {
      const version = (await readFile(path.join(this.directory, 'current'), 'utf8')).trim();
      return await this.readRevision(version);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  private async readRevision(version: string): Promise<Revision> {
    if (!/^[a-f0-9]{64}$/.test(version)) throw new Error('Revision version must be a SHA-256 hex string');
    let parsed: unknown;
    try { parsed = JSON.parse(await readFile(path.join(this.directory, 'revisions', `${version}.json`), 'utf8')); }
    catch (error) {
      if (isMissing(error)) throw new Error(`Unknown shared revision: ${version}`);
      throw error;
    }
    if (!isRecord(parsed) || parsed.version !== version) throw new Error(`Invalid stored collaboration revision: ${version}`);
    const manifest = validateManifest(parsed.manifest, null);
    if (manifestVersion(manifest) !== version) throw new Error(`Stored collaboration revision hash mismatch: ${version}`);
    return { version, manifest };
  }

  private async saveRevision(revision: Revision): Promise<void> {
    await mkdir(path.join(this.directory, 'revisions'), { recursive: true, mode: 0o700 });
    const target = path.join(this.directory, 'revisions', `${revision.version}.json`);
    try { await readFile(target); }
    catch (error) {
      if (!isMissing(error)) throw error;
      await writeAtomic(target, Buffer.from(JSON.stringify(revision)));
    }
  }

  private async writePointer(version: string): Promise<void> {
    await writeAtomic(path.join(this.directory, 'current'), Buffer.from(`${version}\n`));
  }

  private async readBlob(hash: string): Promise<string> {
    const content = await readFile(path.join(this.blobs, hash));
    if (sha256(content) !== hash) throw new Error(`Stored collaboration content failed integrity check: ${hash}`);
    return content.toString('utf8');
  }

  private async hasBlob(hash: string): Promise<boolean> {
    return access(path.join(this.blobs, hash)).then(() => true, () => false);
  }

  private async writeBlob(hash: string, content: string): Promise<void> {
    await mkdir(this.blobs, { recursive: true, mode: 0o700 });
    if (!await this.hasBlob(hash)) await writeAtomic(path.join(this.blobs, hash), Buffer.from(content, 'utf8'));
  }

  private async withLock<T>(action: () => Promise<T>): Promise<T> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const lockPath = path.join(this.directory, 'publish.lock');
    let lock;
    try { lock = await open(lockPath, 'wx', 0o600); }
    catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
        throw new Error('Another collaboration publication is active; retry after it completes');
      }
      throw error;
    }
    try { return await action(); }
    finally { await lock.close(); await rm(lockPath, { force: true }); }
  }
}

function compareManifests(local: Manifest, shared: Manifest, base?: Manifest): Comparison {
  const paths = new Set([...Object.keys(local), ...Object.keys(shared), ...Object.keys(base ?? {})]);
  const result: Comparison = { localChanges: [], sharedChanges: [], conflicts: [] };
  for (const file of [...paths].sort(comparePath)) {
    const localHash = local[file] ?? null;
    const sharedHash = shared[file] ?? null;
    const baseHash = base?.[file] ?? null;
    const localChanged = base ? localHash !== baseHash : localHash !== null && sharedHash === null;
    const sharedChanged = base ? sharedHash !== baseHash : sharedHash !== null && localHash === null;
    const divergent = base
      ? localChanged && sharedChanged && localHash !== sharedHash
      : localHash !== null && sharedHash !== null && localHash !== sharedHash;
    if (localChanged) {
      result.localChanges.push({ path: file, kind: changeKind(localHash, baseHash), baseHash, localHash, sharedHash });
    }
    if (sharedChanged) {
      result.sharedChanges.push({ path: file, kind: changeKind(sharedHash, baseHash), baseHash, localHash, sharedHash });
    }
    if (divergent) result.conflicts.push({ path: file, kind: 'conflict', baseHash, localHash, sharedHash });
  }
  return result;
}

function comparisonRecords(comparison: Comparison): Array<{
  path: string;
  localChange?: ComparedChange;
  sharedChange?: ComparedChange;
  conflict?: ComparedChange;
}> {
  const byPath = new Map<string, { path: string; localChange?: ComparedChange; sharedChange?: ComparedChange; conflict?: ComparedChange }>();
  for (const change of comparison.localChanges) {
    const record = byPath.get(change.path) ?? { path: change.path };
    record.localChange = change;
    byPath.set(change.path, record);
  }
  for (const change of comparison.sharedChanges) {
    const record = byPath.get(change.path) ?? { path: change.path };
    record.sharedChange = change;
    byPath.set(change.path, record);
  }
  for (const change of comparison.conflicts) {
    const record = byPath.get(change.path) ?? { path: change.path };
    record.conflict = change;
    byPath.set(change.path, record);
  }
  return [...byPath.values()].sort((a, b) => comparePath(a.path, b.path));
}

function changeKind(hash: string | null, baseHash: string | null): Exclude<ChangeKind, 'conflict'> {
  return hash === null ? 'deletion' : baseHash === null ? 'addition' : 'modification';
}

function changedManifestPaths(base: Manifest, local: Manifest): string[] {
  const paths = new Set([...Object.keys(base), ...Object.keys(local)]);
  return [...paths].filter(file => (base[file] ?? null) !== (local[file] ?? null)).sort(comparePath);
}

/** `config` null: a stored manifest, checked structurally only (see validateStoredPath). */
function validateManifest(value: unknown, config: CollaborationConfig | null): Manifest {
  if (!isRecord(value)) throw new Error('localManifest must be an object mapping relative paths to SHA-256 hashes');
  const sorted: Manifest = {};
  for (const [rawPath, rawHash] of Object.entries(value).sort(([a], [b]) => comparePath(a, b))) {
    const file = config ? validatePath(rawPath, config) : validateStoredPath(rawPath);
    if (typeof rawHash !== 'string' || !/^[a-f0-9]{64}$/.test(rawHash)) throw new Error(`Invalid SHA-256 hash for ${file}`);
    sorted[file] = rawHash;
  }
  return sorted;
}

function validateChanges(value: unknown, manifest: Manifest, config: CollaborationConfig): Change[] {
  if (!Array.isArray(value)) throw new Error('changes must be an array');
  const seen = new Set<string>();
  const result: Change[] = [];
  for (const item of value) {
    if (!isRecord(item) || Object.keys(item).some(key => !['path', 'content'].includes(key))) {
      throw new Error('Each change must contain only path and content');
    }
    const file = validatePath(item.path, config);
    if (seen.has(file)) throw new Error(`Duplicate change path: ${file}`);
    seen.add(file);
    if (item.content !== null && typeof item.content !== 'string') throw new Error(`Content for ${file} must be a UTF-8 string or null`);
    const content = item.content as string | null;
    if (content !== null) {
      if (content.includes('\0')) throw new Error(`Content for ${file} is binary (contains NUL)`);
      if (Buffer.byteLength(content) > config.maxFileBytes) throw new Error(`Content for ${file} exceeds the corpus maxFileBytes (${config.maxFileBytes} bytes)`);
      if (sha256(content) !== manifest[file]) throw new Error(`Content hash does not match localManifest for ${file}`);
    } else if (manifest[file] !== undefined) throw new Error(`Deleted path ${file} must be absent from localManifest`);
    result.push({ path: file, content });
  }
  return result;
}

function validateResolutions(value: unknown, config: CollaborationConfig): Record<string, 'local' | 'shared'> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error('resolutions must map conflict paths to local or shared');
  const result: Record<string, 'local' | 'shared'> = {};
  for (const [rawPath, resolution] of Object.entries(value)) {
    const file = validatePath(rawPath, config);
    if (resolution !== 'local' && resolution !== 'shared') throw new Error(`Resolution for ${file} must be local or shared`);
    result[file] = resolution;
  }
  return result;
}

function withoutBlobInfo(item: OverlayItem): Omit<OverlayItem, 'hash' | 'baseHash'> & { stagedHash: string | null } {
  const { hash, baseHash: _baseHash, ...rest } = item;
  return { ...rest, stagedHash: hash };
}

function manifestVersion(manifest: Manifest): string {
  return sha256(JSON.stringify(Object.entries(sortedManifest(manifest))));
}

function sortedManifest(manifest: Manifest): Manifest {
  return Object.fromEntries(Object.entries(manifest).sort(([a], [b]) => comparePath(a, b)));
}

function string(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} must be a non-empty string`);
  return value;
}

function integer(value: unknown, name: string, fallback: number, minimum: number, maximum: number): number {
  const result = value ?? fallback;
  if (typeof result !== 'number' || !Number.isInteger(result) || result < minimum || result > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return result;
}

function rejectUnknown(input: Record<string, unknown>, allowed: string[]): void {
  const unknown = Object.keys(input).find(key => !allowed.includes(key));
  if (unknown) throw new Error(`Unknown aikido_collaboration argument: ${unknown}`);
}

