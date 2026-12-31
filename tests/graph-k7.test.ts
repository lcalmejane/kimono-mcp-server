// K7 (plan-kimono-code-graph §4.5, §7.4): pack (E1), impact with tests (B2), since (E3), orphans and cycles (B4),
// watcher and snapshot release wiring.
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { corpusConfig } from '../src/corpus-config.js';
import { GraphTools, graphToolsFor } from '../src/graph-tools.js';
import { AikidoKnowledgeBase } from '../src/knowledge.js';
import { runtimeFor } from '../src/runtime-tools.js';
import { startHttpServer } from '../src/server.js';
import { FAKE_ANALYZE, FILES } from './helpers/graph-fixture.js';

const run = promisify(execFile);
const EXTRA: Record<string, string> = {
  'tests/a.test.ts': "import { run } from '../src/a'\nfunction t() {\n  run();\n}\n",
  'src/x.ts': "import { yy } from './y'\nexport function xx() {\n  yy();\n}\n",
  'src/y.ts': "import { xx } from './x'\nexport function yy() {\n  xx();\n}\n",
};

const scratch: string[] = [];
let root: string;
let knowledge: AikidoKnowledgeBase;

beforeEach(async () => {
  const parent = await mkdtemp(path.join(process.cwd(), '.local-graph-k7-'));
  scratch.push(parent);
  root = path.join(parent, 'project');
  vi.stubEnv('KIMONO_CACHE_DIR', path.join(parent, 'cache'));
  vi.stubEnv('KIMONO_SNAPSHOT_SCOPE', 'call');
  const binary = path.join(parent, 'fake-analyze.cjs');
  await writeFile(binary, FAKE_ANALYZE);
  await chmod(binary, 0o700);
  vi.stubEnv('KIMONO_SEMANTIC_BIN', binary);
  vi.stubEnv('KIMONO_SEMANTIC_PERSISTENT_WORKER', 'false');
  for (const [file, content] of Object.entries({ ...FILES, ...EXTRA })) await write(file, content);
  knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'rag' }));
  await knowledge.initialize();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  graphToolsFor(knowledge).close();
  await Promise.all(scratch.splice(0).map(directory => rm(directory,
    // The closed server may still be writing its last status there.
    { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));
});

async function write(file: string, content: string) {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), content);
}

