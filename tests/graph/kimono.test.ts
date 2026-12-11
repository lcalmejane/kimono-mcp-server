import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { corpusConfig } from '../../src/corpus-config.js';
import { CodeGraph } from '../../src/graph/code-graph.js';
import { SnapshotGraphs, type GraphSnapshot } from '../../src/graph/snapshot-graphs.js';
import { AikidoKnowledgeBase } from '../../src/knowledge.js';
import { snapshotsFor } from '../../src/snapshots.js';
import { startWatch, watchEnabled, type WatchChange } from '../../src/watch.js';
import { DiskTextSource, isDocument, link, MemorySource } from './helpers.js';

const scratch: string[] = [];
async function project(files: Record<string, string>) {
  const parent = await mkdtemp(path.join(process.cwd(), '.local-runtime-graph-'));
  scratch.push(parent);
  const root = path.join(parent, 'project');
  vi.stubEnv('KIMONO_CACHE_DIR', path.join(parent, 'cache'));
  const write = async (file: string, content: string) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  };
  await mkdir(root, { recursive: true });
  for (const [file, content] of Object.entries(files)) await write(file, content);
  const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'rag' }));
  await knowledge.initialize();
  return { root, knowledge, write };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(scratch.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

const targets = ['.env', '.env.local', 'secrets/key.md', 'credentials.json', '.hidden/x.md', 'private/id_rsa', 'ignored/out.md',
  'notes/b.md', 'app.log'];

describe('Kimono exclusions', () => {
  it('never indexes, lists, backlinks nor reports broken ignored, hidden or secret files', async () => {
    const { root, knowledge } = await project({
      '.gitignore': 'ignored/\n',
      'docs/index.md': targets.map(target => `link: ${target}`).join('\n'),
      'notes/b.md': 'link: docs/index.md',
      '.env': 'TOKEN=1', '.env.local': 'TOKEN=2', 'secrets/key.md': 'link: docs/index.md', 'credentials.json': '{}',
      '.hidden/x.md': 'link: docs/index.md', 'private/id_rsa': 'key', 'ignored/out.md': 'link: docs/index.md', 'app.log': 'x',
    });
    const visible = (await knowledge.visibleFiles()).map(file => file.path);
    const source = new DiskTextSource(root);
    const graph = await CodeGraph.build({ files: visible }, { source, isDocument });
    expect(graph.files()).toEqual(['docs/index.md', 'notes/b.md']);
    expect(source.reads.sort()).toEqual(['docs/index.md', 'notes/b.md']);
    expect(graph.node('docs/index.md')).toEqual({
      path: 'docs/index.md',
      links: ['notes/b.md'],
      backlinks: ['notes/b.md'],
      // The gitignored file exists but is outside the corpus: like tatami-views, an unlisted explicit target is broken.
      broken: ['ignored/out.md'],
    });
    for (const target of targets.filter(item => item !== 'notes/b.md' && item !== 'ignored/out.md')) {
      expect(graph.has(target), target).toBe(false);
      expect(graph.find(path.posix.basename(target)).map(hit => hit.path), target).not.toContain(target);
    }
    // Updates cannot bring an excluded file back.
    await graph.apply([{ path: '.env' }, { path: 'secrets/key.md' }, { path: '.hidden/x.md' }, { path: 'app.log' }]);
    expect(graph.files()).toEqual(['docs/index.md', 'notes/b.md']);
  });
});

describe('snapshot graphs', () => {
  it('builds once, then derives each new snapshot reading only what changed', async () => {
    const { root, knowledge, write } = await project({ 'a.md': 'link: b.md', 'b.md': '', 'c.md': 'link: a.md' });
    const snapshots = snapshotsFor(knowledge);
    const source = new DiskTextSource(root);
    const graphs = new SnapshotGraphs({ sourceFor: () => source, isDocument });
    const graphOf = async (fresh = false) => {
      const { snapshotId } = await snapshots.begin(undefined, undefined, fresh) as { snapshotId: string };
      const result = await snapshots.withSnapshot(snapshotId, snapshot => graphs.graphFor(snapshot));
      return { snapshotId, ...result };
    };
    const first = await graphOf();
    expect(first.update.mode).toBe('build');
    expect(first.graph.node('b.md').backlinks).toEqual(['a.md']);
    expect(await graphs.peek(first.snapshotId)).toBe(await graphs.peek(first.snapshotId));

    source.reads = [];
    await write('b.md', 'link: c.md\nlink: d.md');
    await write('d.md', '');
    await knowledge.refresh();
    const second = await graphOf(true);
    expect(second.snapshotId).not.toBe(first.snapshotId);
    expect(second.update.mode).toBe('delta');
    expect(source.reads.sort()).toEqual(['b.md', 'd.md']);
    expect(second.graph.node('d.md').backlinks).toEqual(['b.md']);
    // The first snapshot keeps its capture.
    expect(first.graph.has('d.md')).toBe(false);
    expect(first.graph.node('c.md').backlinks).toEqual([]);
    await snapshots.closeAll();
  });

  it('keeps overlays and work views private to their snapshot', async () => {
    const shared = new MemorySource();
    shared.put('a.md', [link('b.md')]);
    shared.put('b.md', []);
    const work = new MemorySource(new Map(shared.analyses));
    work.put('a.md', [link('w.md')]);
    work.put('w.md', [link('a.md')]);
    const graphs = new SnapshotGraphs({ sourceFor: snapshot => snapshot.workRoot ? work : shared, isDocument });
    const plain: GraphSnapshot = { snapshotId: 's1', structure: [{ path: 'a.md' }, { path: 'b.md' }] };
    const view: GraphSnapshot = { snapshotId: 'w1', workRoot: '/tmp/task', structure: [{ path: 'a.md' }, { path: 'b.md' }, { path: 'w.md' }] };
    const base = await graphs.graphFor(plain);
    work.reads = [];
    const derived = await graphs.graphFor(view, ['a.md']);
    expect(derived.derived).toBe(true);
    expect(work.reads.sort()).toEqual(['a.md', 'w.md']);
    expect(derived.graph.node('w.md').backlinks).toEqual(['a.md']);
    expect(derived.graph.node('a.md').links).toEqual(['w.md']);
    expect(base.graph.node('a.md').links).toEqual(['b.md']);
    expect(base.graph.has('w.md')).toBe(false);
    // The next plain snapshot derives from the shared base, not from the work view.
    const next = await graphs.graphFor({ snapshotId: 's2', structure: plain.structure });
    expect(next.graph.node('a.md').links).toEqual(['b.md']);
    expect(next.derived).toBe(false);
    // Index update on ROOT: the base advances, graphs already handed out do not move.
    shared.put('c.md', [link('a.md')]);
    await graphs.advance([{ path: 'c.md' }]);
    const third = await graphs.graphFor({ snapshotId: 's3', structure: [...plain.structure, { path: 'c.md' }] });
    expect(third.graph.node('a.md').backlinks).toEqual(['c.md']);
    expect(next.graph.has('c.md')).toBe(false);
    graphs.release('s1');
    expect(graphs.peek('s1')).toBeUndefined();
  });
});

describe('declared repositories and typed edges', () => {
  it('marks edges leaving their repository (D-8) and resolves calls', async () => {
    const source = new MemorySource();
    source.put('a.md', [link('libs/core/x.ts'), link('b.md', 2)]);
    source.put('b.md', []);
    source.put('libs/core/x.ts', [
      { to: ['a.md'], kind: 'import', confidence: 'explicit', line: 1 },
      { to: ['libs/core/y.ts#helper'], kind: 'call', confidence: 'import', line: 3, from: 'Engine.run' },
      { to: ['#local'], kind: 'call', confidence: 'name', line: 4, from: 'Engine.run' },
      { to: ['#unique'], kind: 'call', confidence: 'name', line: 5 },
      { to: ['#twice'], kind: 'call', confidence: 'name', line: 6 },
    ], [
      { name: 'Engine', kind: 'class', range: { start: 1, end: 9 } },
      { name: 'run', kind: 'method', range: { start: 2, end: 8 }, parent: 'Engine' },
      { name: 'local', kind: 'function', range: { start: 10, end: 11 } },
    ]);
    source.put('libs/core/y.ts', [], [
      { name: 'helper', kind: 'function', range: { start: 1, end: 2 } },
      { name: 'unique', kind: 'function', range: { start: 3, end: 4 } },
      { name: 'twice', kind: 'function', range: { start: 5, end: 6 } },
    ]);
    source.put('libs/other.ts', [], [{ name: 'twice', kind: 'function', range: { start: 1, end: 1 } }]);
    const graph = await CodeGraph.build({ files: ['a.md', 'b.md', 'libs/core/x.ts', 'libs/core/y.ts', 'libs/other.ts'] }, {
      source, isDocument, repositories: [{ path: '', name: 'root' }, { path: 'libs/core', name: 'core' }],
    });
    expect(graph.outgoing('a.md')).toEqual([
      { from: 'a.md', to: 'libs/core/x.ts', type: 'links_to', confidence: 'explicit', line: 1, repository: 'core' },
      { from: 'a.md', to: 'b.md', type: 'links_to', confidence: 'explicit', line: 2 },
    ]);
    const out = graph.outgoing('libs/core/x.ts');
    expect(out).toContainEqual({ from: 'libs/core/x.ts', to: 'a.md', type: 'imports', confidence: 'explicit', line: 1, repository: 'root' });
    expect(out).toContainEqual({ from: 'libs/core/x.ts', to: 'libs/core/x.ts#Engine.run', type: 'defines' });
    expect(out).toContainEqual({ from: 'libs/core/x.ts#Engine.run', to: 'libs/core/y.ts#helper', type: 'calls', confidence: 'import', line: 3 });
    expect(out).toContainEqual({ from: 'libs/core/x.ts#Engine.run', to: 'libs/core/x.ts#local', type: 'calls', confidence: 'name', line: 4 });
    expect(out).toContainEqual({ from: 'libs/core/x.ts', to: 'libs/core/y.ts#unique', type: 'calls', confidence: 'name', line: 5 });
    expect(out.filter(edge => edge.type === 'calls')).toHaveLength(3);
    expect(graph.incoming('a.md')).toEqual([
      { from: 'libs/core/x.ts', to: 'a.md', type: 'imports', confidence: 'explicit', line: 1, repository: 'root' },
    ]);
    expect(graph.typedNode('libs/core/x.ts#Engine.run')).toEqual({ id: 'libs/core/x.ts#Engine.run', kind: 'symbol', type: 'method',
      path: 'libs/core/x.ts', name: 'run', range: { start: 2, end: 8 }, parent: 'Engine', repository: 'core' });
    expect(graph.typedNode('libs/')).toMatchObject({ kind: 'directory', path: 'libs' });
    expect(graph.typedNode('/')).toMatchObject({ kind: 'directory', path: '' });
    expect(graph.contains('libs').map(edge => edge.to)).toEqual(['libs/core/', 'libs/other.ts']);
    expect(graph.broken()).toEqual([]);
  });
});

describe('watcher', () => {
  it('is off unless KIMONO_WATCH=true', async () => {
    vi.stubEnv('KIMONO_WATCH', '');
    expect(watchEnabled()).toBe(false);
    expect(startWatch({ root: process.cwd(), onChange: () => undefined })).toBeUndefined();
    vi.stubEnv('KIMONO_WATCH', 'yes');
    expect(() => watchEnabled()).toThrow(/KIMONO_WATCH/);
    vi.stubEnv('KIMONO_WATCH', 'true');
    expect(watchEnabled()).toBe(true);
  });

  it('reports changed files in batches, never hidden or secret ones', async () => {
    const { root, write } = await project({ 'a.md': '' });
    const batches: WatchChange[][] = [];
    const watcher = startWatch({ root, enabled: true, debounceMs: 50, onChange: changes => { batches.push(changes); } })!;
    expect(watcher).toBeDefined();
    const seen = (file: string, deleted: boolean) => batches.flat().some(change => change.path === file && change.deleted === deleted);
    const until = async (check: () => boolean) => {
      for (let i = 0; i < 100 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 50));
      return check();
    };
    try {
      // fs.watch may start reporting a little after it is armed (macOS FSEvents): retry the write until seen.
      for (let i = 0; i < 20 && !seen('docs/new.md', false); i++) {
        await write('docs/new.md', `x${i}`);
        await until(() => seen('docs/new.md', false));
      }
      await write('.env', 'TOKEN=1');
      await write('secrets/key.md', 'k');
      await write('node_modules/p/index.js', '');
      await write('b.md', 'b');
      expect(await until(() => seen('b.md', false))).toBe(true);
      await unlink(path.join(root, 'a.md'));
      expect(await until(() => seen('a.md', true))).toBe(true);
      const reported = batches.flat().map(change => change.path);
      for (const file of ['.env', 'secrets/key.md', 'secrets', 'node_modules/p/index.js']) expect(reported).not.toContain(file);
    } finally { watcher.close(); }
    // fs.watch latency grows under a loaded test run: each wait polls up to 5 s, beyond Vitest's 5 s default.
  }, 30_000);
});

describe('embedded link rules', () => {
  it('embeds a byte-for-byte copy of rules/links.json', async () => {
    const { readFileSync } = await import('node:fs');
    expect(readFileSync('src/graph/links.default.json', 'utf8')).toBe(readFileSync('rules/links.json', 'utf8'));
  });
});
