import path from 'node:path';
import type { DeclaredRepository } from '../repositories.js';
import { repositoryOf } from '../repositories.js';
import { LinkIndex, type IndexedFile } from './link-index.js';
import { changedNames, memberNames, usedNames } from './relink.js';
import { excludedPath, trimSlashes } from './rules.js';
import type { FileAnalysisSource, FileListing } from './source.js';
import type { CodeSymbol, FileAnalysis, FocusLimits, FocusResult, GraphLimits, GraphNode, GraphResult, Reference, SearchEntry,
  TypedEdge, TypedNode } from './types.js';
import { defaultFocusLimits, defaultLimits, edgeTypeOf } from './types.js';

export interface CodeGraphOptions {
  source: FileAnalysisSource;
  /** Files that get a card and are analysed (rules/links.json `documents`); the others are plain targets. */
  isDocument: (file: string) => boolean;
  /** Declared repositories (D-8): an edge that leaves its source's repository carries the target's name. */
  repositories?: readonly DeclaredRepository[];
  /** ontology/1 type of a file node (default `file`); lot K4 plugs the ontology resolver. */
  fileType?: (file: string) => string;
  /** Above this share of changed files (and at least `massMinimum` files), `sync` rebuilds instead of patching. */
  massRatio?: number;
  massMinimum?: number;
  /** Parallel `analyze` calls when the source has no `analyzeMany`. */
  concurrency?: number;
}

/** One change: a file written (or created), or removed (a removed directory removes everything inside). */
export interface GraphChange { path: string; deleted?: boolean }

export interface GraphUpdate {
  mode: 'build' | 'delta' | 'rebuild';
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  /** Unchanged files analysed again because a name they call was defined, moved or removed; absent when none. */
  relinked?: number;
}

/** What files were before an update (undefined: absent). */
type Versions = Map<string, IndexedFile | undefined>;

export const qualifiedName = (symbol: CodeSymbol) => symbol.parent ? `${symbol.parent}.${symbol.name}` : symbol.name;
export const directoryId = (directory: string) => directory ? `${directory}/` : '/';

/**
 * Code graph of one corpus (a snapshot, an overlay or a work view): the tatami-views `LinkIndex` port, fed from a
 * file listing (Kimono exclusions already applied) and a `FileAnalysisSource`, kept up to date file by file.
 */
export class CodeGraph {
  private index: LinkIndex;
  private symbolNames?: Map<string, string[]>;

  private constructor(private readonly options: CodeGraphOptions, index?: LinkIndex) {
    this.index = index ?? new LinkIndex(options.isDocument);
  }

  /** Builds the graph of a listing. */
  static async build(listing: FileListing, options: CodeGraphOptions): Promise<CodeGraph> {
    const graph = new CodeGraph(options);
    await graph.load(listing);
    return graph;
  }

  /** Independent copy sharing the immutable file entries (derived graphs: overlays, work views). */
  clone(): CodeGraph { return new CodeGraph(this.options, this.index.clone()); }

  /** Same graph rules, another analysis source (an overlay or a work view reads its own contents). */
  withSource(source: FileAnalysisSource): CodeGraph { return new CodeGraph({ ...this.options, source }, this.index.clone()); }

  get size() { return this.index.size; }
  get links(): LinkIndex { return this.index; }

  /** Every indexed file, sorted. */
  files(): string[] { return this.index.files().sort(); }
  has(file: string) { return this.index.has(trimSlashes(file)); }

  // ---- tatami-views forms (aikido_graph tree, links, backlinks, broken, focus, find) ----

