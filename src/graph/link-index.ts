import path from 'node:path';
import { excludedPath, trimSlashes } from './rules.js';
import type { CodeSymbol, FileAnalysis, FocusLimits, FocusResult, GraphLimits, GraphNode, GraphResult, Reference, SearchEntry } from './types.js';
import { defaultFocusLimits, defaultLimits } from './types.js';

/**
 * Link index of one corpus: outgoing references per file and the reverse index of their candidates (backlinks).
 * Port of tatami-views `LinkIndex` (src/core/graph.ts, © DEDALE-SOFTWARE, MIT with Kimono, decision D-10): same
 * resolution, same `node`, `focus`, `defaultFocus`, `search` and `query`, including the behaviours frozen in the
 * code-graph fixtures. It holds no I/O: `CodeGraph` feeds it from a listing and a `FileAnalysisSource`.
 */

/** One indexed file. `refs`: non-call references (tatami-views `LinkRef`); `analysis`: symbols and calls, when read. */
export interface IndexedFile {
  stamp?: string;
  refs: readonly Reference[];
  symbols: readonly CodeSymbol[];
  calls: readonly Reference[];
  /** Names called or included that no file defines (`FileAnalysis.unknown`). */
  unknown?: readonly string[];
  /** The analyser broke on this file (`FileAnalysis.failed`). */
  failed?: true;
}

const homeFiles = ['index.html', 'index.md'];
const defaultFocusFiles = ['index.md', 'index.html'];
const posix = path.posix;

/** Other files named by the call candidates of an entry. */
function calledPaths(file: string, entry: IndexedFile | undefined): Set<string> {
  const paths = new Set<string>();
  for (const call of entry?.calls ?? []) for (const candidate of call.to) {
    const hash = candidate.indexOf('#');
    if (hash > 0) paths.add(candidate.slice(0, hash));
  }
  paths.delete(file);
  return paths;
}

export class LinkIndex {
  private readonly entries = new Map<string, IndexedFile>();
  private readonly incoming = new Map<string, Set<string>>();
  /** File named by a call candidate (`path#name`) → the files that hold such a call. */
  private readonly callers = new Map<string, Set<string>>();
  private readonly directories = new Set<string>(['']);

  /** `isDocument`: files that get a card and enter `query` (rules/links.json `documents`). */
  constructor(readonly isDocument: (file: string) => boolean) {}

  get size() { return this.entries.size; }
  files(): string[] { return [...this.entries.keys()]; }
  has(file: string) { return this.entries.has(file); }
  entry(file: string): IndexedFile | undefined { return this.entries.get(file); }
  hasDirectory(directory: string) { return this.directories.has(directory); }
  directoryList(): string[] { return [...this.directories]; }
  stamp(file: string) { return this.entries.get(file)?.stamp; }
  /** Every candidate target of a file (to know which files a change touches). */
  linksOf(file: string): string[] { return [...new Set((this.entries.get(file)?.refs ?? []).flatMap(ref => ref.to))]; }
  /** Files having `target` among their candidates. */
  sourcesOf(target: string): string[] { return [...this.incoming.get(target) ?? []]; }
  /** Files with a call whose candidates name a symbol of `target` (whether it wins is for the caller to resolve). */
  callersOf(target: string): string[] { return [...this.callers.get(target) ?? []]; }

  /** Copy for a derived graph (overlay, work view): later changes never reach this index. */
  clone(): LinkIndex {
    const copy = new LinkIndex(this.isDocument);
    for (const directory of this.directories) copy.directories.add(directory);
    for (const [file, entry] of this.entries) copy.entries.set(file, entry);
    for (const [target, sources] of this.incoming) copy.incoming.set(target, new Set(sources));
    for (const [target, sources] of this.callers) copy.callers.set(target, new Set(sources));
    return copy;
  }

  /** A listed directory (it may hold no file yet). Excluded directories are ignored. */
  addDirectory(directory: string): void {
    const clean = trimSlashes(directory);
    if (clean && excludedPath(clean)) return;
    for (let dir = clean; dir && dir !== '.'; dir = posix.dirname(dir)) this.directories.add(dir);
  }

