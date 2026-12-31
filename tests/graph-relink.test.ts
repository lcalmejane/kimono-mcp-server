// Calls between files stay right when only some files are read again: each change is compared with a whole build.
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { corpusConfig } from '../src/corpus-config.js';
import { graphToolsFor } from '../src/graph-tools.js';
import { CodeGraph } from '../src/graph/code-graph.js';
import type { FileAnalysis } from '../src/graph/types.js';
import { AikidoKnowledgeBase } from '../src/knowledge.js';
import { runtimeFor } from '../src/runtime-tools.js';
import { analyzeFiles } from '../src/semantic.js';
import { nativeAnalyzer } from './native-env.js';

const run = promisify(execFile);

describe.skipIf(!nativeAnalyzer)('files read again after a change', () => {
  const scratch: string[] = [];
  let root: string;
  let knowledge: AikidoKnowledgeBase;

  const program = (name: string, ...body: string[]) => ['       IDENTIFICATION DIVISION.', `       PROGRAM-ID. ${name}.`,
    '       PROCEDURE DIVISION.', '       MAIN-PARA.', ...body.map(line => `           ${line}`), '           GOBACK.', ''].join('\n');
  const write = async (file: string, content: string) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  };
  const call = async (name: string, input: Record<string, unknown>) => JSON.parse(await runtimeFor(knowledge).call(name, input));
  const graph = (input: Record<string, unknown>) => call('aikido_graph', input);
  const update = () => call('aikido_index', { operation: 'update', mode: 'literal' });
  const open = async (files: Record<string, string>, name = 'project') => {
    const parent = await mkdtemp(path.join(process.cwd(), '.local-graph-relink-'));
    scratch.push(parent);
    root = path.join(parent, name);
    vi.stubEnv('KIMONO_CACHE_DIR', path.join(parent, 'cache'));
    for (const [file, content] of Object.entries(files)) await write(file, content);
    knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'rag' }));
    await knowledge.initialize();
  };
  const callers = async (id: string) => (await graph({ operation: 'backlinks', path: id, edge: ['calls'] }))
    .edges.map((edge: { from: string }) => edge.from).sort();

  beforeEach(() => {
    vi.stubEnv('KIMONO_SNAPSHOT_SCOPE', 'call');
    vi.stubEnv('KIMONO_SEMANTIC_BIN', nativeAnalyzer!);
    vi.stubEnv('KIMONO_SEMANTIC_PERSISTENT_WORKER', 'false');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    graphToolsFor(knowledge).close();
    await Promise.all(scratch.splice(0).map(directory => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));
  });

  it('keeps the calls of a file whose body changes', async () => {
    await open({ 'src/a.ts': "import { helper } from './b.js';\nexport function run() {\n  return helper();\n}\n",
      'src/b.ts': 'export function helper() {\n  return 1;\n}\n',
      'cobol/MAIN.cbl': program('MAIN', "CALL 'SUB'."), 'cobol/SUB.cbl': program('SUB') });
    expect(await callers('src/b.ts#helper')).toEqual(['src/a.ts#run']);
    expect(await callers('cobol/SUB.cbl#SUB')).toEqual(['cobol/MAIN.cbl#MAIN.MAIN-PARA']);
    await write('src/a.ts', "import { helper } from './b.js';\nexport function run() {\n  return helper() + 1;\n}\n");
    await write('cobol/MAIN.cbl', program('MAIN', 'DISPLAY 1.', "CALL 'SUB'."));
    await update();
    expect(await callers('src/b.ts#helper')).toEqual(['src/a.ts#run']);
    expect(await callers('cobol/SUB.cbl#SUB')).toEqual(['cobol/MAIN.cbl#MAIN.MAIN-PARA']);
  });

  it('finds the callers of a program added, moved and removed after them', async () => {
    await open({ 'cobol/MAIN.cbl': program('MAIN', "CALL 'SUB'."), 'jcl/RUN.jcl': '//RUN     JOB\n//STEP1   EXEC PGM=MAIN\n' });
    await graph({ operation: 'tree' });
    await write('cobol/SUB.cbl', program('SUB'));
    await update();
    expect(await callers('cobol/SUB.cbl#SUB')).toEqual(['cobol/MAIN.cbl#MAIN.MAIN-PARA']);
    await rm(path.join(root, 'cobol/SUB.cbl'));
    await write('shared/SUB.cbl', program('SUB'));
    await update();
    expect(await callers('shared/SUB.cbl#SUB')).toEqual(['cobol/MAIN.cbl#MAIN.MAIN-PARA']);
    const { snapshotId } = await call('aikido_snapshot', { operation: 'begin' });
    await graph({ operation: 'tree', snapshotId });
    await rm(path.join(root, 'shared/SUB.cbl'));
    await update();
    const impact = await graph({ operation: 'impact', since: snapshotId });
    expect(impact.changes.files.removed).toEqual(['shared/SUB.cbl']);
    expect(impact.nodes.map((node: { id: string }) => node.id)).toContain('cobol/MAIN.cbl#MAIN.MAIN-PARA');
  });

  it('drops the copy of a member that becomes a program, and finds it again', async () => {
    const copies = async () => (await graph({ operation: 'links', path: 'cobol/MAIN.cbl', edge: ['includes'] })).edges.map((edge: { to: string }) => edge.to);
    const data = '       01 CUSTREC.\n          05 CUST-ID PIC 9(9).\n';
    await open({ 'cobol/MAIN.cbl': program('MAIN', 'COPY REC.'), 'cobol/REC.cbl': data });
    expect(await copies()).toEqual(['cobol/REC.cbl']);
    await write('cobol/REC.cbl', program('OTHER'));
    await update();
    expect(await copies()).toEqual([]);
    await write('cobol/REC.cbl', data);
    await update();
    expect(await copies()).toEqual(['cobol/REC.cbl']);
  });

  it('follows a member that turns from a procedure into a job, and one that appears under the name of its caller', async () => {
    const called = async (file: string) => (await graph({ operation: 'links', path: file, edge: ['calls'] })).edges.map((edge: { to: string }) => edge.to);
    const run = '//RUN     JOB\n//S1      EXEC NIGHT\n', night = '//NIGHT   PROC\n//S1      EXEC PGM=SORT\n';
    await open({ 'jcl/RUN.jcl': run, 'proc/NIGHT.jcl': night, 'proc/DAY.prc': '//REPROC  PROC\n//S1      EXEC REPROC\n' });
    expect(await called('jcl/RUN.jcl')).toEqual(['proc/NIGHT.jcl#NIGHT']);
    expect(await called('proc/DAY.prc')).toEqual([]);
    await write('proc/NIGHT.jcl', night.replace('PROC', 'JOB '));
    await write('proc/REPROC.prc', '//REPROC  PROC\n//S1      EXEC PGM=SORT\n');
    await update();
    expect(await called('jcl/RUN.jcl')).toEqual([]);
    expect(await called('proc/DAY.prc')).toEqual(['proc/REPROC.prc#REPROC']);
  });

  it('counts no call inside a file as a cycle between files', async () => {
    await open({ 'cobol/MAIN.cbl': program('MAIN', 'PERFORM MAIN-PARA.', "CALL 'SUB'."), 'cobol/SUB.cbl': program('SUB') });
    expect((await graph({ operation: 'cycles', edge: ['calls'] })).cycles).toEqual([]);
    await write('cobol/SUB.cbl', program('SUB', "CALL 'MAIN'."));
    await update();
    expect((await graph({ operation: 'cycles', edge: ['calls'] })).cycles).toMatchObject([{ size: 2 }]);
  });

  it('finds a copybook added after the programs that copy it', async () => {
    await open({ 'cobol/MAIN.cbl': program('MAIN', 'COPY CUSTREC.'), 'cobol/OTHER.cbl': program('OTHER') });
    expect((await graph({ operation: 'links', path: 'cobol/MAIN.cbl', edge: ['includes'] })).edges).toEqual([]);
    await write('copy/CUSTREC.cpy', '       01 CUSTREC.\n          05 CUST-ID PIC 9(9).\n');
    await update();
    expect((await graph({ operation: 'links', path: 'cobol/MAIN.cbl', edge: ['includes'] })).edges)
      .toEqual([expect.objectContaining({ to: 'copy/CUSTREC.cpy' })]);
  });

  it('since a revision, a one-line edit does not report the calls of the file as new, and a removed program shows its callers', async () => {
    await open({ 'cobol/MAIN.cbl': program('MAIN', "CALL 'SUB'.", "CALL 'OLD'."), 'cobol/SUB.cbl': program('SUB'), 'cobol/OLD.cbl': program('OLD') });
    const git = (...args: string[]) => run('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]);
    await git('init', '-q');
    await git('add', '-A');
    await git('commit', '-qm', 'first');
    await write('cobol/MAIN.cbl', program('MAIN', 'DISPLAY 1.', "CALL 'SUB'.", "CALL 'OLD'."));
    await update();
    const edited = await graph({ operation: 'impact', since: 'HEAD' });
    expect(edited.changes.files.modified).toEqual(['cobol/MAIN.cbl']);
    expect(edited.changes.edges).toEqual({ added: [], removed: [] });
    await rm(path.join(root, 'cobol/OLD.cbl'));
    await update();
    const removed = await graph({ operation: 'impact', since: 'HEAD' });
    expect(removed.changes.files.removed).toEqual(['cobol/OLD.cbl']);
    expect(removed.nodes.map((node: { id: string }) => node.id)).toEqual(expect.arrayContaining([expect.stringMatching(/^cobol\/MAIN\.cbl/)]));
  });

  it('does not take the links of another project with the same file', async () => {
    const main = program('MAIN', "CALL 'SUB'.");
    await open({ 'cobol/MAIN.cbl': main, 'cobol/SUB.cbl': program('SUB') });
    expect(await callers('cobol/SUB.cbl#SUB')).toHaveLength(1);
    graphToolsFor(knowledge).close();
    await open({ 'cobol/MAIN.cbl': main, 'batch/SUB.cbl': program('SUB') }, 'other');
    expect(await callers('batch/SUB.cbl#SUB')).toEqual(['cobol/MAIN.cbl#MAIN.MAIN-PARA']);
  });

  it('equals a whole build after every step of a series of changes', async () => {
    const listing = new Map<string, string>([
      ['a.py', 'from b import helper\n\ndef run():\n    helper()\n    late()\n'], ['b.py', 'def helper():\n    pass\n'],
      ['go/main.go', 'package main\n\nfunc main() {\n\tstart()\n}\n'], ['go/start.go', 'package main\n\nfunc start() {}\n'],
      ['App.java', 'class App {\n  void run() { new Tool().work(); }\n}\n'], ['Tool.java', 'class Tool {\n  void work() {}\n}\n'],
      ['c.ts', "import { d } from './d.js';\nexport const c = () => d();\n"], ['d.ts', 'export function d() {}\n']]);
    await open({ 'readme.md': '# x\n' });
    const source = { analyze: async () => undefined, stamp: async (file: string) => listing.get(file),
      analyzeMany: async (files: readonly string[], context: readonly { path: string; symbols: readonly unknown[] }[]) => {
        const analyses = await analyzeFiles(files.filter(file => listing.has(file)).map(file => ({ path: file, content: listing.get(file)! })),
          { cwd: root, files: [...listing.keys()], context: context as never });
        return new Map<string, FileAnalysis | undefined>(analyses.map(analysis => [analysis.path, analysis as FileAnalysis]));
      } };
    const options = { source, isDocument: () => true };
    const state = (value: CodeGraph) => value.files().map(file => ({ file, out: value.outgoing(file), unknown: value.links.entry(file)!.unknown }));
    const live = await CodeGraph.build({ files: [...listing.keys()] }, options);
    const steps: Array<() => void> = [
      () => listing.set('late.py', 'def late():\n    pass\n'),
      () => listing.set('b.py', 'def renamed():\n    pass\n'),
      () => listing.set('b.py', 'def helper():\n    renamed()\n'),
      () => { listing.delete('go/start.go'); listing.set('go/boot.go', 'package main\n\nfunc start() {}\n'); },
      () => listing.set('Tool.java', 'class Tool {\n  void other() {}\n}\n'),
      () => listing.set('Tool.java', 'class Tool {\n  void work() {}\n}\n'),
      () => listing.delete('d.ts'),
      () => { listing.set('d.ts', 'export function d() {}\n'); listing.delete('late.py'); },
    ];
    for (const [index, step] of steps.entries()) {
      step();
      await live.sync({ files: [...listing.keys()] });
      expect(state(live), `step ${index + 1}`).toEqual(state(await CodeGraph.build({ files: [...listing.keys()] }, options)));
    }
  });
});