const call = async (name: string, input: Record<string, unknown>) => JSON.parse(await runtimeFor(knowledge).call(name, input));
const graph = (input: Record<string, unknown>) => call('aikido_graph', input);
const search = (input: Record<string, unknown>) => call('aikido_search', input);
const git = (...args: string[]) => run('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]);

/** Edits for the differential: helper's body changes, d.ts disappears, e.ts appears. */
async function change() {
  await write('src/b.ts', 'export function helper(x: number) {\n  return x + 1;\n}\n');
  await unlink(path.join(root, 'src/d.ts'));
  await write('src/e.ts', 'export function fresh() {\n  return 3;\n}\n');
  await call('aikido_index', { operation: 'update', mode: 'literal' });
}

describe('impact (B2)', () => {
  it('keeps the K4 form and lists the test files reached', async () => {
    const impact = await graph({ operation: 'impact', path: 'src/b.ts#helper' });
    expect(impact.target).toBe('src/b.ts#helper');
    expect(impact.nodes).toEqual(expect.arrayContaining([
      { id: 'src/a.ts#run', depth: 1, edge: 'calls' }, { id: 'tests/a.test.ts#t', depth: 2, edge: 'calls', to: ['src/a.ts'] }]));
    expect(impact.tests).toEqual([{ path: 'tests/a.test.ts', depth: 2 }]);
    expect(impact.limits).toEqual({ depth: 2, maxFiles: 100 });
    expect((await graph({ operation: 'impact', path: 'src/b.ts#helper', depth: 1 })).tests).toEqual([]);
  });
});

describe('since (E3)', () => {
  it('diffs against a git revision: files, symbols, edges, and their impact', async () => {
    await git('init', '-q');
    await git('add', '-A');
    await git('commit', '-q', '-m', 'base');
    await change();
    const result = await graph({ operation: 'impact', since: 'HEAD' });
    expect(result.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(result.changes.files).toEqual({ added: ['src/e.ts'], removed: ['src/d.ts'], modified: ['src/b.ts'] });
    expect(result.changes.symbols).toEqual({ added: ['src/e.ts#fresh'], removed: ['src/d.ts#loose'], modified: ['src/b.ts#helper'] });
    // loose called helper by name only: its edge disappears with d.ts.
    expect(result.changes.edges.removed).toEqual([{ from: 'src/d.ts#loose', to: 'src/b.ts#helper', type: 'calls' }]);
    const byId = Object.fromEntries(result.nodes.map((node: { id: string }) => [node.id, node]));
    expect(byId['src/a.ts#run']).toEqual({ id: 'src/a.ts#run', depth: 1, edge: 'calls' });
    expect(byId['src/a.ts']).toMatchObject({ depth: 1, edge: 'imports', weak: true });
    expect(result.tests).toEqual([{ path: 'tests/a.test.ts', depth: 2 }]);
    expect(result.sure).toBe(result.nodes.filter((node: { weak?: true }) => !node.weak).length);

    // Scoped to a file; unknown revisions and option injection are refused.
    const scoped = await graph({ operation: 'impact', since: 'HEAD', path: 'src/b.ts' });
    expect(scoped.changes.files).toEqual({ added: [], removed: [], modified: ['src/b.ts'] });
    await expect(graph({ operation: 'impact', since: 'no-such-branch' })).rejects.toThrow('neither an open snapshot nor a revision');
    await expect(graph({ operation: 'impact', since: '--output=x' })).rejects.toThrow('since must be a snapshotId or a git revision');
    await expect(graph({ operation: 'tree', since: 'HEAD' })).rejects.toThrow('since is for impact');
  });

  it('diffs against an earlier open snapshot, and refuses a closed one', async () => {
    const begun = await call('aikido_snapshot', { operation: 'begin' });
    await graph({ operation: 'tree', snapshotId: begun.snapshotId });
    await change();
    const result = await graph({ operation: 'impact', since: begun.snapshotId });
    expect(result.revision).toBeUndefined();
    expect(result.changes.files).toEqual({ added: ['src/e.ts'], removed: ['src/d.ts'], modified: ['src/b.ts'] });
    expect(result.changes.symbols.modified).toEqual(['src/b.ts#helper']);
    expect(result.nodes.map((node: { id: string }) => node.id)).toContain('src/a.ts#run');
    await call('aikido_snapshot', { operation: 'end', snapshotId: begun.snapshotId });
    await expect(graph({ operation: 'impact', since: begun.snapshotId })).rejects.toThrow('unknown or closed');
  });
});

describe('audits (B4)', () => {
  it('lists orphans outside entry points and import cycles, bounded', async () => {
    const found = await graph({ operation: 'orphans' });
    expect(found.nodes).toEqual(['docs/glossary.md', 'src/c.ts', 'src/d.ts']);
    expect(found).toMatchObject({ root: '', total: 3, truncated: false, limits: { maxFiles: 100 } });
    const typed = await graph({ operation: 'orphans', path: 'src/', type: 'code', maxFiles: 1 });
    expect(typed).toMatchObject({ root: 'src', nodes: ['src/c.ts'], total: 2, truncated: true });

    const loops = await graph({ operation: 'cycles' });
    expect(loops.cycles).toEqual([{ size: 2, files: ['src/x.ts', 'src/y.ts'], path: ['src/x.ts', 'src/y.ts', 'src/x.ts'] }]);
    expect(loops).toMatchObject({ total: 1, truncated: false });
    // Through calls as well (x and y call each other); none under docs/.
    expect((await graph({ operation: 'cycles', edge: ['calls'] })).cycles).toHaveLength(1);
    expect((await graph({ operation: 'cycles', path: 'docs/' })).cycles).toEqual([]);
    const capped = await graph({ operation: 'cycles', maxFiles: 1 });
    expect(capped.cycles[0].files).toEqual(['src/x.ts']);
    expect(capped.truncated).toBe(true);
  });
});

describe('pack (E1)', () => {
  it('packs a symbol: signature, text, callers and callees, file neighbours', async () => {
    const packed = await search({ query: 'helper', pack: true });
    expect(packed.snapshotId).toEqual(expect.any(String));
    expect(packed.via).toBe('symbol');
    expect(packed.items[0]).toEqual({
      path: 'src/b.ts', lines: [1, 3], symbol: 'helper', kind: 'function', signature: 'function helper(x: number)',
      calledBy: [{ id: 'src/a.ts#run' }, { id: 'src/d.ts#loose', weak: true }],
      text: 'export function helper(x: number) {\n  return x;\n}',
    });
    expect(packed.neighbors['src/b.ts'].backlinks).toEqual(expect.arrayContaining(['src/a.ts', 'docs/index.md']));
    const byId = await search({ query: 'src/a.ts#run', pack: true });
    expect(byId.items[0]).toMatchObject({ symbol: 'run', calls: [{ id: 'src/b.ts#helper' }, { id: 'src/a.ts#local', weak: true }],
      calledBy: [{ id: 'src/c.ts#main' }, { id: 'tests/a.test.ts#t' }] });
  });

  it('packs a question from a snapped search, and a file from its outline', async () => {
    const packed = await search({ query: 'return x', pack: true, mode: 'literal' });
    expect(packed.via).toBe('search');
    expect(packed.items[0]).toMatchObject({ path: 'src/b.ts', lines: [1, 3], symbol: 'helper' });
    // Breadth first: one hit per file, the remaining hits listed in others with their ranges.
    const broad = await search({ query: 'function', pack: true, mode: 'literal', limit: 2 });
    expect(new Set(broad.items.map((item: { path: string }) => item.path)).size).toBe(2);
    expect(broad.others[0]).toEqual({ path: expect.any(String), ranges: [expect.any(Array)] });
    expect(broad.truncated).toBe(true);
    const file = await search({ query: 'src/a.ts', pack: true });
    expect(file.via).toBe('file');
    expect(file.items.map((item: { symbol: string }) => item.symbol)).toEqual(['run', 'local']);
  });

  it('stays within maxBytes and lists what did not fit in more', async () => {
    const body = Array.from({ length: 300 }, (_, index) => `  helper(${index}); // ${'x'.repeat(40)}`).join('\n');
    await write('src/big.ts', `import { helper } from './b'\nexport function big() {\n${body}\n}\n`);
    await call('aikido_index', { operation: 'update', mode: 'literal' });
    const raw = await runtimeFor(knowledge).call('aikido_search', { query: 'big', pack: true, maxBytes: 4096 });
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(4096);
    const packed = JSON.parse(raw);
    expect(packed.truncated).toBe(true);
    const item = packed.items[0];
    expect(item.lines).toEqual([2, 303]);
    expect(item.textLines[0]).toBe(2);
    expect(packed.more[0]).toEqual({ path: 'src/big.ts', startLine: item.textLines[1] + 1, endLine: 303 });
  });

  it('refuses pack with batches or excerpts, and ignores pack=false', async () => {
    await expect(search({ queries: ['a'], pack: true })).rejects.toThrow('pack takes one query');
    await expect(search({ query: 'a', pack: true, detail: 'excerpts' })).rejects.toThrow('pack takes one query');
    await expect(search({ query: 'a', pack: 'yes' })).rejects.toThrow('pack must be boolean');
    expect((await search({ query: 'helper', pack: false })).results.length).toBeGreaterThan(0);
  });
});

describe('server wiring', () => {
  it('releases the graph of a closed snapshot', async () => {
    const begun = await call('aikido_snapshot', { operation: 'begin' });
    await graph({ operation: 'tree', snapshotId: begun.snapshotId });
    const graphs = (graphToolsFor(knowledge) as unknown as { graphs: { peek(id: string): unknown } }).graphs;
    expect(graphs.peek(begun.snapshotId)).toBeDefined();
    await call('aikido_snapshot', { operation: 'end', snapshotId: begun.snapshotId });
    expect(graphs.peek(begun.snapshotId)).toBeUndefined();
  });

  it('advances the shared graph from the KIMONO_WATCH watcher', async () => {
    vi.stubEnv('KIMONO_WATCH', 'true');
    const advance = vi.spyOn(GraphTools.prototype, 'advance');
    const local = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'rag' }));
    await local.initialize();
    const tools = graphToolsFor(local);
    // Constructing the graph manager never watches: the server lifecycle starts the watcher.
    expect(tools.watching).toBe(false);
    expect(tools.startWatch()).toBe(true);
    try {
      await new Promise(resolve => setTimeout(resolve, 100));
      await write('src/f.ts', "import { helper } from './b'\n");
      await vi.waitFor(async () => {
        await tools.flushWatch();
        expect(advance.mock.calls.flat(2)).toContain('src/f.ts');
      }, { timeout: 5000, interval: 100 });
    } finally { tools.close(); }
    expect(tools.watching).toBe(false);
    vi.stubEnv('KIMONO_WATCH', 'false');
    const idle = new GraphTools(local);
    expect(idle.startWatch()).toBe(false);
    expect(idle.watching).toBe(false);
  });

  it('starts the watcher with the HTTP server and closes it at shutdown', async () => {
    vi.stubEnv('KIMONO_WATCH', 'true');
    const local = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'rag' }));
    const instance = await startHttpServer(local, { host: '127.0.0.1', port: 0, authToken: 'watch-secret' });
    const tools = graphToolsFor(local);
    const advance = vi.spyOn(tools, 'advance');
    try {
      expect(tools.watching).toBe(true);
    } finally { await instance.close(); }
    expect(tools.watching).toBe(false);
    // Closed: a change after shutdown advances nothing.
    await write('src/after-stop.ts', 'export const late = 1;\n');
    await new Promise(resolve => setTimeout(resolve, 600));
    await tools.flushWatch();
    expect(advance).not.toHaveBeenCalled();
  }, 60_000);

  it('never watches without KIMONO_WATCH, even through the server', async () => {
    vi.stubEnv('KIMONO_WATCH', 'false');
    const local = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'rag' }));
    const instance = await startHttpServer(local, { host: '127.0.0.1', port: 0, authToken: 'watch-secret' });
    try { expect(graphToolsFor(local).watching).toBe(false); } finally { await instance.close(); }
  }, 60_000);
});
