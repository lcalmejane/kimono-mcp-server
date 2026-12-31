// A graph updated file by file equals a graph built again, whatever the change: random edits of a project in many languages.
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { CodeGraph } from '../src/graph/code-graph.js';
import type { FileAnalysis } from '../src/graph/types.js';
import { analyzeFiles } from '../src/semantic.js';
import { nativeAnalyzer } from './native-env.js';
import { randomFrom, sources } from './sources.js';

describe.skipIf(!nativeAnalyzer)('a graph updated after random changes', () => {
  beforeEach(() => {
    vi.stubEnv('KIMONO_SEMANTIC_BIN', nativeAnalyzer!);
    vi.stubEnv('KIMONO_SEMANTIC_PERSISTENT_WORKER', 'false');
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  // KIMONO_RANDOM_SEEDS=100,101… tries other series.
  const seeds = process.env.KIMONO_RANDOM_SEEDS?.split(',').map(Number) ?? [1, 2, 101, 107];
  it.each(seeds)('equals a whole build (seed %i)', async seed => {
    const random = randomFrom(seed);
    // Few names and folders: many homonyms, across languages too.
    const names = ['PAY', 'CUST', 'RUN', 'pay', 'Tool', 'helper'];
    const extensions = Object.keys(sources);
    const file = () => `${random.pick(['', 'lib/', 'src/app/'])}${random.pick(names)}.${random.pick(extensions)}`;
    const content = (path: string) => sources[path.split('.').pop()!]!(random.below(4) ? path.split('/').pop()!.split('.')[0]! : random.pick(names),
      Array.from({ length: random.below(4) }, () => random.pick(names)));
    const listing = new Map<string, string>();
    for (let count = 0; count < 60; count++) { const path = file(); listing.set(path, content(path)); }

    const source = { analyze: async () => undefined, stamp: async (path: string) => listing.get(path),
      analyzeMany: async (files: readonly string[], context: readonly { path: string; symbols: readonly unknown[] }[]) => {
        const analyses = await analyzeFiles(files.map(path => ({ path, content: listing.get(path)! })), { files: [...listing.keys()], context: context as never });
        return new Map<string, FileAnalysis | undefined>(analyses.map(analysis => [analysis.path, analysis as FileAnalysis]));
      } };
    const options = { source, isDocument: () => true };
    const state = (graph: CodeGraph) => Object.fromEntries(graph.files().sort().map(path => [path,
      { out: graph.outgoing(path), symbols: graph.links.entry(path)!.symbols, unknown: graph.links.entry(path)!.unknown }]));

    const graph = await CodeGraph.build({ files: [...listing.keys()] }, options);
    const history: string[] = [];
    let linked = 0;
    for (let step = 1; step <= 25; step++) {
      for (let change = 0; change <= random.below(3); change++) {
        const path = random.pick([...listing.keys()]);
        const old = listing.get(path)!, lines = old.split('\n'), at = random.below(lines.length);
        const added = file();
        const [what, act] = random.pick<[string, () => void]>([
          ['write', () => listing.set(path, content(path))],
          ['delete', () => listing.delete(path)],
          ['add', () => listing.set(added, content(added))],
          ['move', () => { listing.delete(path); listing.set(`moved/${path.split('/').pop()}`, old); }],
          ['drop a line', () => listing.set(path, lines.toSpliced(at, 1).join('\n'))],
          ['repeat a line', () => listing.set(path, lines.toSpliced(at, 0, lines[at]!).join('\n'))],
          ['cut', () => listing.set(path, old.slice(0, random.below(old.length + 1)))],
        ]);
        act();
        history.push(`${step}: ${what} ${what === 'add' ? added : path}`);
      }
      await graph.sync({ files: [...listing.keys()] });
      const built = state(await CodeGraph.build({ files: [...listing.keys()] }, options));
      expect(state(graph), history.join('\n')).toEqual(built);
      linked += Object.values(built).reduce((sum, { out }) => sum + out.length, 0);
    }
    // The projects do hold links: an empty graph would equal another one.
    expect(linked).toBeGreaterThan(1_000);
  });
});
