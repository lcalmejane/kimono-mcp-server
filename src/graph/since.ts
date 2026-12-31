import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { CodeGraph } from './code-graph.js';
import { analysisSide, diffFile, gitBlobId, graphSide, removedUsers, type EdgeKey, type FileSide, type ImpactSeed, type ImpactUser } from './impact.js';
import { excludedPath, trimSlashes } from './rules.js';
import type { FileAnalysis } from './types.js';

const run = promisify(execFile);

/**
 * Change differential `since` (E3, lot K7): what changed between an earlier state and a snapshot graph (files,
 * symbols, dependency edges), and the seeds of its impact. The earlier state is the graph of an earlier snapshot, or
 * a git revision of the repository holding `scope` (its tree is compared blob by blob with the snapshot contents;
 * earlier versions of changed files are analysed again, their references resolved against the current graph).
 */

/** Earlier versions re-read from git, at most (beyond, the remaining files are listed but not analysed). */
export const SINCE_ANALYSED_FILES = 200;
const REVISION = /^(?!-)(?!.*\.\.)[\w./~^@{}+-]{1,200}$/;

export interface SinceOptions {
  graph: CodeGraph;
  since: string;
  /** ROOT-relative file or directory restricting the differential; '' for the whole snapshot. */
  scope: string;
  /** Cap of every listed category (maxFiles). */
  limit: number;
  /** Graph of the earlier snapshot (snapshot `since`). */
  before?: CodeGraph;
  readBefore?(file: string): Promise<string | undefined>;
  readAfter(file: string): Promise<string | undefined>;
  /** Directory of the snapshot contents on disk (ROOT or the task worktree), for a git revision. */
  gitRoot: string;
  /** Corpus rule for a file that only exists in the revision. */
  accepts(file: string): boolean;
  analyze(documents: Array<{ path: string; content: string }>): Promise<FileAnalysis[]>;
}

export interface SinceChanges {
  files: { added: string[]; removed: string[]; modified: string[] };
  symbols: { added: string[]; removed: string[]; modified: string[] };
  edges: { added: EdgeKey[]; removed: EdgeKey[] };
  truncated: boolean;
}

export interface SinceResult { changes: SinceChanges; seeds: ImpactSeed[]; users: ImpactUser[]; revision?: string }

const inScope = (scope: string, file: string) => !scope || file === scope || file.startsWith(`${scope}/`);

async function parallel<T>(items: readonly T[], task: (item: T) => Promise<void>, width = 16): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length) await task(items[next++]);
  }));
}

