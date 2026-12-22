// K4 (plan-kimono-code-graph §4.5): aikido_graph, code outline, snap=symbol, expand=graph, capabilities.
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { corpusConfig } from '../src/corpus-config.js';
import { AikidoKnowledgeBase } from '../src/knowledge.js';
import { runtimeFor } from '../src/runtime-tools.js';
import { backlinkLookup } from '../src/scoring.js';
import { snapshotsFor } from '../src/snapshots.js';
import { FAKE_ANALYZE, FILES } from './helpers/graph-fixture.js';

const codeGraph = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '../schemas/code-graph-1.schema.json'), 'utf8'));
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, allowUnionTypes: true });
ajv.addSchema(codeGraph);
const valid = (definition: string, value: unknown) => {
  const validate = ajv.getSchema(`${codeGraph.$id}#/$defs/${definition}`)!;
  return validate(value) ? '' : ajv.errorsText(validate.errors);
};

const scratch: string[] = [];
let root: string;
let knowledge: AikidoKnowledgeBase;

beforeEach(async () => {
  const parent = await mkdtemp(path.join(process.cwd(), '.local-graph-tools-'));
  scratch.push(parent);
  root = path.join(parent, 'project');
  vi.stubEnv('KIMONO_CACHE_DIR', path.join(parent, 'cache'));
  vi.stubEnv('KIMONO_SNAPSHOT_SCOPE', 'call');
  const binary = path.join(parent, 'fake-analyze.cjs');
  await writeFile(binary, FAKE_ANALYZE);
  await chmod(binary, 0o700);
  vi.stubEnv('KIMONO_SEMANTIC_BIN', binary);
  vi.stubEnv('KIMONO_SEMANTIC_PERSISTENT_WORKER', 'false');
  for (const [file, content] of Object.entries(FILES)) await write(file, content);
  knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'rag' }));
  await knowledge.initialize();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(scratch.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function write(file: string, content: string) {
  await mkdir(path.dirname(path.join(root, file)), { recursive: true });
  await writeFile(path.join(root, file), content);
}

const call = async (name: string, input: Record<string, unknown>) => JSON.parse(await runtimeFor(knowledge).call(name, input));
const graph = (input: Record<string, unknown>) => call('aikido_graph', input);
const withoutId = ({ snapshotId: _id, ...rest }: Record<string, unknown>) => rest;
/** Every typed edge of a response: none with the `name` confidence is presented as sure (K8 criterion). */
const edgesOf = (value: unknown): Array<Record<string, unknown>> => JSON.stringify(value).includes('"confidence"')
  ? (value as { edges: Array<Record<string, unknown>> }).edges : [];

describe('aikido_graph', () => {
  it('returns the exact tatami-views forms for tree, focus and find, with the snapshotId used', async () => {
    const tree = await graph({ operation: 'tree' });
    expect(tree.snapshotId).toEqual(expect.any(String));
    expect(valid('graphResult', withoutId(tree))).toBe('');
    expect(tree.limits).toEqual({ depth: 2, maxFiles: 100 });
    expect(tree.nodes.map((node: { path: string }) => node.path).sort())
      .toEqual(['docs/glossary.md', 'docs/index.md', 'src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts']);
    expect(tree.nodes.find((node: { path: string }) => node.path === 'src/b.ts'))
      .toEqual({ path: 'src/b.ts', links: [], backlinks: ['docs/index.md', 'src/a.ts'], broken: [] });

    const focus = await graph({ operation: 'focus', path: 'src/a.ts', depth: 5, maxFiles: 500 });
    expect(valid('focusResult', withoutId(focus))).toBe('');
    expect(focus.limits).toEqual({ depth: 2, maxFiles: 50 });
    expect(focus.nodes.map((node: { path: string; rank: number }) => [node.path, node.rank]))
      .toEqual(expect.arrayContaining([['src/a.ts', 0], ['src/b.ts', 1], ['src/c.ts', -1]]));

    // find: the bare searchResult array (K10 sends `limit`, alias of maxFiles for find).
    const found = await graph({ operation: 'find', query: 'b.ts', limit: 500 });
    expect(valid('searchResult', found)).toBe('');
    expect(found).toEqual([{ path: 'src/b.ts', name: 'b.ts' }]);
    await expect(graph({ operation: 'tree', limit: 3 })).rejects.toThrow('limit is for find');
  });

  it('focus on a file outside the corpus says so with close names; a folder centres on its home page', async () => {
    const missing = await graph({ operation: 'focus', path: 'index.html' });
    expect(valid('focusResult', withoutId(missing))).toBe('');
    expect(missing).toMatchObject({ focus: 'index.html', nodes: [], missing: true });
    expect(missing.suggestions.map((entry: { path: string }) => entry.path)).toContain('docs/index.md');
    const folder = await graph({ operation: 'focus', path: 'docs/' });
    expect(folder.focus).toBe('docs/index.md');
    expect(folder.missing).toBeUndefined();
    expect(folder.nodes.length).toBeGreaterThan(0);
  });

  it('keeps the explicit snapshotId and serves the graph of that snapshot', async () => {
    const begun = await call('aikido_snapshot', { operation: 'begin' });
    await write('src/e.ts', "import { helper } from './b'\n");
    await call('aikido_index', { operation: 'update', mode: 'literal' });
    const pinned = await graph({ operation: 'backlinks', path: 'src/b.ts', snapshotId: begun.snapshotId });
    expect(pinned.snapshotId).toBe(begun.snapshotId);
    expect(pinned.edges.map((edge: { from: string }) => edge.from)).not.toContain('src/e.ts');
    const live = await graph({ operation: 'backlinks', path: 'src/b.ts' });
    expect(live.snapshotId).not.toBe(begun.snapshotId);
    expect(live.edges.map((edge: { from: string }) => edge.from)).toContain('src/e.ts');
    await call('aikido_snapshot', { operation: 'end', snapshotId: begun.snapshotId });
  });

  it('types edges, and never presents a name-only edge as sure', async () => {
    const links = await graph({ operation: 'links', path: 'src/a.ts' });
    expect(links.edges).toEqual(expect.arrayContaining([
      { from: 'src/a.ts', to: 'src/b.ts', type: 'imports', confidence: 'explicit', line: 1 },
      { from: 'src/a.ts', to: 'src/a.ts#run', type: 'defines' },
      { from: 'src/a.ts#run', to: 'src/b.ts#helper', type: 'calls', confidence: 'import', line: 3 },
      { from: 'src/a.ts#run', to: 'src/a.ts#local', type: 'calls', weak: true, confidence: 'name', line: 4 },
    ]));
    const symbol = await graph({ operation: 'links', path: 'src/a.ts#run', edge: ['calls'] });
    expect(symbol.edges.map((edge: { to: string }) => edge.to)).toEqual(['src/b.ts#helper', 'src/a.ts#local']);
    const backlinks = await graph({ operation: 'backlinks', path: 'src/b.ts' });
    expect(backlinks.edges).toEqual(expect.arrayContaining([
      { from: 'docs/index.md', to: 'src/b.ts', type: 'links_to', confidence: 'explicit', line: 3 },
      { from: 'src/d.ts#loose', to: 'src/b.ts#helper', type: 'calls', weak: true, confidence: 'name', line: 2 },
    ]));
    const responses = [links, symbol, backlinks, await graph({ operation: 'backlinks', path: 'src/a.ts#local' })];
    const name = responses.flatMap(edgesOf).filter(edge => edge.confidence === 'name');
    expect(name.length).toBeGreaterThan(0);
    expect(name.every(edge => edge.weak === true)).toBe(true);
    const dir = await graph({ operation: 'links', path: 'src/' });
    expect(dir.edges.map((edge: { to: string; type: string }) => `${edge.type}:${edge.to}`))
      .toEqual(['contains:src/a.ts', 'contains:src/b.ts', 'contains:src/c.ts', 'contains:src/d.ts']);
  });

  it('computes a bounded reverse closure for impact, name-only paths flagged weak', async () => {
    const impact = await graph({ operation: 'impact', path: 'src/b.ts' });
    const byId = Object.fromEntries(impact.nodes.map((node: { id: string }) => [node.id, node]));
    expect(byId['src/a.ts']).toEqual({ id: 'src/a.ts', depth: 1, edge: 'imports' });
    expect(byId['src/a.ts#run']).toEqual({ id: 'src/a.ts#run', depth: 1, edge: 'calls' });
    expect(byId['src/d.ts#loose']).toEqual({ id: 'src/d.ts#loose', depth: 1, edge: 'calls', weak: true });
    expect(byId['src/c.ts']).toMatchObject({ depth: 2, edge: 'imports' });
    expect(byId['src/c.ts#main']).toMatchObject({ depth: 2, edge: 'calls' });
    expect(impact.sure).toBe(impact.nodes.filter((node: { weak?: true }) => !node.weak).length);
    expect(impact.limits).toEqual({ depth: 2, maxFiles: 100 });
    const shallow = await graph({ operation: 'impact', path: 'src/b.ts#helper', depth: 1, maxFiles: 1 });
    expect(shallow.nodes).toHaveLength(1);
    expect(shallow.truncated).toBe(true);
    await expect(graph({ operation: 'impact', path: 'src/none.ts' })).rejects.toThrow('Not in the snapshot graph');
  });

  it('filters nodes by ontology type (subtypes included) and lists broken references', async () => {
    const code = await graph({ operation: 'tree', type: 'code' });
    expect(code.nodes.map((node: { path: string }) => node.path)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts']);
    expect(code.nodes.find((node: { path: string }) => node.path === 'src/b.ts').backlinks).toEqual(['src/a.ts']);
    const documents = await graph({ operation: 'find', query: 'index', type: 'documents' });
    expect(documents).toEqual([{ path: 'docs/index.md', name: 'index.md' }]);
    const functions = await graph({ operation: 'links', path: 'src/a.ts', type: 'function' });
    expect(functions.edges.every((edge: { to: string }) => edge.to.includes('#'))).toBe(true);
    const calls = await graph({ operation: 'tree', edge: ['calls'] });
    expect(calls.nodes.find((node: { path: string }) => node.path === 'src/b.ts').backlinks).toEqual(['src/a.ts', 'src/d.ts']);
    await expect(graph({ operation: 'tree', type: 'nope' })).rejects.toThrow('Unknown node type');
    await expect(graph({ operation: 'tree', edge: ['nope'] })).rejects.toThrow('edge must list');
    await expect(graph({ operation: 'tree', other: 1 })).rejects.toThrow('Unknown aikido_graph parameter');
    await write('docs/index.md', '# Docs\n[gone](missing.md)\n');
    await call('aikido_index', { operation: 'update', mode: 'literal' });
    const broken = await graph({ operation: 'broken' });
    expect(broken).toMatchObject({ root: '', nodes: [{ path: 'docs/index.md', broken: ['docs/missing.md'] }], truncated: false });
  });

  it('reports existing but excluded link targets apart from broken ones', async () => {
    knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'rag', exclude: ['drafts/**'] }));
    await knowledge.initialize();
    await write('drafts/plan.md', '# Plan\n');
    await write('ignored/notes.md', '# Notes\n');
    const outside = path.join(path.dirname(root), 'outside.md');
    await writeFile(outside, '# Outside\n');
    await symlink(outside, path.join(root, 'docs/escape.md'));
    await write('docs/index.md', ['# Docs', '[b](../src/b.ts)', '[ignored](../ignored/notes.md)', '[ignored dir](../ignored)',
      '[policy](../drafts/plan.md)', '[hidden](../.github/ci.yml)', '[gone](missing.md)', '[escape](../../outside.md)',
      '[symlink](escape.md)', ''].join('\n'));
    await write('docs/only.md', '# Only\n[ignored](../ignored/out.ts)\n');
    await knowledge.refresh();
    const broken = await graph({ operation: 'broken' });
    expect(valid('excludedTarget', broken.nodes[0].excluded[0])).toBe('');
    expect(broken.nodes).toEqual([{ path: 'docs/index.md', links: ['src/b.ts'], backlinks: [],
      // `../../outside.md` leaves ROOT: in neither list; the symlink escaping ROOT is broken, never said to exist.
      broken: ['docs/escape.md', 'docs/missing.md'],
      excluded: [
        { path: '.github/ci.yml', reason: 'hidden' },
        { path: 'drafts/plan.md', reason: 'policy' },
        { path: 'ignored', reason: 'ignored' },
        { path: 'ignored/notes.md', reason: 'ignored' },
      ] }]);
    expect(broken.excluded).toEqual([{ path: 'docs/only.md', excluded: [{ path: 'ignored/out.ts', reason: 'ignored' }] }]);
    expect(broken.truncated).toBe(false);
    // tree and focus carry the same split; a node without excluded target keeps the exact tatami-views form.
    const tree = await graph({ operation: 'tree', path: 'docs' });
    const index = tree.nodes.find((node: { path: string }) => node.path === 'docs/index.md');
    expect(index.broken).toEqual(['docs/escape.md', 'docs/missing.md']);
    expect(index.excluded).toHaveLength(4);
    for (const node of tree.nodes) expect(valid('graphNode', node)).toBe('');
    const focus = await graph({ operation: 'focus', path: 'docs/only.md' });
    expect(focus.nodes[0]).toMatchObject({ path: 'docs/only.md', broken: [], excluded: [{ path: 'ignored/out.ts', reason: 'ignored' }] });
    expect(valid('focusNode', focus.nodes[0])).toBe('');
    expect('excluded' in (await graph({ operation: 'tree', path: 'src' })).nodes[0]).toBe(false);
  });

  it('probes link targets safely: no path outside ROOT is ever said to exist', async () => {
    const outside = path.join(path.dirname(root), 'secret.md');
    await writeFile(outside, '# Secret\n');
    await symlink(outside, path.join(root, 'docs/out.md'));
    await symlink(path.dirname(root), path.join(root, 'up'));
    const probe = knowledge.exclusionProbe();
    for (const target of ['../secret.md', 'docs/../../secret.md', outside, 'docs/out.md', 'up/secret.md', '', 'docs//index.md', 'docs\\index.md'])
      expect(await probe(target), target).toEqual({ exists: false });
    expect(await probe('ignored/out.ts')).toEqual({ exists: true, reason: 'ignored' });
    expect(await probe('src/b.ts')).toEqual({ exists: true });
    expect(await probe('src/none.ts')).toEqual({ exists: false });
  });

  it('respects Kimono exclusions: hidden, secret and ignored files never appear', async () => {
    const outputs = JSON.stringify([
      await graph({ operation: 'tree' }), await graph({ operation: 'backlinks', path: 'src/b.ts' }),
      await graph({ operation: 'impact', path: 'src/b.ts' }), await graph({ operation: 'find', query: 'key' }),
      await graph({ operation: 'find', query: 'out' }), await graph({ operation: 'find', query: 'env' }),
    ]);
    for (const hidden of ['.env', 'secrets/', 'ignored/']) expect(outputs).not.toContain(hidden);
    await expect(graph({ operation: 'links', path: 'secrets/key.ts' })).rejects.toThrow('Not in the snapshot graph');
  });

  it('answers « où est implémenté X » from the glossary concepts', async () => {
    const found = await graph({ operation: 'concept', query: 'helper' });
    expect(found.concepts[0]).toMatchObject({ id: 'term:helper', term: 'Helper', hops: 0 });
    expect(found.symbols[0]).toMatchObject({ id: 'src/b.ts#helper', path: 'src/b.ts', kind: 'function', match: 'exact' });
    expect(found.files[0].path).toBe('src/b.ts');
    expect(found.policy).toContain('not proof');
  });

  it('lists the project vocabulary page by page, without building the code graph', async () => {
    const all = await graph({ operation: 'vocabulary' });
    expect(all.concepts.find((concept: { id: string }) => concept.id === 'term:helper')).toMatchObject({ term: 'Helper' });
    expect(all.total).toBe(all.concepts.length);
    expect(all.next).toBeUndefined();
    const page = await graph({ operation: 'vocabulary', maxFiles: 1, offset: 0 });
    expect(page.concepts).toHaveLength(1);
    if (all.total > 1) expect(page.next).toBe(1);
    expect((await graph({ operation: 'vocabulary', query: 'helper' })).concepts.map((c: { id: string }) => c.id)).toContain('term:helper');
    await expect(graph({ operation: 'tree', offset: 1 })).rejects.toThrow('offset is for vocabulary');
  });

  it('follows aikido_index update: deleted files leave the next snapshot graph', async () => {
    expect((await graph({ operation: 'backlinks', path: 'src/b.ts' })).edges.map((edge: { from: string }) => edge.from)).toContain('src/d.ts#loose');
    await unlink(path.join(root, 'src/d.ts'));
    await call('aikido_index', { operation: 'update', mode: 'literal', paths: ['src/d.ts'] });
    const after = await graph({ operation: 'backlinks', path: 'src/b.ts' });
    expect(after.edges.map((edge: { from: string }) => edge.from)).not.toContain('src/d.ts#loose');
    await expect(graph({ operation: 'links', path: 'src/d.ts' })).rejects.toThrow('Not in the snapshot graph');
  });
});

