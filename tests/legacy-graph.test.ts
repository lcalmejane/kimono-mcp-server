// The graph of mainframe and 4GL projects through the MCP tool, read by the native analyser.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { corpusConfig } from '../src/corpus-config.js';
import { graphToolsFor } from '../src/graph-tools.js';
import { AikidoKnowledgeBase } from '../src/knowledge.js';
import { runtimeFor } from '../src/runtime-tools.js';
import { watchable } from '../src/watch.js';
import { nativeAnalyzer } from './native-env.js';

describe.skipIf(!nativeAnalyzer)('graph of a mainframe project', () => {
  let parent: string;
  let knowledge: AikidoKnowledgeBase;

  const program = (name: string, ...body: string[]) => ['       IDENTIFICATION DIVISION.', `       PROGRAM-ID. ${name}.`,
    '       PROCEDURE DIVISION.', '       MAIN-PARA.', ...body.map(line => `           ${line}`), '           GOBACK.', ''].join('\n');
  const write = async (file: string, content: string) => {
    await mkdir(path.dirname(path.join(parent, 'project', file)), { recursive: true });
    await writeFile(path.join(parent, 'project', file), content);
  };
  const call = async (name: string, input: Record<string, unknown>) => JSON.parse(await runtimeFor(knowledge).call(name, input));
  const graph = (input: Record<string, unknown>) => call('aikido_graph', input);
  const open = async (files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files)) await write(file, content);
    knowledge = new AikidoKnowledgeBase(path.join(parent, 'project'), false, corpusConfig({ mode: 'rag' }));
    await knowledge.initialize();
  };
  const ids = (result: { nodes: Array<{ id: string }> }) => result.nodes.map(node => node.id).sort();
  const node = (result: { nodes: Array<{ path: string }> }, file: string) => result.nodes.find(item => item.path === file);

  beforeEach(async () => {
    parent = await mkdtemp(path.join(process.cwd(), '.local-legacy-graph-'));
    vi.stubEnv('KIMONO_CACHE_DIR', path.join(parent, 'cache'));
    vi.stubEnv('KIMONO_SNAPSHOT_SCOPE', 'call');
    vi.stubEnv('KIMONO_SEMANTIC_BIN', nativeAnalyzer!);
    vi.stubEnv('KIMONO_SEMANTIC_PERSISTENT_WORKER', 'false');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    graphToolsFor(knowledge).close();
    await rm(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('leaves out alone a file whose name holds a #', async () => {
    await open({ 'c/MAIN.cbl': program('MAIN', "CALL 'SUB'.", "CALL 'PAY#1'."), 'c/SUB.cbl': program('SUB'),
      'c/PAY#1.cbl': program('PAY#1', "CALL 'SUB'."), 'c/PAY.cbl': program('PAY'), 'w/#vars.txt': 'a\n' });
    const tree = await graph({ operation: 'tree' });
    expect(tree.nodes.map((item: { path: string }) => item.path)).toEqual(['c/MAIN.cbl', 'c/PAY.cbl', 'c/SUB.cbl']);
    expect(ids(await graph({ operation: 'impact', path: 'c/SUB.cbl' }))).toEqual(['c/MAIN.cbl#MAIN.MAIN-PARA']);
    expect(ids(await graph({ operation: 'impact', path: 'c/PAY.cbl' }))).toEqual([]);
    expect(tree.leftOut).toEqual(['c/PAY#1.cbl', 'w/#vars.txt']);
    expect((await graph({ operation: 'tree', path: 'c' })).leftOut).toEqual(['c/PAY#1.cbl']);
    for (const operation of ['impact', 'links', 'focus']) {
      await expect(graph({ operation, path: 'c/PAY#1.cbl' })).rejects.toThrow('its name holds the # of symbol ids');
      if (operation !== 'focus') await expect(graph({ operation, path: 'c/PAY#2.cbl' })).rejects.toThrow('Not in the snapshot graph');
    }
    expect((await call('aikido_search', { query: 'SUB', pack: true })).items.length).toBeGreaterThan(0);
    await write('c/PAY#1.cbl', program('PAY#1'));
    await write('c/NEXT.cbl', program('NEXT', "CALL 'SUB'."));
    await call('aikido_index', { operation: 'update', mode: 'literal' });
    expect(ids(await graph({ operation: 'impact', path: 'c/SUB.cbl' }))).toEqual(['c/MAIN.cbl#MAIN.MAIN-PARA', 'c/NEXT.cbl#NEXT.MAIN-PARA']);
  });

  it('keeps the symbols of the files of a type', async () => {
    await open({ 'c/SUB.cbl': program('SUB'), 'c/MAIN.cbl': program('MAIN', "CALL 'SUB'."), 'j/RUN.jcl': '//RUN     JOB\n//S1      EXEC PGM=SUB\n' });
    const impact = (type: string) => graph({ operation: 'impact', path: 'c/SUB.cbl', depth: 1, type });
    expect(ids(await impact('code'))).toEqual(['c/MAIN.cbl#MAIN.MAIN-PARA', 'j/RUN.jcl#RUN.S1']);
    expect(ids(await impact('jcl'))).toEqual(['j/RUN.jcl#RUN.S1']);
    expect(ids(await impact('cobol'))).toEqual(['c/MAIN.cbl#MAIN.MAIN-PARA']);
    expect(await impact('documents')).toMatchObject({ nodes: [], sure: 0 });
    expect((await graph({ operation: 'backlinks', path: 'c/SUB.cbl', type: 'cobol', edge: ['calls'] })).edges)
      .toEqual([expect.objectContaining({ from: 'c/MAIN.cbl#MAIN.MAIN-PARA' })]);
  });

  it('marks the uncertain links of tree and focus', async () => {
    await open({ 'a/SUB.cbl': program('SUB'), 'b/SUB.cbl': program('SUB'), 'c/ONLY.cbl': program('ONLY'),
      'a/REC.cpy': '       01  REC PIC X.\n', 'b/REC.cpy': '       01  REC PIC X.\n',
      'm/MAIN.cbl': program('MAIN', "CALL 'SUB'.", "CALL 'ONLY'.", 'COPY REC.') });
    const calls = await graph({ operation: 'tree', edge: ['calls'] });
    expect(node(calls, 'm/MAIN.cbl')).toMatchObject({ links: ['a/SUB.cbl', 'b/SUB.cbl', 'c/ONLY.cbl'], weakLinks: ['a/SUB.cbl', 'b/SUB.cbl'] });
    expect(node(calls, 'a/SUB.cbl')).toMatchObject({ backlinks: ['m/MAIN.cbl'], weakBacklinks: ['m/MAIN.cbl'] });
    expect(node(calls, 'c/ONLY.cbl')).toMatchObject({ backlinks: ['m/MAIN.cbl'] });
    expect(node(calls, 'c/ONLY.cbl')).not.toHaveProperty('weakBacklinks');
    const focus = await graph({ operation: 'focus', path: 'm/MAIN.cbl' });
    expect(node(focus, 'm/MAIN.cbl')).toMatchObject({ links: ['a/REC.cpy', 'b/REC.cpy', 'c/ONLY.cbl'], weakLinks: ['a/REC.cpy', 'b/REC.cpy'] });
    expect(node(focus, 'b/REC.cpy')).toMatchObject({ backlinks: ['m/MAIN.cbl'], weakBacklinks: ['m/MAIN.cbl'] });
  });
});

it('keeps watching a file whose name holds a #', () => {
  expect(watchable('c/PAY#1.cbl')).toBe(true);
  expect(watchable('.git/x#1')).toBe(false);
});