  /**
   * Sets one file from its analysis (undefined: a plain target, never read). Returns false for an excluded path.
   * References are split as in the contract: calls feed symbol edges, the others are tatami-views links.
   */
  setFile(file: string, analysis?: Pick<FileAnalysis, 'symbols' | 'references' | 'unknown' | 'failed'>, stamp?: string): boolean {
    if (excludedPath(file)) return false;
    const references = analysis?.references ?? [];
    this.set(file, {
      ...(stamp !== undefined ? { stamp } : {}),
      refs: references.filter(ref => ref.kind !== 'call'),
      calls: references.filter(ref => ref.kind === 'call'),
      symbols: analysis?.symbols ?? [],
      ...(analysis?.unknown?.length ? { unknown: analysis.unknown } : {}),
      ...(analysis?.failed ? { failed: true } : {}),
    });
    for (let dir = posix.dirname(file); dir !== '.'; dir = posix.dirname(dir)) this.directories.add(dir);
    return true;
  }

  /** Removes a file, or every file of a removed directory. Returns true when something was removed. */
  removeFile(file: string): boolean {
    const previous = this.entries.get(file);
    if (!previous) {
      const inside = this.files().filter(item => item.startsWith(`${file}/`));
      for (const item of inside) this.removeFile(item);
      for (const dir of [...this.directories]) if (dir && (dir === file || dir.startsWith(`${file}/`))) this.directories.delete(dir);
      return inside.length > 0;
    }
    this.unlink(file, previous);
    this.entries.delete(file);
    return true;
  }

  /** Drops directories that no longer hold any file and were not listed explicitly since (after a mass removal). */
  pruneDirectories(listed: Iterable<string> = []): void {
    const keep = new Set<string>(['']);
    for (const directory of listed) for (let dir = directory; dir && dir !== '.'; dir = posix.dirname(dir)) keep.add(dir);
    for (const file of this.entries.keys()) for (let dir = posix.dirname(file); dir !== '.'; dir = posix.dirname(dir)) keep.add(dir);
    for (const dir of [...this.directories]) if (!keep.has(dir)) this.directories.delete(dir);
  }

  private unlink(file: string, entry: IndexedFile | undefined) {
    const drop = (index: Map<string, Set<string>>, target: string) => {
      const sources = index.get(target);
      if (!sources) return;
      sources.delete(file);
      if (!sources.size) index.delete(target);
    };
    for (const ref of entry?.refs ?? []) for (const target of ref.to) drop(this.incoming, target);
    for (const target of calledPaths(file, entry)) drop(this.callers, target);
  }

  private set(file: string, entry: IndexedFile) {
    this.unlink(file, this.entries.get(file));
    this.entries.set(file, entry);
    // Every candidate is indexed: a file created later gets its backlinks without reading the sources again.
    const add = (index: Map<string, Set<string>>, target: string) => {
      let sources = index.get(target);
      if (!sources) index.set(target, sources = new Set());
      sources.add(file);
    };
    for (const ref of entry.refs) for (const target of ref.to) add(this.incoming, target);
    for (const target of calledPaths(file, entry)) add(this.callers, target);
  }

  /** A link to a directory means its home page (index.html, then index.md); a directory without one is not broken. */
  resolve(target: string): string | undefined {
    if (this.entries.has(target)) return target;
    if (!this.directories.has(target)) return undefined;
    const home = homeFiles.map(name => target ? `${target}/${name}` : name).find(file => this.entries.has(file));
    return home ?? target;
  }

  /** Target of a reference: the first candidate that resolves. */
  target(ref: Reference): string | undefined {
    for (const candidate of ref.to) { const found = this.resolve(candidate); if (found) return found; }
    return undefined;
  }

  node(file: string): GraphNode {
    const refs = this.entries.get(file)?.refs ?? [];
    const resolved = refs.map(ref => this.target(ref));
    // Candidate sources: keep those whose reference really leads here (a higher-priority candidate may win elsewhere).
    const sources = new Set(this.incoming.get(file) ?? []);
    const name = file.slice(file.lastIndexOf('/') + 1);
    if (homeFiles.includes(name)) {
      const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
      for (const source of this.incoming.get(dir) ?? []) sources.add(source);
    }
    const backlinks = [...sources].filter(source => source !== file
      && (this.entries.get(source)?.refs ?? []).some(ref => this.target(ref) === file));
    return {
      path: file,
      links: [...new Set(resolved.filter((target): target is string => !!target))].sort(),
      backlinks: backlinks.sort(),
      // Excluded target (hidden, secret): out of the view, never said broken, without telling whether it exists.
      broken: [...new Set(refs.filter((ref, i) => !resolved[i] && !ref.weak && !ref.to.every(excludedPath))
        .map(ref => ref.to[0]!))].sort(),
    };
  }