describe('code outline, signatures, snap and expand', () => {
  it('outlines code symbols, with signatures on request; Markdown keeps its headings', async () => {
    const outline = await call('aikido_file', { operation: 'outline', path: 'src/a.ts' });
    expect(outline).toMatchObject({ count: 2, total: 2, nextOffset: null, headings: [],
      symbols: [{ name: 'run', kind: 'function', startLine: 2, endLine: 5 }, { name: 'local', kind: 'function', startLine: 6, endLine: 8 }] });
    expect(JSON.stringify(outline.symbols)).not.toContain('signature');
    const signatures = await call('aikido_file', { operation: 'outline', path: 'src/b.ts', detail: 'signatures' });
    expect(signatures.symbols).toEqual([{ name: 'helper', kind: 'function', startLine: 1, endLine: 3, signature: 'function helper(x: number)' }]);
    const paged = await call('aikido_file', { operation: 'outline', path: 'src/a.ts', limit: 1 });
    expect(paged).toMatchObject({ count: 1, total: 2, nextOffset: 1 });
    const markdown = await call('aikido_file', { operation: 'outline', path: 'docs/index.md' });
    expect(markdown.headings.map((heading: { title: string }) => heading.title)).toEqual(['Docs', 'Usage']);
    await expect(call('aikido_file', { operation: 'read', path: 'src/a.ts', detail: 'signatures' })).rejects.toThrow('requires operation=outline');
  });

  it('snaps hits to their enclosing symbol and expands results with graph neighbours', async () => {
    const plain = await call('aikido_search', { query: 'local();', mode: 'literal' });
    expect(plain.results).toEqual([{ path: 'src/a.ts', ranges: [[4, 4]] }]);
    const snapped = await call('aikido_search', { query: 'local();', mode: 'literal', snap: 'symbol' });
    expect(snapped.results).toEqual([{ path: 'src/a.ts', ranges: [[2, 5]], symbols: ['run'] }]);
    const expanded = await call('aikido_search', { query: 'local();', mode: 'literal', expand: 'graph' });
    expect(expanded.results[0].neighbors).toEqual(['src/b.ts', 'src/c.ts']);
    const excerpts = await call('aikido_search', { query: 'local();', mode: 'literal', snap: 'symbol', expand: 'graph', detail: 'excerpts' });
    expect(excerpts.results[0]).toMatchObject({ line: 2, symbol: 'run' });
    expect(Object.values(excerpts.documents)[0]).toMatchObject({ path: 'src/a.ts', neighbors: ['src/b.ts', 'src/c.ts'] });
    const batch = await call('aikido_search', { queries: ['local();', 'return x'], mode: 'literal', snap: 'symbol' });
    expect(batch.searches.map((search: { results: unknown[] }) => search.results)).toEqual([
      [{ path: 'src/a.ts', ranges: [[2, 5]], symbols: ['run'] }], [{ path: 'src/b.ts', ranges: [[1, 3]], symbols: ['helper'] }]]);
    await expect(call('aikido_search', { query: 'x', snap: 'line' })).rejects.toThrow('snap must be symbol');
  });

  it('announces the code-graph capability', async () => {
    expect((await call('aikido_root', { operation: 'status' })).capabilities).toContain('code-graph');
  });
});