  /** Links and backlinks by reference only (the code-graph/1 contract shared with tatami-views). */
  node(file: string): GraphNode { return this.index.node(trimSlashes(file)); }
  /**
   * Same, where a sure call to another file also counts as a link: a job step and the program it runs, or two programs,
   * have no import between them.
   */
  linked(file: string): GraphNode {
    const clean = trimSlashes(file);
    const node = this.index.node(clean);
    const called = this.calledFiles(clean, new Set(node.links));
    const known = new Set(node.backlinks);
    const callers = this.index.callersOf(clean).filter(source => !known.has(source) && this.calledFiles(source).has(clean));
    return { ...node, ...(called.size ? { links: [...node.links, ...called].sort() } : {}),
      ...(callers.length ? { backlinks: [...node.backlinks, ...callers].sort() } : {}) };
  }
  /** `calls`: nodes as `linked` gives them. */
  tree(root = '', limits: GraphLimits = defaultLimits, calls = false): GraphResult {
    return this.index.query(root, limits, calls ? file => this.linked(file) : undefined);
  }
  focus(pivot: string, limits: FocusLimits = defaultFocusLimits, calls = false): FocusResult {
    return this.index.focus(pivot, limits, calls ? file => this.linked(file) : undefined);
  }
  defaultFocus(root = ''): string | undefined { return this.index.defaultFocus(root); }
  find(query: string, limit = 20): SearchEntry[] { return this.index.search(query, limit); }
  /** Files that have at least one broken reference, sorted, with those references. */
  broken(root = ''): GraphNode[] {
    const base = trimSlashes(root);
    return this.files().filter(file => !base || file === base || file.startsWith(`${base}/`))
      .map(file => this.index.node(file)).filter(node => node.broken.length);
  }

  // ---- updates ----

  /** Unit or delta update: re-reads the given files (unchanged stamps are skipped) and removes deleted ones. */
  async apply(changes: readonly GraphChange[]): Promise<GraphUpdate> {
    const result: GraphUpdate = { mode: 'delta', added: 0, updated: 0, removed: 0, unchanged: 0 };
    const written: string[] = [];
    const before: Versions = new Map();
    for (const change of changes) {
      const file = trimSlashes(change.path);
      if (!file) continue;
      if (change.deleted) { if (this.remove(file, before)) result.removed++; continue; }
      if (!excludedPath(file)) written.push(file);
    }
    await this.read([...new Set(written)], result, undefined, before);
    if (result.removed) this.index.pruneDirectories();
    this.symbolNames = undefined;
    return result;
  }

  /**
   * Brings the graph to a new listing (index update, new snapshot): files that vanished are removed, new ones read,
   * the others re-read when their stamp changed or when `changed` names them. A mass change rebuilds from scratch.
   */
  async sync(listing: FileListing, changed: readonly string[] = []): Promise<GraphUpdate> {
    const files = new Set(listing.files.map(trimSlashes).filter(file => file && !excludedPath(file)));
    const removed = this.index.files().filter(file => !files.has(file));
    const added = [...files].filter(file => !this.index.has(file));
    const forced = new Set(changed.map(trimSlashes));
    const ratio = this.options.massRatio ?? 0.5;
    const minimum = this.options.massMinimum ?? 200;
    const moving = removed.length + added.length + [...forced].filter(file => files.has(file) && this.index.has(file)).length;
    if (moving >= minimum && moving > ratio * Math.max(files.size, this.index.size)) {
      this.index = new LinkIndex(this.options.isDocument);
      const result = await this.load(listing);
      return { ...result, mode: 'rebuild' };
    }
    const result: GraphUpdate = { mode: 'delta', added: 0, updated: 0, removed: 0, unchanged: 0 };
    const before: Versions = new Map();
    for (const file of removed) if (this.remove(file, before)) result.removed++;
    for (const directory of listing.directories ?? []) this.index.addDirectory(directory);
    // Existing files: read again when forced, or when the source can tell their stamp changed.
    const existing = [...files].filter(file => this.index.has(file));
    const candidates = this.options.source.stamp ? existing : existing.filter(file => forced.has(file));
    result.unchanged += existing.length - candidates.length;
    await this.read([...added, ...candidates], result, forced, before);
    this.index.pruneDirectories(listing.directories);
    this.symbolNames = undefined;
    return result;
  }

