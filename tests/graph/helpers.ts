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