  /**
   * Unresolved explicit (non-weak) references of a file, with their candidates: what `node().broken` is made of, plus
   * the references whose candidates are all excluded by a path rule (`ruled`: hidden, secret, temporary), which `node`
   * leaves out. Lets a caller with file-system access tell excluded targets from absent ones.
   */
  unresolved(file: string): { target: string; candidates: readonly string[]; ruled: boolean }[] {
    return (this.entries.get(file)?.refs ?? [])
      .filter(ref => !ref.weak && ref.to.length > 0 && !!ref.to[0] && !this.target(ref))
      .map(ref => ({ target: ref.to[0]!, candidates: ref.to, ruled: ref.to.every(excludedPath) }));
  }

  /**
   * Sub-graph centred on `focus`: BFS upstream (backlinks, negative rank) and downstream (links, positive rank),
   * radius `depth`, cap `maxFiles`; the nearest neighbours are kept first. `nodeOf`: what a file is linked to.
   */
  focus(focus: string, limits: FocusLimits = defaultFocusLimits, nodeOf = (file: string) => this.node(file)): FocusResult {
    const pivot = trimSlashes(focus);
    if (!this.entries.has(pivot)) return { focus: pivot, nodes: [], truncated: false, limits };
    const ranks = new Map<string, number>([[pivot, 0]]);
    const frontier: { path: string; rank: number }[] = [{ path: pivot, rank: 0 }];
    let truncated = false;
    while (frontier.length) {
      const current = frontier.shift()!;
      if (Math.abs(current.rank) >= limits.depth) continue;
      const node = nodeOf(current.path);
      const neighbours = current.rank <= 0 ? node.backlinks.map(p => ({ path: p, rank: current.rank - 1 })) : [];
      if (current.rank >= 0) neighbours.push(...node.links.map(p => ({ path: p, rank: current.rank + 1 })));
      for (const next of neighbours) {
        if (ranks.has(next.path) || !this.entries.has(next.path)) continue;
        if (ranks.size >= limits.maxFiles) { truncated = true; break; }
        ranks.set(next.path, next.rank);
        frontier.push(next);
      }
    }
    const nodes = [...ranks].map(([p, rank]) => ({ ...nodeOf(p), rank }))
      .sort((a, b) => a.rank - b.rank || a.path.localeCompare(b.path));
    return { focus: pivot, nodes, truncated, limits };
  }

  /** Default pivot of a folder: index.md, then index.html (opposite to the home-page order), else the first `query` node. */
  defaultFocus(root: string): string | undefined {
    const base = trimSlashes(root);
    const home = defaultFocusFiles.map(name => base ? `${base}/${name}` : name).find(file => this.entries.has(file));
    if (home) return home;
    return this.query(base, defaultLimits).nodes[0]?.path;
  }

  /** Finds files by name in the whole corpus: exact name, name prefix, name contains, path contains; then shortest path. */
  search(query: string, limit = 20): SearchEntry[] {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    const scored: { path: string; name: string; score: number }[] = [];
    for (const file of this.entries.keys()) {
      const name = file.slice(file.lastIndexOf('/') + 1).toLowerCase();
      const score = name === needle ? 0 : name.startsWith(needle) ? 1 : name.includes(needle) ? 2
        : file.toLowerCase().includes(needle) ? 3 : -1;
      if (score >= 0) scored.push({ path: file, name: file.slice(file.lastIndexOf('/') + 1), score });
    }
    return scored
      .sort((a, b) => a.score - b.score || a.path.length - b.path.length || a.path.localeCompare(b.path))
      .slice(0, limit)
      .map(({ path: file, name }) => ({ path: file, name }));
  }

  /** Documents under `root` (bounded depth), with links and backlinks, even outside `root`. */
  query(root: string, limits: GraphLimits = defaultLimits, nodeOf = (file: string) => this.node(file)): GraphResult {
    const base = trimSlashes(root);
    const depthOf = (file: string) => posix.relative(base || '.', posix.dirname(file)).split('/').filter(p => p && p !== '.').length;
    const files = this.files();
    const inScope = files
      .filter(file => this.isDocument(file) && (!base || file === base || file.startsWith(`${base}/`)) && depthOf(file) < limits.depth + 1)
      .sort((a, b) => depthOf(a) - depthOf(b) || a.localeCompare(b));
    const directories = [...this.directories]
      .filter(dir => dir && dir !== base && posix.dirname(dir) === (base || '.'))
      .filter(dir => files.some(file => this.isDocument(file) && file.startsWith(`${dir}/`)))
      .sort();
    return {
      root: base,
      directories,
      nodes: inScope.slice(0, limits.maxFiles).map(file => nodeOf(file)),
      truncated: inScope.length > limits.maxFiles,
      limits,
    };
  }
}