  private async load(listing: FileListing): Promise<GraphUpdate> {
    const result: GraphUpdate = { mode: 'build', added: 0, updated: 0, removed: 0, unchanged: 0 };
    for (const directory of listing.directories ?? []) this.index.addDirectory(directory);
    await this.read([...new Set(listing.files.map(trimSlashes))].filter(file => file && !excludedPath(file)), result);
    this.symbolNames = undefined;
    return result;
  }

  /** Removes a file or a directory, and keeps in `before` what its files were. */
  private remove(file: string, before: Versions): boolean {
    const inside = this.index.has(file) ? [file] : this.index.files().filter(item => item.startsWith(`${file}/`));
    for (const item of inside) if (!before.has(item)) before.set(item, this.index.entry(item));
    return this.index.removeFile(file);
  }

  /**
   * Reads files (documents through the source, other files as plain targets) and counts what changed. `before`: what
   * the files already removed were; given for an update, whose changes are then carried to the files that call them.
   */
  private async read(files: readonly string[], result: GraphUpdate, forced: ReadonlySet<string> = new Set(), before?: Versions): Promise<void> {
    const source = this.options.source;
    const stamps = new Map<string, string | undefined>();
    if (source.stamp) await this.parallel(files, async file => { stamps.set(file, await source.stamp!(file)); });
    const toRead: string[] = [];
    for (const file of files) {
      const known = this.index.has(file);
      const stamp = stamps.get(file);
      if (known && !forced.has(file) && stamp !== undefined && this.index.stamp(file) === stamp) { result.unchanged++; continue; }
      if (before && !before.has(file)) before.set(file, this.index.entry(file));
      if (!this.options.isDocument(file)) {
        this.index.setFile(file, undefined, stamp);
        if (known) result.updated++; else result.added++;
        continue;
      }
      toRead.push(file);
    }
    const analyses = await this.analyze(toRead);
    for (const file of toRead) {
      const known = this.index.has(file);
      const analysis = analyses.get(file);
      this.index.setFile(file, analysis && this.checked(file, analysis), stamps.get(file));
      if (known) result.updated++; else result.added++;
    }
    if (before) await this.relink(before, result);
  }

  /** Analyses again the unchanged files that name something the changed ones no longer define, or now do. */
  private async relink(before: Versions, result: GraphUpdate): Promise<void> {
    const source = this.options.source;
    if (!source.analyzeMany) return;
    const relinked = new Set<string>();
    // The files read again have the same content, hence the same symbols: one round, unless the live ROOT moved meanwhile.
    for (let changed = before; changed.size;) {
      const names = new Set<string>();
      const callers = new Set<string>();
      for (const [file, old] of changed) {
        const now = this.index.entry(file);
        changedNames(file, old, now, names);
        if (old && now) continue;
        for (const name of memberNames(file)) names.add(name);
        for (const importer of this.index.sourcesOf(file)) if (this.index.entry(importer)?.calls.length) callers.add(importer);
      }
      if (names.size) for (const file of this.index.files()) {
        const wanted = usedNames(file, this.index.entry(file)!);
        const [few, many] = wanted.size < names.size ? [wanted, names] : [names, wanted];
        for (const name of few) if (many.has(name)) { callers.add(file); break; }
      }
      const files = [...callers].filter(file => !changed.has(file) && this.options.isDocument(file));
      changed = new Map(files.map(file => [file, this.index.entry(file)]));
      if (!files.length) break;
      const stamps = new Map<string, string | undefined>();
      if (source.stamp) await this.parallel(files, async file => { stamps.set(file, await source.stamp!(file)); });
      const analyses = await this.analyze(files);
      for (const file of files) {
        const analysis = analyses.get(file);
        this.index.setFile(file, analysis && this.checked(file, analysis), stamps.get(file));
        relinked.add(file);
      }
    }
    if (relinked.size) result.relinked = relinked.size;
  }

  private checked(file: string, analysis: FileAnalysis): FileAnalysis {
    if (analysis.path !== undefined && trimSlashes(analysis.path) !== file) throw new Error(`Analysis of ${analysis.path} returned for ${file}`);
    return analysis;
  }