// Real native analyze (KIMONO_SEMANTIC_BIN_REAL, e.g. semantic/target/release/kimono-semantic): end-to-end check.
const realBinary = process.env.KIMONO_SEMANTIC_BIN_REAL;
describe.skipIf(!realBinary || !existsSync(realBinary))('aikido_graph with the native analyze', () => {
  it('builds imports, calls with confidence and code outlines from real tree-sitter analyses', async () => {
    vi.stubEnv('KIMONO_SEMANTIC_BIN', realBinary!);
    await write('src/a.ts', "import { helper } from './b';\nexport function run() {\n  return helper(1) + local();\n}\nfunction local() {\n  return 2;\n}\n");
    await write('src/b.ts', 'export function helper(x: number): number {\n  return x;\n}\n');
    await knowledge.refresh();
    const links = await graph({ operation: 'links', path: 'src/a.ts' });
    expect(links.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ from: 'src/a.ts', to: 'src/b.ts', type: 'imports' }),
      expect.objectContaining({ from: 'src/a.ts#run', to: 'src/b.ts#helper', type: 'calls' }),
      expect.objectContaining({ from: 'src/a.ts#run', to: 'src/a.ts#local', type: 'calls', confidence: 'local' }),
    ]));
    expect(links.edges.filter((edge: { confidence?: string; weak?: true }) => edge.confidence === 'name' && !edge.weak)).toEqual([]);
    const outline = await call('aikido_file', { operation: 'outline', path: 'src/b.ts', detail: 'signatures' });
    expect(outline.symbols[0]).toMatchObject({ name: 'helper', kind: 'function', startLine: 1, endLine: 3 });
    expect(outline.symbols[0].signature).toContain('helper(x: number)');
  });
});

