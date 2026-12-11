import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { createHash } from 'node:crypto';
import type { AikidoKnowledgeBase } from './knowledge.js';
import { DEFAULT_ONTOLOGY } from './ontology.js';
import { declaredRepositories } from './repositories.js';
import type { CodeContext } from './retrieval.js';
import { analyzeFiles } from './semantic.js';
import type { KnowledgeSnapshot } from './snapshots.js';
import {
  clampLimits, CodeGraph, ConceptIndex, defaultFocusLimits, defaultLimits, documentPredicate, loadLinkRules, SnapshotGraphs,
  trimSlashes, type CodeSymbol, type EdgeType, type FileAnalysis, type FileAnalysisSource, type GraphChange, type GraphNode,
  type GraphSnapshot, type TypedEdge,
} from './graph/index.js';
import type { VocabularyData } from './query-plan.js';

/**
 * `aikido_graph` (lot K4, plan §4.5): the code graph of a snapshot (lot K3) fed by the native `analyze` command
 * (lot K2), with the ontology types (O0) and the glossary concepts (K6). Forms of `tree`, `focus` and `find` are
 * exactly those of tatami-views (`graphResult`, `focusResult`, `searchResult`), plus the `snapshotId` used.
 */

export const GRAPH_OPERATIONS = ['tree', 'links', 'backlinks', 'broken', 'focus', 'find', 'impact', 'concept'] as const;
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
      snapshotId: { type: 'string' },
    },
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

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
const reverseIndexes = new WeakMap<CodeGraph, Map<string, TypedEdge[]>>();

/** Typed edges as returned to clients: a `name` edge is never presented as sure. */
const shown = (edge: TypedEdge): TypedEdge => edge.confidence === 'name' && !edge.weak ? { ...edge, weak: true } : edge;
const fileOf = (id: string) => { const hash = id.indexOf('#'); return hash > 0 ? id.slice(0, hash) : id.replace(/\/$/, ''); };

/** Incoming typed edges of every node id (files, directories, symbols) of an immutable snapshot graph. */
function reverseIndex(graph: CodeGraph): Map<string, TypedEdge[]> {
  let index = reverseIndexes.get(graph);
  if (!index) {
    index = new Map();
    for (const file of graph.files()) for (const edge of graph.outgoing(file)) {
      if (edge.type === 'defines') continue;
      const list = index.get(edge.to) ?? [];
      list.push(edge);
      index.set(edge.to, list);
    }
    reverseIndexes.set(graph, index);
  }
  return index;
}

export class GraphTools {
  private readonly graphs: SnapshotGraphs;
  /** Files of the last shared (non-derived) listing, to tell deletions on `aikido_index update`. */
  private lastListing?: Set<string>;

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