  private async analyze(files: readonly string[]): Promise<Map<string, FileAnalysis | undefined>> {
    if (!files.length) return new Map();
    const source = this.options.source;
    if (source.analyzeMany) {
      const read = new Set(files);
      const context = this.index.files().filter(file => !read.has(file))
        .map(file => ({ path: file, symbols: this.index.entry(file)!.symbols })).filter(file => file.symbols.length);
      return source.analyzeMany(files, context);
    }
    const result = new Map<string, FileAnalysis | undefined>();
    await this.parallel(files, async file => { result.set(file, await source.analyze(file)); });
    return result;
  }

  private async parallel(files: readonly string[], task: (file: string) => Promise<void>): Promise<void> {
    const width = Math.max(1, this.options.concurrency ?? 16);
    let next = 0;
    const worker = async () => { while (next < files.length) await task(files[next++]!); };
    await Promise.all(Array.from({ length: Math.min(width, files.length) }, worker));
  }

  // ---- typed nodes and edges (code-graph/1 `node`, `edge`) ----

  private repositoryPath(file: string): string { return repositoryOf(file, this.options.repositories ?? []); }
  private repositoryName(repositoryPath: string): string {
    return (this.options.repositories ?? []).find(item => item.path === repositoryPath)?.name ?? (repositoryPath || 'root');
  }

  /** File, directory or symbol node by id; undefined when unknown. */
  typedNode(id: string): TypedNode | undefined {
    const hash = id.indexOf('#');
    if (hash > 0) {
      const file = id.slice(0, hash);
      const symbol = this.index.entry(file)?.symbols.find(item => qualifiedName(item) === id.slice(hash + 1));
      return symbol && this.symbolNode(file, symbol);
    }
    if (id === '/' || id.endsWith('/')) {
      const directory = id === '/' ? '' : id.slice(0, -1);
      return this.index.hasDirectory(directory) ? this.withRepository({ id, kind: 'directory', type: 'directory', path: directory,
        name: directory ? path.posix.basename(directory) : '' }, directory) : undefined;
    }
    return this.index.has(id) ? this.fileNode(id) : undefined;
  }

  fileNode(file: string): TypedNode {
    return this.withRepository({ id: file, kind: 'file', type: this.options.fileType?.(file) ?? 'file', path: file,
      name: path.posix.basename(file) }, file);
  }

  /** Symbols defined in a file, as typed nodes (type = symbol kind). */
  symbols(file: string): TypedNode[] {
    const clean = trimSlashes(file);
    return (this.index.entry(clean)?.symbols ?? []).map(symbol => this.symbolNode(clean, symbol));
  }

  private symbolNode(file: string, symbol: CodeSymbol): TypedNode {
    return this.withRepository({ id: `${file}#${qualifiedName(symbol)}`, kind: 'symbol', type: symbol.kind, path: file,
      name: symbol.name, range: symbol.range, ...(symbol.parent ? { parent: symbol.parent } : {}) }, file);
  }

  private withRepository(node: TypedNode, file: string): TypedNode {
    const repository = this.repositoryPath(file);
    return repository ? { ...node, repository: this.repositoryName(repository) } : node;
  }

  /** Node id of a resolved file target: a directory without home page keeps the directory id. */
  private targetId(target: string): string { return this.index.has(target) ? target : directoryId(target); }

  private edge(fromFile: string, from: string, targetPath: string, to: string, ref: Reference): TypedEdge {
    const edge: TypedEdge = { from, to, type: edgeTypeOf[ref.kind], ...(ref.weak ? { weak: true as const } : {}),
      confidence: ref.confidence, line: ref.line };
    const target = this.repositoryPath(targetPath);
    if (target !== this.repositoryPath(fromFile)) edge.repository = this.repositoryName(target);
    return edge;
  }

