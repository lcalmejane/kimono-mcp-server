import { describe, expect, it } from 'vitest';
import { CodeGraph, type GraphChange } from '../../src/graph/code-graph.js';
import { JsonAnalysisSource } from '../../src/graph/source.js';
import type { FileAnalysis } from '../../src/graph/types.js';
import { fixture, fixtureGraph, fixtureLanguages, isDocument, link, MemorySource, parity } from './helpers.js';

const snapshotOf = (graph: CodeGraph) => ({
  files: graph.files(),
  nodes: graph.files().map(file => graph.node(file)),
  tree: graph.tree('', { depth: 9, maxFiles: 100000 }),
  directories: graph.links.directoryList().sort(),
});

/** Source over another source plus in-memory replacements, to edit fixture analyses. */
class Patched extends MemorySource {
  constructor(private readonly base: JsonAnalysisSource) { super(); }
  override async analyze(file: string): Promise<FileAnalysis | undefined> {
    this.reads.push(file);
    return this.analyses.has(file) ? this.analyses.get(file) : this.base.analyze(file);
  }
}

describe('incremental updates', () => {
  it('unit: a created file gets its backlinks without re-reading its sources', async () => {
    const item = fixture('ts');
    const source = new Patched(new JsonAnalysisSource(item.analysis));
    const { graph, listing } = await fixtureGraph('ts', { source });
    expect(graph.node('src/index.ts').broken).toEqual(['src/missing']);
    source.reads = [];
    source.put('src/missing.ts', []);
    const update = await graph.apply([{ path: 'src/missing.ts' }]);
    expect(update).toMatchObject({ mode: 'delta', added: 1, removed: 0 });
    expect(source.reads).toEqual(['src/missing.ts']);
    expect(graph.node('src/index.ts').broken).toEqual([]);
    expect(graph.node('src/index.ts').links).toContain('src/missing.ts');
    expect(graph.node('src/missing.ts').backlinks).toEqual(['src/index.ts']);
    // Same state as a fresh build of the new tree.
    const fresh = await CodeGraph.build({ files: [...listing.files, 'src/missing.ts'], directories: listing.directories },
      { source, isDocument });
    expect(snapshotOf(graph)).toEqual(snapshotOf(fresh));
  });

  it('unit: a removed file becomes a broken link, a removed directory removes its files', async () => {
    const { graph } = await fixtureGraph('ts');
    await graph.apply([{ path: 'src/util.ts', deleted: true }]);
    expect(graph.node('src/index.ts').broken).toEqual(['src/missing', 'src/util']);
    await graph.apply([{ path: 'src/types', deleted: true }]);
    expect(graph.has('src/types/config.ts')).toBe(false);
    expect(graph.links.hasDirectory('src/types')).toBe(false);
    expect(graph.node('src/index.ts').broken).toContain('src/types/config.js');
  });

  it('delta: every fixture survives remove + re-add and matches the parity output', async () => {
    for (const language of fixtureLanguages) {
      const { graph, manifest, expected, listing } = await fixtureGraph(language);
      const files = graph.files();
      const half = files.filter((_, i) => i % 2 === 0);
      await graph.apply(half.map(file => ({ path: file, deleted: true })));
      expect(graph.size, language).toBe(files.length - half.length);
      await graph.sync(listing);
      const { schema: _s, source: _o, ...wanted } = expected;
      expect(parity(graph, manifest), language).toEqual(wanted);
    }
  });

  it('delta: an edited reference moves the backlink, and an excluded path is ignored', async () => {
    const source = new MemorySource();
    source.put('a.md', [link('b.md')]);
    source.put('b.md', []);
    source.put('c.md', []);
    const graph = await CodeGraph.build({ files: ['a.md', 'b.md', 'c.md'] }, { source, isDocument });
    expect(graph.node('b.md').backlinks).toEqual(['a.md']);
    source.put('a.md', [link('c.md')]);
    source.reads = [];
    await graph.apply([{ path: 'a.md' }, { path: '.env' }, { path: 'secrets/token.md' }]);
    expect(source.reads).toEqual(['a.md']);
    expect(graph.node('b.md').backlinks).toEqual([]);
    expect(graph.node('c.md').backlinks).toEqual(['a.md']);
    expect(graph.files()).toEqual(['a.md', 'b.md', 'c.md']);
  });

  it('stamps: sync re-reads only files whose stamp changed', async () => {
    const stamps = new Map([['a.md', '1'], ['b.md', '1'], ['logo.png', '1']]);
    const source = new MemorySource(new Map(), stamps);
    source.put('a.md', [link('b.md'), link('logo.png')]);
    source.put('b.md', []);
    const graph = await CodeGraph.build({ files: ['a.md', 'b.md', 'logo.png'] }, { source, isDocument });
    expect(source.reads.sort()).toEqual(['a.md', 'b.md']);
    source.reads = [];
    stamps.set('b.md', '2');
    source.put('b.md', [link('a.md')]);
    const update = await graph.sync({ files: ['a.md', 'b.md', 'logo.png'] });
    expect(update).toMatchObject({ mode: 'delta', updated: 1, unchanged: 2 });
    expect(source.reads).toEqual(['b.md']);
    expect(graph.node('a.md').backlinks).toEqual(['b.md']);
    expect(graph.node('logo.png').backlinks).toEqual(['a.md']);
  });

  it('mass: a large change set rebuilds and equals a fresh build; a small one patches', async () => {
    const source = new MemorySource();
    const files: string[] = [];
    for (let i = 0; i < 1200; i++) {
      const file = `d${i % 12}/f${i}.md`;
      files.push(file);
      source.put(file, [link(`d${(i + 1) % 12}/f${(i + 1) % 1200}.md`), link(`d${i % 12}/gone${i}.md`, 2)]);
    }
    const graph = await CodeGraph.build({ files }, { source, isDocument });
    expect(graph.size).toBe(1200);
    // Mass: 900 files leave, 300 arrive, the links of the others change.
    const kept = files.slice(900);
    const arrived = Array.from({ length: 300 }, (_, i) => `n${i % 5}/g${i}.md`);
    for (const file of arrived) source.put(file, [link(kept[0]!), link('d0/f0.md')]);
    for (const file of kept) source.put(file, [link(arrived[0]!)]);
    const mass = await graph.sync({ files: [...kept, ...arrived] }, kept);
    expect(mass.mode).toBe('rebuild');
    const fresh = await CodeGraph.build({ files: [...kept, ...arrived] }, { source, isDocument });
    expect(snapshotOf(graph)).toEqual(snapshotOf(fresh));
    expect(graph.links.hasDirectory('d0')).toBe(true);
    expect(graph.links.hasDirectory('n4')).toBe(true);
    // Small delta on the same graph.
    const changes: GraphChange[] = [{ path: arrived[1]!, deleted: true }, { path: 'n9/new.md' }];
    source.put('n9/new.md', [link(arrived[1]!)]);
    const small = await graph.apply(changes);
    expect(small).toMatchObject({ mode: 'delta', added: 1, removed: 1 });
    expect(graph.node('n9/new.md').broken).toEqual([arrived[1]]);
    const after = await CodeGraph.build({ files: [...kept, ...arrived.filter(file => file !== arrived[1]), 'n9/new.md'] }, { source, isDocument });
    expect(snapshotOf(graph)).toEqual(snapshotOf(after));
  });
});