describe('ranking centrality and score decomposition (K5b)', () => {
  it('lends backlink counts to ranking once a snapshot graph is built, and shows the decomposition with detail=locations', async () => {
    const { snapshotId } = await call('aikido_snapshot', { operation: 'begin' });
    const corpus = await snapshotsFor(knowledge).withSnapshot(snapshotId, async snapshot => snapshot.knowledge);
    const located = async (query: string) => (await call('aikido_search', { snapshotId, query, mode: 'text', detail: 'locations' }))
      .results.find((item: { path: string }) => item.path === 'src/b.ts');
    // No graph yet: a search never builds one, so no centrality.
    const before = await located('helper');
    expect(backlinkLookup(corpus)).toBeUndefined();
    expect(before.scoreDetails).toMatchObject({ role: 'source' });
    expect(before.scoreDetails.centrality).toBeUndefined();
    expect(Object.values(before.scoreDetails).every(value => value !== 0 && value !== null)).toBe(true);

    await graph({ operation: 'tree', snapshotId });
    expect(backlinkLookup(corpus)?.('src/b.ts')).toBeGreaterThan(0);
    const after = await located('helper function');
    expect(after.scoreDetails.centrality).toBeGreaterThan(0);

    // compact keeps its exact form; excerpts carry the same rounded, non-null decomposition per passage.
    const compact = await runtimeFor(knowledge).call('aikido_search', { snapshotId, query: 'helper', mode: 'text' });
    expect(compact).not.toContain('scoreDetails');
    const excerpts = await call('aikido_search', { snapshotId, query: 'helper', mode: 'text', detail: 'excerpts' });
    const details = excerpts.results[0].scoreDetails as Record<string, unknown>;
    expect(Object.values(details).every(value => value !== 0)).toBe(true);
    expect(Object.values(details).filter(value => typeof value === 'number')
      .every(value => Number((value as number).toFixed(3)) === value)).toBe(true);

    await call('aikido_snapshot', { operation: 'end', snapshotId });
    expect(backlinkLookup(corpus)).toBeUndefined();
  });

  it('keeps locations within maxBytes with the decomposition', async () => {
    const raw = await runtimeFor(knowledge).call('aikido_search', { query: 'helper', mode: 'text', detail: 'locations', maxBytes: 2048, limit: 100 });
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(2048);
    expect(JSON.parse(raw).results[0].scoreDetails).toEqual(expect.any(Object));
  });
});