  /** Resolved outgoing edges of a file: file links (imports, includes, links_to, mentions), defines and calls. */
  outgoing(file: string): TypedEdge[] {
    const clean = trimSlashes(file);
    const entry = this.index.entry(clean);
    if (!entry) return [];
    const edges: TypedEdge[] = [];
    for (const ref of entry.refs) {
      const target = this.index.target(ref);
      if (target) edges.push(this.edge(clean, clean, target, this.targetId(target), ref));
    }
    for (const symbol of entry.symbols) edges.push({ from: clean, to: `${clean}#${qualifiedName(symbol)}`, type: 'defines' });
    for (const call of entry.calls) {
      const target = this.resolveCall(clean, call);
      if (target) edges.push(this.edge(clean, call.from ? `${clean}#${call.from}` : clean, target.slice(0, target.indexOf('#')), target, call));
    }
    return edges;
  }

  /** Resolved incoming file edges (backlinks with their reference kinds). */
  incoming(file: string): TypedEdge[] {
    const clean = trimSlashes(file);
    const edges: TypedEdge[] = [];
    for (const source of this.index.node(clean).backlinks) {
      for (const ref of this.index.entry(source)?.refs ?? []) if (this.index.target(ref) === clean) edges.push(this.edge(source, source, clean, clean, ref));
    }
    return edges;
  }

  /** `contains` edges of a directory: sub-directories and files directly inside. */
  contains(directory: string): TypedEdge[] {
    const base = trimSlashes(directory);
    if (!this.index.hasDirectory(base)) return [];
    const parentOf = (item: string) => { const dir = path.posix.dirname(item); return dir === '.' ? '' : dir; };
    const children = [
      ...this.index.directoryList().filter(dir => dir && parentOf(dir) === base).map(directoryId),
      ...this.index.files().filter(file => parentOf(file) === base),
    ].sort();
    return children.map(to => ({ from: directoryId(base), to, type: 'contains' as const }));
  }

  /**
   * Target symbol id of a call: `<path>#<qualifiedName>` when that symbol is indexed; `#<name>` resolves in the
   * calling file first, then to the only symbol of that name in the graph (ambiguous names stay unresolved).
   */
  resolveCall(file: string, call: Reference): string | undefined {
    for (const candidate of call.to) {
      const hash = candidate.indexOf('#');
      if (hash < 0) continue;
      const name = candidate.slice(hash + 1);
      if (hash > 0) {
        const target = candidate.slice(0, hash);
        if (this.index.entry(target)?.symbols.some(symbol => qualifiedName(symbol) === name)) return candidate;
        continue;
      }
      const local = this.index.entry(file)?.symbols.find(symbol => symbol.name === name);
      if (local) return `${file}#${qualifiedName(local)}`;
      const global = this.symbolsNamed(name);
      if (global.length === 1) return global[0];
    }
    return undefined;
  }

  /** Other files that the sure calls of a file reach, those of `known` left out. */
  private calledFiles(file: string, known: ReadonlySet<string> = new Set()): Set<string> {
    const found = new Set<string>();
    for (const call of this.index.entry(file)?.calls ?? []) {
      if (call.weak || call.confidence === 'name') continue;
      const candidates = call.to.map(candidate => candidate.slice(0, Math.max(0, candidate.indexOf('#'))));
      if (!candidates.some(target => target && target !== file && !known.has(target) && !found.has(target))) continue;
      const target = this.resolveCall(file, call);
      const reached = target?.slice(0, target.indexOf('#'));
      if (reached && reached !== file && !known.has(reached)) found.add(reached);
    }
    return found;
  }

  private symbolsNamed(name: string): string[] {
    if (!this.symbolNames) {
      this.symbolNames = new Map();
      for (const file of this.index.files()) for (const symbol of this.index.entry(file)!.symbols) {
        const list = this.symbolNames.get(symbol.name) ?? [];
        list.push(`${file}#${qualifiedName(symbol)}`);
        this.symbolNames.set(symbol.name, list);
      }
    }
    return this.symbolNames.get(name) ?? [];
  }
}
