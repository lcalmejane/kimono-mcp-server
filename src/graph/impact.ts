import { createHash } from 'node:crypto';
import type { CodeGraph } from './code-graph.js';
import { directoryId, qualifiedName } from './code-graph.js';
import type { CodeSymbol, EdgeType, Reference, TypedEdge } from './types.js';

/**
 * Impact (B2), change differential (E3) and audits (B4) over an immutable snapshot graph (lot K7). Pure functions of
 * `CodeGraph`: the MCP surface (src/graph-tools.ts) reads files, git and snapshots, then calls them.
 */

export const fileOf = (id: string) => { const hash = id.indexOf('#'); return hash > 0 ? id.slice(0, hash) : id.replace(/\/$/, ''); };

const reverseIndexes = new WeakMap<CodeGraph, Map<string, TypedEdge[]>>();

/** Incoming typed edges of every node id (files, directories, symbols) of an immutable snapshot graph; no `defines`. */
export function reverseIndex(graph: CodeGraph): Map<string, TypedEdge[]> {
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

/** A file stands for itself and its symbols; a symbol or a directory for itself. */
export const members = (graph: CodeGraph, node: string) =>
  node.includes('#') || node.endsWith('/') ? [node] : [node, ...graph.symbols(node).map(symbol => symbol.id)];

/** Test files, by the usual conventions of the indexed languages. */
export function testFile(file: string): boolean {
  return /(^|\/)(tests?|__tests__|specs?)\//.test(file)
    || /\.(test|spec)\.[cm]?[jt]sx?$/.test(file)
    || /(^|\/)test_[^/]+\.py$|_test\.(py|go|rb|rs)$|_spec\.rb$|Tests?\.(java|kt|cs|swift)$/.test(file);
}

/** `to`: beyond depth 1, the files of the level before that the node depends on. */
export interface ImpactNode { id: string; depth: number; edge: EdgeType; weak?: true; to?: string[] }
export interface ImpactTest { path: string; depth: number; weak?: true }
export interface ImpactSeed { id: string; weak?: boolean }
/** Dependents found without a resolved edge (users of a removed file or symbol): depth 1, from their raw references. */
export interface ImpactUser { from: string; edge: EdgeType; weak: boolean }
export interface ImpactOptions {
  depth: number;
  maxFiles: number;
  edges?: ReadonlySet<EdgeType>;
  /** Extra depth-1 dependents (removed targets have no resolved incoming edge). */
  users?: readonly ImpactUser[];
}
export interface ImpactResult { nodes: ImpactNode[]; tests: ImpactTest[]; truncated: boolean }

/** Programs (`module` symbols) around a symbol: running the program runs it, so their callers depend on it too. */
function programsAround(graph: CodeGraph, id: string): string[] {
  const programs: string[] = [];
  let node = id.includes('#') ? graph.typedNode(id) : undefined;
  while (node?.parent) {
    node = graph.typedNode(`${fileOf(id)}#${node.parent}`);
    if (node?.type === 'module') programs.push(node.id);
  }
  return programs;
}

/**
 * Bounded reverse closure: who depends on the seeds (files or symbols). Structural edges (`contains`, `defines`) are
 * not dependencies; a path through a name-only edge, or from a weak seed, is weak, and a node is weak when all its paths
 * are. Seeds are never reported (`users` are), and a file that is a seed or reached as a whole does not bring in its own
 * symbols. At each level, files not reached yet come before further symbols of the others: `maxFiles` never hides a file
 * behind symbols. `tests`: test files among the dependents (sure first, then by depth).
 */
export function impactOf(graph: CodeGraph, seeds: readonly ImpactSeed[], options: ImpactOptions): ImpactResult {
  const reverse = reverseIndex(graph);
  const seedIds = new Set(seeds.map(seed => seed.id));
  const seedFiles = new Set(seeds.filter(seed => !seed.id.includes('#')).map(seed => fileOf(seed.id)));
  const own = (source: string) => seedIds.has(source) || seedFiles.has(fileOf(source));
  const reached = new Map<string, ImpactNode>();
  const files = new Set<string>();
  let truncated = false;
  let frontier = seeds.map(seed => ({ id: seed.id, weak: !!seed.weak }));
  for (let level = 1; level <= options.depth && (frontier.length || level === 1) && !truncated; level++) {
    const found: Array<{ source: string; edge: EdgeType; weak: boolean; to?: string; user?: true }> = [];
    if (level === 1) for (const user of options.users ?? []) {
      if (!options.edges || options.edges.has(user.edge)) found.push({ source: user.from, edge: user.edge, weak: user.weak, user: true });
    }
    for (const item of frontier) {
      const whole = !item.id.includes('#');
      for (const edge of [...members(graph, item.id), ...programsAround(graph, item.id)].flatMap(node => reverse.get(node) ?? [])) {
        if (edge.type === 'contains' || edge.type === 'defines' || (options.edges && !options.edges.has(edge.type))) continue;
        if (whole && fileOf(edge.from) === item.id) continue;
        found.push({ source: edge.from, edge: edge.type, weak: item.weak || !!edge.weak || edge.confidence === 'name',
          ...(level > 1 ? { to: fileOf(item.id) } : {}) });
      }
    }
    const first: typeof found = [], rest: typeof found = [];
    for (const item of found) {
      if (!item.user && own(item.source)) continue;
      const file = fileOf(item.source);
      if (files.has(file)) rest.push(item); else { files.add(file); first.push(item); }
    }
    const next = new Set<string>();
    for (const { source, edge, weak, to } of [...first, ...rest]) {
      const seen = reached.get(source);
      if (seen) {
        // Sure at last: what depends on it is, too.
        if (seen.weak && !weak) { delete seen.weak; next.add(source); }
        if (seen.depth === level && to && to !== fileOf(source) && !seen.to?.includes(to)) (seen.to ??= []).push(to);
        continue;
      }
      if (reached.size >= options.maxFiles) { truncated = true; continue; }
      reached.set(source, { id: source, depth: level, edge, ...(weak ? { weak: true as const } : {}),
        ...(to && to !== fileOf(source) ? { to: [to] } : {}) });
      next.add(source);
    }
    frontier = [...next].map(id => ({ id, weak: !!reached.get(id)!.weak }));
  }
  const nodes = [...reached.values()];
  const tests = new Map<string, ImpactTest>();
  for (const node of nodes) {
    const file = fileOf(node.id);
    if (!testFile(file)) continue;
    const known = tests.get(file);
    if (!known) tests.set(file, { path: file, depth: node.depth, ...(node.weak ? { weak: true as const } : {}) });
    else {
      if (!node.weak) delete known.weak;
      known.depth = Math.min(known.depth, node.depth);
    }
  }
  return { nodes, truncated, tests: [...tests.values()].sort((a, b) => Number(!!a.weak) - Number(!!b.weak) || a.depth - b.depth || a.path.localeCompare(b.path)) };
}

// ---- change differential (E3) ----

/** One side of a changed file: its symbols, its outgoing dependency edges (no `defines`) and, when known, its text. */
export interface FileSide { symbols: readonly CodeSymbol[]; edges: readonly TypedEdge[]; text?: string }
export interface EdgeKey { from: string; to: string; type: EdgeType }
export interface FileChanges {
  symbols: { added: string[]; removed: string[]; modified: string[] };
  edges: { added: EdgeKey[]; removed: EdgeKey[] };
}

/** Outgoing dependency edges of a file of the graph (resolved), without `defines`. */
export const dependencyEdges = (graph: CodeGraph, file: string): TypedEdge[] => graph.outgoing(file).filter(edge => edge.type !== 'defines');

/** A graph file as one side of a differential. */
export const graphSide = (graph: CodeGraph, file: string, text?: string): FileSide | undefined => {
  const entry = graph.links.entry(file);
  return entry ? { symbols: entry.symbols, edges: dependencyEdges(graph, file), ...(text !== undefined ? { text } : {}) } : undefined;
};

/**
 * One side from a raw analysis of another version of a file (a git revision): its references are resolved against
 * the current graph, which is what the impact is computed on (an approximation for targets that moved meanwhile).
 */
export function analysisSide(graph: CodeGraph, file: string, symbols: readonly CodeSymbol[], references: readonly Reference[], text?: string): FileSide {
  const edges: TypedEdge[] = [];
  const types: Record<string, EdgeType> = { import: 'imports', include: 'includes', link: 'links_to', call: 'calls', mention: 'mentions' };
  for (const ref of references) {
    if (ref.kind === 'call') {
      const target = graph.resolveCall(file, ref);
      if (target) edges.push({ from: ref.from ? `${file}#${ref.from}` : file, to: target, type: 'calls' });
      continue;
    }
    const target = graph.links.target(ref);
    if (target) edges.push({ from: file, to: graph.has(target) ? target : directoryId(target), type: types[ref.kind] });
  }
  return { symbols, edges, ...(text !== undefined ? { text } : {}) };
}

const lineHash = (text: string, start: number, end: number) =>
  createHash('sha256').update(text.split('\n').slice(start - 1, end).join('\n')).digest('base64url');

/**
 * Symbols and edges that changed between two versions of a file. A symbol is modified when its text changed (both
 * texts known), else when its signature or its length changed. Moving a symbol without editing it is no change.
 */
export function diffFile(file: string, before: FileSide | undefined, after: FileSide | undefined): FileChanges {
  const byId = (side?: FileSide) => new Map((side?.symbols ?? []).map(symbol => [`${file}#${qualifiedName(symbol)}`, symbol]));
  const old = byId(before), now = byId(after);
  const modified = [...now].filter(([id, symbol]) => {
    const previous = old.get(id);
    if (!previous) return false;
    if (before?.text !== undefined && after?.text !== undefined) {
      return lineHash(before.text, previous.range.start, previous.range.end) !== lineHash(after.text, symbol.range.start, symbol.range.end);
    }
    return previous.signature !== symbol.signature || previous.range.end - previous.range.start !== symbol.range.end - symbol.range.start;
  }).map(([id]) => id);
  const key = (edge: EdgeKey) => `${edge.from}\0${edge.to}\0${edge.type}`;
  const edges = (side?: FileSide) => new Map((side?.edges ?? []).map(edge => [key(edge), { from: edge.from, to: edge.to, type: edge.type }]));
  const oldEdges = edges(before), newEdges = edges(after);
  return {
    symbols: { added: [...now.keys()].filter(id => !old.has(id)), removed: [...old.keys()].filter(id => !now.has(id)), modified },
    edges: { added: [...newEdges].filter(([id]) => !oldEdges.has(id)).map(([, edge]) => edge),
      removed: [...oldEdges].filter(([id]) => !newEdges.has(id)).map(([, edge]) => edge) },
  };
}

/**
 * Depth-1 users of removed files and symbols. In the current graph: a reference whose candidates name a removed file, a
 * call naming a removed symbol (`path#name` sure, bare `#name` weak), or a called name nothing defines any more (weak).
 * `before`, the earlier graph when there is one, tells which calls did reach the symbol.
 */
export function removedUsers(graph: CodeGraph, removedFiles: readonly string[], removedSymbols: readonly string[], before?: CodeGraph): ImpactUser[] {
  const users: ImpactUser[] = [];
  const types: Record<string, EdgeType> = { import: 'imports', include: 'includes', link: 'links_to', mention: 'mentions' };
  for (const file of removedFiles) for (const source of graph.links.sourcesOf(file)) {
    const ref = graph.links.entry(source)?.refs.find(item => item.to.includes(file));
    if (ref) users.push({ from: source, edge: types[ref.kind] ?? 'imports', weak: !!ref.weak || ref.confidence === 'name' });
  }
  if (!removedSymbols.length) return users;
  const exact = new Set(removedSymbols);
  const names = new Set(removedSymbols.map(id => `#${id.slice(id.indexOf('#') + 1).split('.').pop()}`));
  for (const file of graph.files()) for (const call of graph.links.entry(file)?.calls ?? []) {
    const sure = call.to.some(candidate => exact.has(candidate));
    if (!sure && !call.to.some(candidate => names.has(candidate))) continue;
    if (graph.resolveCall(file, call)) continue; // still resolves to a living symbol
    users.push({ from: call.from ? `${file}#${call.from}` : file, edge: 'calls', weak: !sure || !!call.weak || call.confidence === 'name' });
  }
  const reached = new Set(users.map(user => user.from));
  const lost = new Set(removedSymbols.map(id => id.slice(id.indexOf('#') + 1).split('.').pop()!.toUpperCase()));
  const looking = graph.files().filter(file => graph.links.entry(file)!.unknown?.some(name => lost.has(name.toUpperCase())));
  for (const file of looking) {
    if (!before) { if (!reached.has(file)) users.push({ from: file, edge: 'calls', weak: true }); continue; }
    for (const call of before.links.entry(file)?.calls ?? []) {
      const from = call.from ? `${file}#${call.from}` : file;
      const target = before.resolveCall(file, call);
      if (!target || !exact.has(target) || reached.has(from)) continue;
      reached.add(from);
      users.push({ from, edge: 'calls', weak: !!call.weak || call.confidence === 'name' });
    }
  }
  return users;
}

/** Git blob id of a text (sha1 of `blob <size>\0<bytes>`), to compare snapshot contents with a revision tree. */
export function gitBlobId(content: string): string {
  const bytes = Buffer.from(content, 'utf8');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

// ---- audits (B4) ----

/** Files that are entry points by convention: never reported as orphans. */
export function entryPoint(file: string): boolean {
  const base = file.slice(file.lastIndexOf('/') + 1);
  return testFile(file)
    || /^(index|main|cli|app|server|mod|lib|__init__|__main__|setup|build|manage)\.[^.]+$/i.test(base)
    || /^(readme|changelog|license|licence|contributing|security|notice|agents|claude)(\.[^.]+)?$/i.test(base)
    || /\.config\.[cm]?[jt]s$|\.d\.ts$/.test(base)
    || /(^|\/)(scripts|bin|examples?|benchmarks?|\.github|fixtures)\//.test(file);
}

/**
 * Orphans: document files (rules/links.json `documents`) under `root` that nothing references (no incoming edge on
 * the file or its symbols from another file), entry points excepted. Sorted by path.
 */
export function orphans(graph: CodeGraph, root: string, keep: (file: string) => boolean = () => true): string[] {
  const reverse = reverseIndex(graph);
  const inside = (file: string) => !root || file === root || file.startsWith(`${root}/`);
  return graph.files().filter(file => inside(file) && graph.links.isDocument(file) && !entryPoint(file) && keep(file)
    && !members(graph, file).some(node => (reverse.get(node) ?? []).some(edge => edge.type !== 'contains' && fileOf(edge.from) !== file)));
}

export interface Cycle { size: number; files: string[]; path: string[] }

/**
 * Dependency cycles between files under `root` (strongly connected components of size > 1, or a file depending on
 * itself), over sure edges of the given types (default `imports`). A call inside one file is no cycle between files.
 * Each cycle gives its files (at most `maxFiles`) and one concrete loop. Largest first.
 */
export function cycles(graph: CodeGraph, root: string, types: ReadonlySet<EdgeType>, maxFiles: number): Cycle[] {
  const inside = (file: string) => !root || file === root || file.startsWith(`${root}/`);
  const nodes = graph.files().filter(inside);
  const known = new Set(nodes);
  const next = new Map<string, string[]>();
  for (const file of nodes) {
    const targets = new Set<string>();
    for (const edge of graph.outgoing(file)) {
      if (!types.has(edge.type) || edge.weak || edge.confidence === 'name') continue;
      const target = fileOf(edge.to);
      if (known.has(target) && (target !== file || edge.type !== 'calls')) targets.add(target);
    }
    next.set(file, [...targets].sort());
  }
  // Tarjan, iterative (no recursion limit on large graphs).
  const index = new Map<string, number>(), low = new Map<string, number>(), stack: string[] = [], onStack = new Set<string>();
  const components: string[][] = [];
  let counter = 0;
  for (const start of nodes) {
    if (index.has(start)) continue;
    const work: Array<{ node: string; child: number }> = [{ node: start, child: 0 }];
    index.set(start, counter); low.set(start, counter++); stack.push(start); onStack.add(start);
    while (work.length) {
      const frame = work[work.length - 1];
      const children = next.get(frame.node)!;
      if (frame.child < children.length) {
        const child = children[frame.child++];
        if (!index.has(child)) {
          index.set(child, counter); low.set(child, counter++); stack.push(child); onStack.add(child);
          work.push({ node: child, child: 0 });
        } else if (onStack.has(child)) low.set(frame.node, Math.min(low.get(frame.node)!, index.get(child)!));
        continue;
      }
      work.pop();
      if (work.length) { const parent = work[work.length - 1].node; low.set(parent, Math.min(low.get(parent)!, low.get(frame.node)!)); }
      if (low.get(frame.node) === index.get(frame.node)) {
        const component: string[] = [];
        let item: string;
        do { item = stack.pop()!; onStack.delete(item); component.push(item); } while (item !== frame.node);
        if (component.length > 1 || next.get(frame.node)!.includes(frame.node)) components.push(component.sort());
      }
    }
  }
  return components.sort((a, b) => b.length - a.length || a[0].localeCompare(b[0])).map(component => {
    const members = new Set(component);
    // Shortest loop back to the first file (breadth-first inside the component).
    const first = component[0];
    const parent = new Map<string, string>();
    const queue = [first];
    let loop: string[] = [first, first];
    search: while (queue.length) {
      const node = queue.shift()!;
      for (const child of next.get(node)!) {
        if (!members.has(child)) continue;
        if (child === first) {
          const path = [node];
          for (let at = node; at !== first; at = parent.get(at)!) path.push(parent.get(at)!);
          loop = [...path.reverse(), first];
          break search;
        }
        if (!parent.has(child)) { parent.set(child, node); queue.push(child); }
      }
    }
    return { size: component.length, files: component.slice(0, maxFiles), path: loop };
  });
}
