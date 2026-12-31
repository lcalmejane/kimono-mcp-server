import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { createHash } from 'node:crypto';
import type { AikidoKnowledgeBase } from './knowledge.js';
import { DEFAULT_ONTOLOGY } from './ontology.js';
import { setBacklinkLookup, type BacklinkLookup } from './scoring.js';
import { declaredRepositories } from './repositories.js';
import type { CodeContext } from './retrieval.js';
import { analyzeFiles } from './semantic.js';
import type { KnowledgeSnapshot } from './snapshots.js';
import {
  clampLimits, CodeGraph, ConceptIndex, cycles, defaultFocusLimits, defaultLimits, documentPredicate, fileOf, impactOf, loadLinkRules,
  members, orphans, reverseIndex, SnapshotGraphs, trimSlashes, withExclusions, type CodeSymbol, type EdgeType, type FileAnalysis, type FileAnalysisSource,
  type GraphChange, type GraphNode, type GraphSnapshot, type TargetProbe, type TypedEdge,
} from './graph/index.js';
import { changesSince } from './graph/since.js';
import { startWatch, type Watcher } from './watch.js';
import { normalize, type VocabularyData } from './query-plan.js';

/**
 * `aikido_graph` (lot K4, plan §4.5): the code graph of a snapshot (lot K3) fed by the native `analyze` command
 * (lot K2), with the ontology types (O0) and the glossary concepts (K6). Forms of `tree`, `focus` and `find` are
 * exactly those of tatami-views (`graphResult`, `focusResult`, `searchResult`), plus the `snapshotId` used.
 */

/** K7 audits (B4) and the `since` differential (E3) postdate K4: budgeted on their own in tests/server.test.ts. */
export const GRAPH_AUDIT_OPERATIONS = ['orphans', 'cycles'] as const;
export const GRAPH_SINCE_PROPERTIES = { since: { type: 'string', description: 'impact: earlier snapshotId or git rev.' } } as const;
/** Focus pivot: the file itself, else the home page of a folder (index.md, index.html), else the corpus default. */
function focusPivot(graph: CodeGraph, target: string | undefined): string {
  if (target === undefined || !target.replace(/\/+$/, '')) return graph.defaultFocus('') ?? '';
  if (graph.has(target)) return target;
  return graph.defaultFocus(target.replace(/\/+$/, '')) ?? target;
}

/** The project vocabulary, listed page by page (concepts, aliases, definitions, is_a and see_also): own budget too. */
export const GRAPH_VOCABULARY_OPERATIONS = ['vocabulary'] as const;
export const GRAPH_VOCABULARY_PROPERTIES = { offset: { type: 'integer', minimum: 0, description: 'vocabulary: page start.' } } as const;
export const GRAPH_OPERATIONS = ['tree', 'links', 'backlinks', 'broken', 'focus', 'find', 'impact', 'concept', ...GRAPH_AUDIT_OPERATIONS,
  ...GRAPH_VOCABULARY_OPERATIONS] as const;
export type GraphOperation = typeof GRAPH_OPERATIONS[number];
const EDGE_TYPES: readonly EdgeType[] = ['imports', 'includes', 'links_to', 'contains', 'defines', 'calls', 'mentions', 'is_a', 'see_also'];