  /** Graph of a Kimono snapshot. A snapshot narrowed by `paths` is a private variant, like an overlay or a work view. */
  async graphFor(snapshot: KnowledgeSnapshot): Promise<CodeGraph> {
    const view: CorpusGraphSnapshot = {
      snapshotId: snapshot.snapshotId, structure: snapshot.structure, structureVersion: snapshot.structureVersion,
      workRoot: snapshot.workRoot ?? (snapshot.paths ? `paths:${snapshot.paths.join(',')}` : undefined),
      provenance: snapshot.provenance, knowledge: snapshot.knowledge,
    };
    if (!view.workRoot && !snapshot.provenance.overlay && !snapshot.provenance.work) this.lastListing = new Set(snapshot.structure.map(file => file.path));
    return (await this.graphs.graphFor(view)).graph;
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

  /** Symbols and neighbours for `aikido_file` outline and `aikido_search` snap/expand on one snapshot. */
  codeContext(snapshot: KnowledgeSnapshot): CodeContext {
    return {
      symbols: (file, content) => fileSymbols(file, content, snapshot.knowledge.root),
      neighbors: async (file, limit) => {
        const graph = await this.graphFor(snapshot);
        if (!graph.has(file)) return [];
        const node = graph.node(file);
        return [...new Set([...node.links, ...node.backlinks])].filter(item => item !== file).slice(0, limit);
      },
    };
  }

  async call(snapshot: KnowledgeSnapshot, input: Record<string, unknown>): Promise<string> {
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
    const graph = await this.graphFor(snapshot);
    const typeOfId = (id: string) => graph.typedNode(id)?.type ?? (id.endsWith('/') ? 'directory' : DEFAULT_ONTOLOGY.typeOf(fileOf(id)));
    const typed = (id: string) => typeFilter === undefined || DEFAULT_ONTOLOGY.isA(typeOfId(id), typeFilter);
    const edgeKept = (edge: TypedEdge) => !edges || edges.has(edge.type);

    if (operation === 'tree' || operation === 'focus') {
      const result = operation === 'tree'
        ? graph.tree(target ?? '', clampLimits({ depth, maxFiles }, defaultLimits))
        : graph.focus(target ?? graph.defaultFocus('') ?? '', clampLimits({ depth, maxFiles }, defaultFocusLimits));
      if (typeFilter === undefined && !edges) return JSON.stringify(result);
      const nodes = (result.nodes as GraphNode[]).filter(node => typed(node.path));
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
      const nodes = graph.broken(target ?? '').filter(node => typed(node.path));
      return JSON.stringify({ root: trimSlashes(target ?? ''), nodes: nodes.slice(0, limit), truncated: nodes.length > limit });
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

    if (!target) throw new Error(`${operation} requires path`);
    const id = target.endsWith('/') ? `${trimSlashes(target)}/` : target.includes('#') ? target : trimSlashes(target);
    const known = id === '/' || graph.typedNode(id) !== undefined;
    if (!known) throw new Error(`Not in the snapshot graph: ${target}`);
    const limit = maxFiles ?? defaultLimits.maxFiles;
    const reverse = reverseIndex(graph);
    /** A file stands for itself and its symbols; a symbol or a directory for itself. */
    const members = (node: string) => node.includes('#') || node.endsWith('/') ? [node] : [node, ...graph.symbols(node).map(symbol => symbol.id)];

    if (operation === 'links' || operation === 'backlinks') {
      let list: TypedEdge[];
      if (operation === 'links') {
        list = id.endsWith('/') ? graph.contains(id) : id.includes('#')
          ? graph.outgoing(fileOf(id)).filter(edge => edge.from === id) : graph.outgoing(id);
      } else list = members(id).flatMap(node => reverse.get(node) ?? []);
      const selected = list.filter(edgeKept).filter(edge => typed(operation === 'links' ? edge.to : edge.from)).map(shown);
      return JSON.stringify({ path: id, edges: selected.slice(0, limit), truncated: selected.length > limit });
    }

    // impact: bounded reverse closure (who depends on this file or symbol). Structural edges are not dependencies.
    const maxDepth = depth ?? defaultLimits.depth;
    const reached = new Map<string, { id: string; depth: number; edge: EdgeType; weak?: true }>();
    let frontier: Array<{ id: string; weak: boolean }> = [{ id, weak: false }];
    let truncated = false;
    for (let level = 1; level <= maxDepth && frontier.length && !truncated; level++) {
      const next: Array<{ id: string; weak: boolean }> = [];
      for (const item of frontier) {
        for (const edge of members(item.id).flatMap(node => reverse.get(node) ?? [])) {
          if (edge.type === 'contains' || edge.type === 'defines' || !edgeKept(edge)) continue;
          const source = edge.from;
          if (source === id || fileOf(source) === fileOf(id) && !id.includes('#')) continue;
          const weak = item.weak || !!edge.weak || edge.confidence === 'name';
          const seen = reached.get(source);
          if (seen) { if (seen.weak && !weak && seen.depth === level) delete seen.weak; continue; }
          if (reached.size >= limit) { truncated = true; break; }
          reached.set(source, { id: source, depth: level, edge: edge.type, ...(weak ? { weak: true as const } : {}) });
          next.push({ id: source, weak });
        }
        if (truncated) break;
      }
      frontier = next;
    }
    const nodes = [...reached.values()].filter(node => typed(node.id));
    return JSON.stringify({ target: id, nodes, sure: nodes.filter(node => !node.weak).length, truncated,
      limits: { depth: maxDepth, maxFiles: limit } });
  }
}

const tools = new WeakMap<AikidoKnowledgeBase, GraphTools>();
/** One graph manager per shared knowledge base (ROOT). */
export function graphToolsFor(knowledge: AikidoKnowledgeBase): GraphTools {
  let value = tools.get(knowledge);
  if (!value) { value = new GraphTools(knowledge); tools.set(knowledge, value); }
  return value;
}