export async function changesSince(options: SinceOptions): Promise<SinceResult> {
  const { graph, scope } = options;
  const files = { added: [] as string[], removed: [] as string[], modified: [] as string[] };
  const before = new Map<string, FileSide | undefined>();
  const after = new Map<string, FileSide | undefined>();
  let revision: string | undefined;
  let truncated = false;

  if (options.before) {
    const old = options.before;
    const known = new Set(graph.files().filter(file => inScope(scope, file)));
    for (const file of old.files().filter(file => inScope(scope, file))) if (!known.has(file)) files.removed.push(file);
    for (const file of known) {
      if (!old.has(file)) files.added.push(file);
      else if (old.links.entry(file) !== graph.links.entry(file) && old.links.stamp(file) !== graph.links.stamp(file)) files.modified.push(file);
      else if (old.links.stamp(file) === undefined && JSON.stringify(old.links.entry(file)) !== JSON.stringify(graph.links.entry(file))) files.modified.push(file);
    }
    await parallel([...files.modified, ...files.removed, ...files.added], async file => {
      const [previous, current] = await Promise.all([
        old.has(file) ? options.readBefore?.(file) : undefined, graph.has(file) ? options.readAfter(file) : undefined]);
      before.set(file, graphSide(old, file, previous));
      after.set(file, graphSide(graph, file, previous === undefined ? undefined : current));
    });
  } else {
    if (!REVISION.test(options.since)) throw new Error('since must be a snapshotId or a git revision (branch, tag, commit, HEAD~n)');
    const scopeFile = scope && graph.has(scope);
    const directory = scopeFile ? path.posix.dirname(scope).replace(/^\.$/, '') : scope;
    const cwd = path.join(options.gitRoot, directory);
    const git = async (args: string[]) => (await run('git', ['-C', cwd, ...args], { maxBuffer: 256 * 1024 * 1024 })).stdout;
    try { revision = (await git(['rev-parse', '--verify', '--quiet', `${options.since}^{commit}`])).trim(); }
    catch { throw new Error(`since: ${options.since} is neither an open snapshot nor a revision of the git repository at ${directory || '.'}`); }
    const blobs = new Map<string, string>();
    for (const line of (await git(['ls-tree', '-r', '-z', revision])).split('\0')) {
      const match = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(line);
      if (!match) continue;
      const file = directory ? `${directory}/${match[2]}` : match[2];
      if (inScope(scope, file)) blobs.set(file, match[1]);
    }
    const current = graph.files().filter(file => inScope(scope, file));
    const known = new Set(current);
    const texts = new Map<string, string>();
    await parallel(current, async file => {
      const content = await options.readAfter(file);
      if (content === undefined) return;
      const blob = blobs.get(file);
      if (!blob) { files.added.push(file); texts.set(file, content); }
      else if (gitBlobId(content) !== blob) { files.modified.push(file); texts.set(file, content); }
    });
    for (const file of blobs.keys()) {
      if (known.has(file) || excludedPath(file) || !options.accepts(file)) continue;
      const parent = path.posix.dirname(file);
      if (parent === '.' || graph.links.hasDirectory(trimSlashes(parent))) files.removed.push(file);
    }
    const earlier = [...files.modified, ...files.removed].sort();
    if (earlier.length > SINCE_ANALYSED_FILES) truncated = true;
    const documents: Array<{ path: string; content: string }> = [];
    await parallel(earlier.slice(0, SINCE_ANALYSED_FILES), async file => {
      const relative = directory ? file.slice(directory.length + 1) : file;
      const content = await git(['show', `${revision}:./${relative}`]).catch(() => undefined);
      if (content !== undefined && !content.includes('\0')) documents.push({ path: file, content });
    }, 8);
    const analyses = new Map((documents.length ? await options.analyze(documents) : []).map(analysis => [analysis.path, analysis]));
    const contents = new Map(documents.map(document => [document.path, document.content]));
    for (const file of [...files.added, ...earlier]) {
      const analysis = analyses.get(file);
      const old = contents.get(file);
      before.set(file, analysis ? analysisSide(graph, file, analysis.symbols, analysis.references, old) : undefined);
      after.set(file, graphSide(graph, file, analysis && old !== undefined ? texts.get(file) : undefined));
    }
  }

  const symbols = { added: [] as string[], removed: [] as string[], modified: [] as string[] };
  const edges = { added: [] as EdgeKey[], removed: [] as EdgeKey[] };
  const changed = [...files.added, ...files.removed, ...files.modified].sort();
  for (const file of changed) {
    const diff = diffFile(file, before.get(file), after.get(file));
    symbols.added.push(...diff.symbols.added); symbols.removed.push(...diff.symbols.removed); symbols.modified.push(...diff.symbols.modified);
    edges.added.push(...diff.edges.added); edges.removed.push(...diff.edges.removed);
  }

  // Seeds: modified symbols (sure); a modified file is a weak seed (its importers may not call a changed symbol).
  const seeds: ImpactSeed[] = [...symbols.modified.map(id => ({ id })), ...files.modified.map(id => ({ id, weak: true }))];
  const users = removedUsers(graph, files.removed, symbols.removed.filter(id => graph.typedNode(id) === undefined),
    options.before);

  const cap = <T>(list: T[]) => { if (list.length > options.limit) truncated = true; return list.slice(0, options.limit); };
  const sorted = (list: string[]) => cap([...list].sort());
  return {
    changes: {
      files: { added: sorted(files.added), removed: sorted(files.removed), modified: sorted(files.modified) },
      symbols: { added: sorted(symbols.added), removed: sorted(symbols.removed), modified: sorted(symbols.modified) },
      edges: { added: cap(edges.added), removed: cap(edges.removed) },
      truncated,
    },
    seeds, users, ...(revision ? { revision } : {}),
  };
}
