import { readFile, stat } from 'node:fs/promises';
import type { FileAnalysisSource } from '../../src/graph/source.js';
import type { FileAnalysis, Reference } from '../../src/graph/types.js';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { CodeGraph, type CodeGraphOptions } from '../../src/graph/code-graph.js';
import { documentPredicate, loadLinkRules } from '../../src/graph/rules.js';
import { JsonAnalysisSource, listDirectory } from '../../src/graph/source.js';

export const packageRoot = path.resolve(import.meta.dirname, '../..');
export const fixturesRoot = path.join(packageRoot, 'tests/fixtures/code-graph');
export const fixtureLanguages = readdirSync(fixturesRoot).filter(name => !name.startsWith('.')).sort();
export const isDocument = documentPredicate(loadLinkRules().extensions);

export function fixture(language: string) {
  const dir = path.join(fixturesRoot, language);
  const read = <T>(file: string): T => JSON.parse(readFileSync(path.join(dir, file), 'utf8')) as T;
  return {
    dir,
    repo: path.join(dir, 'repo'),
    analysis: path.join(dir, 'expected/analysis'),
    manifest: read<{ focus: string[]; search: string[] }>('fixture.json'),
    expected: read<any>('expected/graph.json'),
  };
}

export async function fixtureGraph(language: string, options: Partial<CodeGraphOptions> = {}) {
  const item = fixture(language);
  const listing = await listDirectory(item.repo);
  const graph = await CodeGraph.build(listing, { source: new JsonAnalysisSource(item.analysis), isDocument, ...options });
  return { ...item, listing, graph };
}

/** Parity projection: exactly the members of expected/graph.json (source is informative). */
export function parity(graph: CodeGraph, manifest: { focus: string[]; search: string[] }) {
  const files = graph.files();
  return {
    files,
    nodes: files.map(file => graph.node(file)),
    tree: graph.tree('', { depth: 2, maxFiles: 100 }),
    focus: manifest.focus.map(pivot => graph.focus(pivot, { depth: 2, maxFiles: 50 })),
    search: manifest.search.map(query => ({ query, results: graph.find(query) })),
  };
}


/** Tiny analyser for tests: each line `link: a/b.md` (explicit) or `weak: a/b.md` becomes a reference. */
export function analyseText(file: string, text: string): FileAnalysis {
  const references: Reference[] = [];
  text.split('\n').forEach((line, i) => {
    const match = /^(link|weak|import): (\S+)$/.exec(line.trim());
    if (!match) return;
    const kind = match[1] === 'import' ? 'import' : match[1] === 'weak' ? 'mention' : 'link';
    references.push({ to: [match[2]!], kind, confidence: match[1] === 'weak' ? 'name' : 'explicit', line: i + 1,
      ...(match[1] === 'weak' ? { weak: true as const } : {}) });
  });
  return { path: file, language: 'md', symbols: [], references };
}

/** Analysis source over files on disk (stamp = size + mtime), counting reads. */
export class DiskTextSource implements FileAnalysisSource {
  reads: string[] = [];
  constructor(readonly root: string) {}
  async analyze(file: string) {
    this.reads.push(file);
    const text = await readFile(path.join(this.root, file), 'utf8').catch(() => undefined);
    return text === undefined ? undefined : analyseText(file, text);
  }
  async stamp(file: string) {
    const info = await stat(path.join(this.root, file)).catch(() => undefined);
    return info ? `${info.size}:${info.mtimeMs}` : undefined;
  }
}

/** In-memory analysis source (file → analysis), counting reads; no stamps unless `stamps` is set. */
export class MemorySource implements FileAnalysisSource {
  reads: string[] = [];
  constructor(readonly analyses = new Map<string, FileAnalysis>(), readonly stamps?: Map<string, string>) {
    if (stamps) this.stamp = async (file: string) => this.stamps!.get(file);
  }
  stamp?: (file: string) => Promise<string | undefined>;
  async analyze(file: string) { this.reads.push(file); return this.analyses.get(file); }
  put(file: string, references: Reference[], symbols: FileAnalysis['symbols'] = []) {
    this.analyses.set(file, { path: file, language: 'md', symbols, references });
  }
}

export const link = (to: string | string[], line = 1): Reference =>
  ({ to: Array.isArray(to) ? to : [to], kind: 'link', confidence: 'explicit', line });