export const GRAPH_TOOL: Tool = {
  name: 'aikido_graph',
  description: 'Snapshot graph. path: file, dir/ or file#symbol; query: find/concept. weak: name-only edge.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['operation'],
    properties: {
      operation: { type: 'string', enum: [...GRAPH_OPERATIONS] },
      path: { type: 'string' },
      query: { type: 'string' },
      depth: { type: 'integer', minimum: 0, maximum: 2 },
      maxFiles: { type: 'integer', minimum: 1, maximum: 100 },
      limit: { type: 'integer', minimum: 1 },
      type: { type: 'string', description: 'With subtypes.' },
      edge: { type: 'array', items: { enum: [...EDGE_TYPES] } },
      ...GRAPH_SINCE_PROPERTIES,
      ...GRAPH_VOCABULARY_PROPERTIES,
      snapshotId: { type: 'string' },
    },
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

/** Snapshot ids are UUIDs (src/snapshots.ts); any other `since` is a git revision. */
export const SNAPSHOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const GRAPH_KEYS = new Set(Object.keys(GRAPH_TOOL.inputSchema.properties!));

// ---- analysis cache (content fingerprint) ----

/** Analyses kept in memory, keyed by kind (graph or symbols-only), path and content hash; least recently used first out. */
const ANALYSIS_CACHE_SIZE = 50_000;
const analysisCache = new Map<string, FileAnalysis | null>();
const remember = (key: string, value: FileAnalysis | null) => {
  analysisCache.delete(key);
  analysisCache.set(key, value);
  if (analysisCache.size > ANALYSIS_CACHE_SIZE) analysisCache.delete(analysisCache.keys().next().value!);
};
const recall = (key: string) => {
  if (!analysisCache.has(key)) return undefined;
  const value = analysisCache.get(key)!;
  remember(key, value);
  return value;
};
const hashOf = (content: string) => createHash('sha256').update(content).digest('hex').slice(0, 32);
/** Context symbols sent with an incremental request, at most (beyond, calls fall back to name resolution in the graph). */
const CONTEXT_SYMBOLS = 20_000;

/** Text of a corpus file, or undefined when it is not readable text (metadata-only, binary, missing). */
async function readText(knowledge: AikidoKnowledgeBase, file: string): Promise<string | undefined> {
  try {
    const { entry, content } = await knowledge.read(file);
    return entry.metadata || content.includes('\0') ? undefined : content;
  } catch { return undefined; }
}

/**
 * `FileAnalysisSource` over a Kimono corpus (snapshot or ROOT): reads through the knowledge base (its exclusions
 * apply), stamps by content hash, and analyses with the native worker. Unchanged contents reuse the cached analysis;
 * new ones are sent with the symbols of the files already known (`context`), so calls resolve incrementally.
 */
export class KnowledgeAnalysisSource implements FileAnalysisSource {
  private readonly symbols = new Map<string, CodeSymbol[]>();

  constructor(private readonly knowledge: AikidoKnowledgeBase, private readonly listing: () => readonly string[]) {}

  async stamp(file: string): Promise<string | undefined> {
    const content = await readText(this.knowledge, file);
    return content === undefined ? undefined : hashOf(content);
  }

  async analyze(file: string): Promise<FileAnalysis | undefined> { return (await this.analyzeMany([file])).get(file); }

  async analyzeMany(files: readonly string[]): Promise<Map<string, FileAnalysis | undefined>> {
    const result = new Map<string, FileAnalysis | undefined>();
    const pending: Array<{ path: string; content: string; key: string }> = [];
    for (const file of files) {
      const content = await readText(this.knowledge, file);
      if (content === undefined) { result.set(file, undefined); continue; }
      const key = `g\0${file}\0${hashOf(content)}`;
      const cached = recall(key);
      if (cached !== undefined) { result.set(file, cached ?? undefined); if (cached) this.symbols.set(file, cached.symbols); continue; }
      pending.push({ path: file, content, key });
    }
    if (!pending.length) return result;
    const inside = new Set(pending.map(item => item.path));
    const context: Array<{ path: string; symbols: CodeSymbol[] }> = [];
    let count = 0;
    for (const [path, symbols] of this.symbols) {
      if (inside.has(path)) continue;
      count += symbols.length;
      if (count > CONTEXT_SYMBOLS) break;
      context.push({ path, symbols });
    }
    const analyses = await analyzeFiles(pending.map(({ path, content }) => ({ path, content })),
      { cwd: this.knowledge.root, files: [...this.listing()], context });
    const byPath = new Map(analyses.map(analysis => [analysis.path, analysis as FileAnalysis]));
    for (const item of pending) {
      const analysis = byPath.get(item.path);
      remember(item.key, analysis ?? null);
      if (analysis) this.symbols.set(item.path, analysis.symbols);
      result.set(item.path, analysis);
    }
    return result;
  }
}

/** Symbols of one file (outline, snap=symbol): a graph analysis when cached, else a symbols-only single-file analysis. */
export async function fileSymbols(file: string, content: string, cwd: string): Promise<CodeSymbol[] | undefined> {
  const hash = hashOf(content);
  const cached = recall(`g\0${file}\0${hash}`) ?? recall(`s\0${file}\0${hash}`);
  if (cached !== undefined) return cached?.symbols;
  const [analysis] = (await analyzeFiles([{ path: file, content }], { cwd })).filter(item => item.path === file);
  remember(`s\0${file}\0${hash}`, (analysis as FileAnalysis | undefined) ?? null);
  return (analysis as FileAnalysis | undefined)?.symbols;
}

// ---- snapshot graphs ----

interface CorpusGraphSnapshot extends GraphSnapshot { readonly knowledge: AikidoKnowledgeBase }

const conceptIndexes = new WeakMap<VocabularyData, ConceptIndex>();

/** Backlink counts of a built graph, computed once per file on demand (ranking centrality, D0); never builds a graph. */
const backlinkCounts = new WeakMap<CodeGraph, BacklinkLookup>();
function backlinkCountsOf(graph: CodeGraph): BacklinkLookup {
  let lookup = backlinkCounts.get(graph);
  if (!lookup) {
    const counts = new Map<string, number | undefined>();
    lookup = file => {
      if (!counts.has(file)) counts.set(file, graph.has(file) ? graph.node(file).backlinks.length : undefined);
      return counts.get(file);
    };
    backlinkCounts.set(graph, lookup);
  }
  return lookup;
}

/** Typed edges as returned to clients: a `name` edge is never presented as sure. */
const shown = (edge: TypedEdge): TypedEdge => edge.confidence === 'name' && !edge.weak ? { ...edge, weak: true } : edge;

export class GraphTools {
  private readonly graphs: SnapshotGraphs;
  /** Files of the last shared (non-derived) listing, to tell deletions on `aikido_index update`. */
  private lastListing?: Set<string>;
  /** KIMONO_WATCH: changed files of the live ROOT advance the shared graph (only the changed files are re-read). */
  private watcher?: Watcher;
  /** Corpus of each snapshot whose graph feeds the ranking centrality (setBacklinkLookup), to clear it on release. */
  private readonly rankedCorpora = new Map<string, AikidoKnowledgeBase>();
  /** Per snapshot: existence and exclusion of unresolved link targets, probed on the source tree (cached, bounded). */
  private readonly probes = new Map<string, TargetProbe>();

  constructor(private readonly knowledge: AikidoKnowledgeBase) {
    this.graphs = new SnapshotGraphs({
      isDocument: documentPredicate(loadLinkRules().extensions),
      repositories: declaredRepositories(knowledge.config),
      fileType: file => DEFAULT_ONTOLOGY.typeOf(file),
      sourceFor: snapshot => {
        const corpus = (snapshot as CorpusGraphSnapshot).knowledge;
        return new KnowledgeAnalysisSource(corpus, () => snapshot.structure.map(file => file.path));
      },
    });
  }

  /**
   * Starts the KIMONO_WATCH watcher of the live ROOT (server start, src/server.ts); idempotent. Never on an immutable
   * corpus. Returns whether a watcher runs.
   */
  startWatch(enabled?: boolean): boolean {
    if (this.watcher || this.knowledge.immutable) return !!this.watcher;
    try {
      this.watcher = startWatch({
        root: this.knowledge.root,
        enabled,
        filter: file => this.knowledge.acceptsFile(file),
        onChange: changes => this.advance(changes.map(change => change.path)),
        onError: error => console.error(`Kimono watcher: ${error instanceof Error ? error.message : String(error)}`),
      });
    } catch (error) {
      console.error(`Kimono watcher disabled: ${error instanceof Error ? error.message : String(error)}`);
    }
    return !!this.watcher;
  }

  /** True while the watcher runs. */
  get watching(): boolean { return !!this.watcher; }

  /** Forgets the graph of a closed snapshot (src/snapshots.ts dispose), and its backlink counts once no snapshot shares them. */
  release(snapshotId: string): void {
    this.graphs.release(snapshotId);
    this.probes.delete(snapshotId);
    const corpus = this.rankedCorpora.get(snapshotId);
    this.rankedCorpora.delete(snapshotId);
    if (corpus && ![...this.rankedCorpora.values()].includes(corpus)) setBacklinkLookup(corpus, undefined);
  }

  /** Stops the watcher (server shutdown, tests); a later startWatch may start it again. */
  close(): void { this.watcher?.close(); this.watcher = undefined; }

  /** Delivers pending watcher changes now (tests). */
  async flushWatch(): Promise<void> { await this.watcher?.flush(); }

  /** Graph of a Kimono snapshot. A snapshot narrowed by `paths` is a private variant, like an overlay or a work view. */
  async graphFor(snapshot: KnowledgeSnapshot): Promise<CodeGraph> {
    const view: CorpusGraphSnapshot = {
      snapshotId: snapshot.snapshotId, structure: snapshot.structure, structureVersion: snapshot.structureVersion,
      workRoot: snapshot.workRoot ?? (snapshot.paths ? `paths:${snapshot.paths.join(',')}` : undefined),
      provenance: snapshot.provenance, knowledge: snapshot.knowledge,
    };
    if (!view.workRoot && !snapshot.provenance.overlay && !snapshot.provenance.work) this.lastListing = new Set(snapshot.structure.map(file => file.path));
    const { graph } = await this.graphs.graphFor(view);
    // Once built, the graph lends its backlink counts to the ranking of this corpus; a search never builds one.
    setBacklinkLookup(snapshot.knowledge, backlinkCountsOf(graph));
    this.rankedCorpora.set(snapshot.snapshotId, snapshot.knowledge);
    return graph;
  }

  /**
   * Shared ROOT re-indexed (`aikido_index update`): the next shared graph takes the written and deleted files.
   * Without a graph yet, nothing to do: the next snapshot builds it.
   */
  async advance(paths?: readonly string[]): Promise<void> {
    if (!this.lastListing) return;
    const within = (file: string) => !paths || paths.some(scope => { const base = trimSlashes(scope); return !base || file === base || file.startsWith(`${base}/`); });
    const visible = (await this.knowledge.visibleFiles(paths ? [...paths] : undefined)).map(file => file.path);
    const current = new Set(visible);
    const changes: GraphChange[] = [...visible.map(file => ({ path: file })),
      ...[...this.lastListing].filter(file => within(file) && !current.has(file)).map(file => ({ path: file, deleted: true }))];
    const listing = new Set([...this.lastListing].filter(file => !within(file) || current.has(file)));
    for (const file of visible) listing.add(file);
    this.lastListing = listing;
    await this.graphs.advance(changes, new KnowledgeAnalysisSource(this.knowledge, () => [...listing]));
  }

  /**
   * Target probe of a snapshot: the snapshot corpus holds only extracted texts, so existence and ignore rules are
   * read on its source tree (the task worktree of a work view, else the live ROOT). One probe, one cache per snapshot.
   */
  private probeFor(snapshot: KnowledgeSnapshot): TargetProbe {
    let probe = this.probes.get(snapshot.snapshotId);
    if (!probe) { probe = this.knowledge.exclusionProbe(snapshot.workRoot ?? this.knowledge.root); this.probes.set(snapshot.snapshotId, probe); }
    return probe;
  }

  /** Symbols and neighbours for `aikido_file` outline and `aikido_search` snap/expand on one snapshot. */
  codeContext(snapshot: KnowledgeSnapshot): CodeContext {
    return {
      symbols: (file, content) => fileSymbols(file, content, snapshot.knowledge.root),
      neighbors: async (file, limit) => {
        const graph = await this.graphFor(snapshot);
        if (!graph.has(file)) return [];
        const node = graph.linked(file);
        return [...new Set([...node.links, ...node.backlinks])].filter(item => item !== file).slice(0, limit);
      },
    };
  }

  /**
   * One aikido_graph call on a snapshot. `older`: the earlier snapshot named by `since`, when it is still open (its
   * texts tell modified symbols exactly); otherwise its graph is used while cached, or `since` is a git revision.
   */
  async call(snapshot: KnowledgeSnapshot, input: Record<string, unknown>, olderSnapshot?: KnowledgeSnapshot): Promise<string> {
    const unknown = Object.keys(input).filter(key => !GRAPH_KEYS.has(key));
    if (unknown.length) throw new Error(`Unknown aikido_graph parameter: ${unknown[0]}`);
    const operation = input.operation as GraphOperation;
    if (!GRAPH_OPERATIONS.includes(operation)) throw new Error(`operation must be one of ${GRAPH_OPERATIONS.join(', ')}`);
    const text = (key: string) => {
      const value = input[key];
      if (value !== undefined && typeof value !== 'string') throw new Error(`${key} must be a string`);
      return value as string | undefined;
    };
    const integer = (key: string, min: number, max: number) => {
      const value = input[key];
      if (value === undefined) return undefined;
      if (!Number.isInteger(value) || (value as number) < min) throw new Error(`${key} must be an integer >= ${min}`);
      // Like tatami-views clampLimits: larger values are capped, not refused.
      return Math.min(value as number, max);
    };
    const target = text('path');
    const query = text('query');
    if (input.since !== undefined && operation !== 'impact') throw new Error('since is for impact');
    const depth = integer('depth', 0, 2);
    const maxFiles = integer('maxFiles', 1, 100) ?? (operation === 'find' ? integer('limit', 1, 100) : undefined);
    if (operation !== 'find' && input.limit !== undefined) throw new Error('limit is for find; use maxFiles');
    const typeFilter = text('type');
    if (typeFilter !== undefined && !DEFAULT_ONTOLOGY.has(typeFilter)) throw new Error(`Unknown node type: ${typeFilter}`);
    let edges: Set<EdgeType> | undefined;
    if (input.edge !== undefined) {
      if (!Array.isArray(input.edge) || !input.edge.every(item => EDGE_TYPES.includes(item as EdgeType))) throw new Error(`edge must list edge types: ${EDGE_TYPES.join(', ')}`);
      edges = new Set(input.edge as EdgeType[]);
    }
    if (input.offset !== undefined && operation !== 'vocabulary') throw new Error('offset is for vocabulary');
    if (operation === 'vocabulary') {  // the glossary concepts alone: no code graph to build
      const vocabulary = await snapshot.knowledge.vocabulary.vocabulary();
      const offset = integer('offset', 0, Number.MAX_SAFE_INTEGER) ?? 0;
      const limit = maxFiles ?? 100;
      const wanted = query?.trim() ? normalize(query) : undefined;
      const all = vocabulary.concepts.filter(concept => !wanted
        || [concept.term, ...concept.aliases].some(name => normalize(name).includes(wanted)));
      const concepts = all.slice(offset, offset + limit).map(({ id, term, aliases, definition, parents, seeAlso, path, line }) =>
        ({ id, term, aliases, definition, parents, seeAlso, path, line }));
      return JSON.stringify({ concepts, total: all.length, offset, ...(offset + limit < all.length ? { next: offset + limit } : {}),
        sources: vocabulary.sources });
    }
    const graph = await this.graphFor(snapshot);
    let older: { graph: CodeGraph; read?: (file: string) => Promise<string | undefined> } | undefined;
    if (operation === 'impact' && typeof input.since === 'string' && SNAPSHOT_ID.test(input.since)) {
      if (olderSnapshot) older = { graph: await this.graphFor(olderSnapshot), read: file => readText(olderSnapshot.knowledge, file) };
      else {
        const cached = this.graphs.peek(input.since);
        if (!cached) throw new Error(`since: snapshot ${input.since} is unknown or closed; give a git revision`);
        older = { graph: (await cached).graph };
      }
    }
    const typeOfId = (id: string) => graph.typedNode(id)?.type ?? (id.endsWith('/') ? 'directory' : DEFAULT_ONTOLOGY.typeOf(fileOf(id)));
    const typed = (id: string) => typeFilter === undefined || DEFAULT_ONTOLOGY.isA(typeOfId(id), typeFilter);
    const edgeKept = (edge: TypedEdge) => !edges || edges.has(edge.type);

    if (operation === 'tree' || operation === 'focus') {
      const result = operation === 'tree'
        ? graph.tree(target ?? '', clampLimits({ depth, maxFiles }, defaultLimits), true)
        : graph.focus(focusPivot(graph, target), clampLimits({ depth, maxFiles }, defaultFocusLimits), true);
      // A pivot absent from the corpus: say so and offer files with a close name instead of an empty sub-graph.
      if (operation === 'focus' && !result.nodes.length) {
        const name = ('focus' in result ? result.focus : '').split('/').pop() ?? '';
        // Same name first, then the same stem (index.html → index.md, index.ts…).
        const stem = name.replace(/\.[^.]+$/, '');
        const seen = new Set<string>();
        const suggestions = [...(name ? graph.find(name, 100) : []), ...(stem && stem !== name ? graph.find(stem, 100) : [])]
          .filter(entry => typed(entry.path) && !seen.has(entry.path) && seen.add(entry.path)).slice(0, 10);
        return JSON.stringify({ ...result, missing: true, suggestions });
      }
      // Unresolved links whose target exists but is out of the corpus leave `broken` for `excluded`.
      const split = await withExclusions(graph, result.nodes as GraphNode[], this.probeFor(snapshot));
      if (typeFilter === undefined && !edges) return JSON.stringify({ ...result, nodes: split });
      const nodes = split.filter(node => typed(node.path));
      const kept = new Set(nodes.map(node => node.path));
      const reverse = edges && reverseIndex(graph);
      const listed = (items: string[]) => [...new Set(items)].filter(item => typeFilter === undefined || kept.has(item)).sort();
      const filtered = nodes.map(node => !edges ? { ...node, links: listed(node.links), backlinks: listed(node.backlinks) } : {
        ...node,
        links: listed(graph.outgoing(node.path).filter(edgeKept).map(edge => fileOf(edge.to)).filter(item => item !== node.path)),
        backlinks: listed([node.path, ...graph.symbols(node.path).map(symbol => symbol.id)]
          .flatMap(id => reverse!.get(id) ?? []).filter(edgeKept).map(edge => fileOf(edge.from)).filter(item => item !== node.path)),
      });
      return JSON.stringify({ ...result, nodes: filtered });
    }
    if (operation === 'find') {
      if (!query?.trim()) throw new Error('find requires query');
      return JSON.stringify(graph.find(query, 100).filter(entry => typed(entry.path)).slice(0, maxFiles ?? 20));
    }
    if (operation === 'broken') {
      const limit = maxFiles ?? defaultLimits.maxFiles;
      const root = trimSlashes(target ?? '');
      const candidates = graph.files().filter(file => (!root || file === root || file.startsWith(`${root}/`)) && typed(file)
        && graph.links.unresolved(file).length > 0).map(file => graph.node(file));
      const split = await withExclusions(graph, candidates, this.probeFor(snapshot));
      // `nodes`: files with really absent targets (and their excluded ones); `excluded`: files whose only unresolved
      // targets exist but are out of the corpus (ignored, policy, hidden, outside the snapshot).
      const nodes = split.filter(node => node.broken.length);
      const excluded = split.filter(node => !node.broken.length && node.excluded?.length)
        .map(node => ({ path: node.path, excluded: node.excluded! }));
      return JSON.stringify({ root, nodes: nodes.slice(0, limit), ...(excluded.length ? { excluded: excluded.slice(0, limit) } : {}),
        truncated: nodes.length > limit || excluded.length > limit });
    }
    if (operation === 'concept') {
      if (!query?.trim()) throw new Error('concept requires query');
      const vocabulary = await snapshot.knowledge.vocabulary.vocabulary();
      let concepts = conceptIndexes.get(vocabulary);
      if (!concepts) { concepts = new ConceptIndex(vocabulary); conceptIndexes.set(vocabulary, concepts); }
      const found = await concepts.implementations(query, graph, { limit: maxFiles ?? 20, hops: depth,
        read: file => readText(snapshot.knowledge, file) });
      return JSON.stringify(typeFilter === undefined ? found : { ...found, symbols: found.symbols.filter(item => typed(item.id)) });
    }

    const limit = maxFiles ?? defaultLimits.maxFiles;
    const since = text('since');

    if (operation === 'orphans' || operation === 'cycles') {
      const root = trimSlashes(target ?? '');
      if (root && !graph.has(root) && !graph.typedNode(`${root}/`)) throw new Error(`Not in the snapshot graph: ${target}`);
      if (operation === 'orphans') {
        const found = orphans(graph, root, file => typed(file));
        return JSON.stringify({ root, nodes: found.slice(0, limit), total: found.length, truncated: found.length > limit, limits: { maxFiles: limit } });
      }
      const found = cycles(graph, root, edges ?? new Set<EdgeType>(['imports']), limit);
      let budget = limit;
      const shownCycles = [];
      for (const cycle of found) {
        if (budget <= 0) break;
        const files = cycle.files.slice(0, budget);
        budget -= files.length;
        shownCycles.push({ ...cycle, files });
      }
      return JSON.stringify({ root, cycles: shownCycles, total: found.length,
        truncated: shownCycles.length < found.length || shownCycles.some((cycle, index) => cycle.files.length < found[index].size),
        limits: { maxFiles: limit } });
    }

    const maxDepth = depth ?? defaultLimits.depth;
    if (operation === 'impact' && since !== undefined) {
      const scope = target === undefined ? '' : target.endsWith('/') ? `${trimSlashes(target)}/` : trimSlashes(target);
      if (scope && scope !== '/' && !graph.typedNode(scope)) throw new Error(`Not in the snapshot graph: ${target}`);
      const changes = await changesSince({
        graph, since, scope: trimSlashes(scope), limit,
        before: older?.graph, readBefore: older?.read,
        readAfter: file => readText(snapshot.knowledge, file),
        gitRoot: snapshot.workRoot ?? this.knowledge.root,
        accepts: file => snapshot.knowledge.acceptsFile(file),
        analyze: async documents => await analyzeFiles(documents, { cwd: snapshot.knowledge.root,
          files: snapshot.structure.map(file => file.path) }) as FileAnalysis[],
      });
      const impact = impactOf(graph, changes.seeds, { depth: maxDepth, maxFiles: limit, edges, users: changes.users });
      const nodes = impact.nodes.filter(node => typed(node.id));
      return JSON.stringify({ ...(scope ? { target: scope } : {}), since, ...(changes.revision ? { revision: changes.revision } : {}),
        changes: changes.changes, nodes, tests: impact.tests, sure: nodes.filter(node => !node.weak).length,
        truncated: impact.truncated, limits: { depth: maxDepth, maxFiles: limit } });
    }

    if (!target) throw new Error(`${operation} requires path`);
    const id = target.endsWith('/') ? `${trimSlashes(target)}/` : target.includes('#') ? target : trimSlashes(target);
    const known = id === '/' || graph.typedNode(id) !== undefined;
    if (!known) throw new Error(`Not in the snapshot graph: ${target}`);
    const reverse = reverseIndex(graph);

    if (operation === 'links' || operation === 'backlinks') {
      let list: TypedEdge[];
      if (operation === 'links') {
        list = id.endsWith('/') ? graph.contains(id) : id.includes('#')
          ? graph.outgoing(fileOf(id)).filter(edge => edge.from === id) : graph.outgoing(id);
      } else list = members(graph, id).flatMap(node => reverse.get(node) ?? []);
      const selected = list.filter(edgeKept).filter(edge => typed(operation === 'links' ? edge.to : edge.from)).map(shown);
      return JSON.stringify({ path: id, edges: selected.slice(0, limit), truncated: selected.length > limit });
    }

    // impact (B2): bounded reverse closure (who depends on this file or symbol) and the test files reached.
    const impact = impactOf(graph, [{ id }], { depth: maxDepth, maxFiles: limit, edges });
    const nodes = impact.nodes.filter(node => typed(node.id));
    return JSON.stringify({ target: id, nodes, tests: impact.tests, sure: nodes.filter(node => !node.weak).length,
      truncated: impact.truncated, limits: { depth: maxDepth, maxFiles: limit } });
  }
}

const tools = new WeakMap<AikidoKnowledgeBase, GraphTools>();
/** Releases the graph of a closed snapshot, without creating a graph manager (src/snapshots.ts). */
export function releaseSnapshotGraph(knowledge: AikidoKnowledgeBase, snapshotId: string): void { tools.get(knowledge)?.release(snapshotId); }
/** Server start: watches the live ROOT when KIMONO_WATCH=true (src/server.ts). */
export function startGraphWatch(knowledge: AikidoKnowledgeBase): boolean { return graphToolsFor(knowledge).startWatch(); }
/** Server shutdown: stops the watcher, without creating a graph manager. */
export function stopGraphWatch(knowledge: AikidoKnowledgeBase): void { tools.get(knowledge)?.close(); }
/** One graph manager per shared knowledge base (ROOT). */
export function graphToolsFor(knowledge: AikidoKnowledgeBase): GraphTools {
  let value = tools.get(knowledge);
  if (!value) { value = new GraphTools(knowledge); tools.set(knowledge, value); }
  return value;
}
