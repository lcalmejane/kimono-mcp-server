import { CodeGraph, type CodeGraphOptions, type GraphChange, type GraphUpdate } from './code-graph.js';
import type { FileAnalysisSource, FileListing } from './source.js';

/**
 * What the graph needs from a Kimono snapshot (`KnowledgeSnapshot` of src/snapshots.ts, read, never modified):
 * its id, its visible files (Kimono ignore rules and overlay already applied) and whether it is derived.
 */
export interface GraphSnapshot {
  readonly snapshotId: string;
  readonly structure: readonly { path: string }[];
  readonly structureVersion?: string;
  readonly workRoot?: string;
  readonly provenance?: { overlay?: unknown; work?: unknown };
}

export interface SnapshotGraphsOptions extends Omit<CodeGraphOptions, 'source'> {
  /** Analysis source of a snapshot: the shared index for ROOT, overlay contents, or the task worktree. */
  sourceFor(snapshot: GraphSnapshot): FileAnalysisSource;
  /** Snapshot graphs kept in memory (least recently used first out). */
  maxGraphs?: number;
}

export interface SnapshotGraph { graph: CodeGraph; update: GraphUpdate; derived: boolean }

/** True for an overlay or a work view: its graph derives from the shared one and never replaces it. */
export const derivedSnapshot = (snapshot: GraphSnapshot) =>
  !!(snapshot.workRoot || snapshot.provenance?.overlay || snapshot.provenance?.work);

export const snapshotListing = (snapshot: GraphSnapshot): FileListing => ({ files: snapshot.structure.map(file => file.path) });

/**
 * One code graph per snapshot. The graph of the shared ROOT (base) is built once, then each new snapshot patches a
 * copy of it: a plain snapshot becomes the next base, an overlay or a work view stays a private variant that only
 * re-reads its own files (`changed`, or files whose stamp differs). Snapshot graphs are immutable once returned.
 */
export class SnapshotGraphs {
  private readonly graphs = new Map<string, Promise<SnapshotGraph>>();
  private base?: { snapshotId: string; graph: CodeGraph };
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: SnapshotGraphsOptions) {}

  /** Graph of a snapshot, built or derived on first use. `changed`: files known to differ from the base (work view). */
  graphFor(snapshot: GraphSnapshot, changed: readonly string[] = []): Promise<SnapshotGraph> {
    const cached = this.graphs.get(snapshot.snapshotId);
    if (cached) { this.graphs.delete(snapshot.snapshotId); this.graphs.set(snapshot.snapshotId, cached); return cached; }
    const pending = this.serialized(() => this.make(snapshot, changed));
    this.graphs.set(snapshot.snapshotId, pending);
    pending.catch(() => { if (this.graphs.get(snapshot.snapshotId) === pending) this.graphs.delete(snapshot.snapshotId); });
    this.evict();
    return pending;
  }

  /** Cached graph of a snapshot, without building it. */
  peek(snapshotId: string): Promise<SnapshotGraph> | undefined { return this.graphs.get(snapshotId); }

  /** Forgets a closed snapshot. The base stays (the next snapshot derives from it). */
  release(snapshotId: string): void { this.graphs.delete(snapshotId); }

  /**
   * Shared ROOT changed (`aikido_index update`, watcher): the next base is the current one with these changes.
   * Graphs already handed out keep their capture. Without a base yet, nothing to do (the next snapshot builds).
   */
  advance(changes: readonly GraphChange[], source?: FileAnalysisSource): Promise<GraphUpdate | undefined> {
    return this.serialized(async () => {
      if (!this.base) return undefined;
      const graph = source ? this.base.graph.withSource(source) : this.base.graph.clone();
      const update = await graph.apply(changes);
      this.base = { snapshotId: this.base.snapshotId, graph };
      return update;
    });
  }

  /** Drops every graph (configuration or rules changed). */
  clear(): void { this.graphs.clear(); this.base = undefined; }

  private async make(snapshot: GraphSnapshot, changed: readonly string[]): Promise<SnapshotGraph> {
    const derived = derivedSnapshot(snapshot);
    const source = this.options.sourceFor(snapshot);
    const listing = snapshotListing(snapshot);
    let graph: CodeGraph;
    let update: GraphUpdate;
    if (this.base) {
      graph = this.base.graph.withSource(source);
      update = await graph.sync(listing, changed);
    } else {
      graph = await CodeGraph.build(listing, { ...this.options, source });
      update = { mode: 'build', added: graph.size, updated: 0, removed: 0, unchanged: 0 };
    }
    if (!derived) this.base = { snapshotId: snapshot.snapshotId, graph };
    return { graph, update, derived };
  }

  private serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private evict(): void {
    const max = Math.max(1, this.options.maxGraphs ?? 16);
    for (const id of this.graphs.keys()) {
      if (this.graphs.size <= max) break;
      this.graphs.delete(id);
    }
  }
}
