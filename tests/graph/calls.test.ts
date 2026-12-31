// Files linked by calls alone (a job step runs a program, a program calls another): neighbourhood and impact.
import { describe, expect, it } from 'vitest';
import { CodeGraph } from '../../src/graph/code-graph.js';
import { impactOf } from '../../src/graph/impact.js';
import type { Reference } from '../../src/graph/types.js';
import { isDocument, link, MemorySource } from './helpers.js';

const symbol = (name: string, kind: string, parent?: string) => ({ name, kind, range: { start: 1, end: 9 }, ...(parent ? { parent } : {}) });
const run = (to: string | string[], from: string, confidence: Reference['confidence'] = 'import'): Reference =>
  ({ to: Array.isArray(to) ? to : [to], kind: 'call', confidence, line: 2, from });

/** ACCT.cpy ← P1..P4 (20 paragraphs each) ← J1..J4; P1 also calls SUB from a paragraph. */
async function estate() {
  const source = new MemorySource();
  source.put('cpy/ACCT.cpy', []);
  for (let index = 1; index <= 4; index++) {
    const program = `P${index}`, paragraphs = Array.from({ length: 20 }, (_, at) => `PARA-${at}`);
    source.put(`cbl/${program}.cbl`, [link('cpy/ACCT.cpy'), ...paragraphs.slice(1).map((name, at) => run(`#${program}.${name}`, `${program}.PARA-${at}`, 'explicit')),
      ...(index === 1 ? [run('cbl/SUB.cbl#SUB', 'P1.PARA-3')] : [])],
    [symbol(program, 'module'), ...paragraphs.map(name => symbol(name, 'function', program))]);
    source.put(`jcl/J${index}.jcl`, [run(`cbl/${program}.cbl#${program}`, `J${index}`)], [symbol(`J${index}`, 'module')]);
  }
  source.put('cbl/SUB.cbl', [], [symbol('SUB', 'module')]);
  // Same name as a symbol of P2, known by its name only: never shown as a link.
  source.put('notes/n.md', [run('#PARA-19', 'x', 'name')], [symbol('x', 'function')]);
  const files = [...source.analyses.keys()];
  return { source, files, graph: await CodeGraph.build({ files }, { source, isDocument }) };
}

describe('links made by calls', () => {
  it('shows the job of a program and the program of a job; the code-graph/1 nodes stay as they were', async () => {
    const { graph } = await estate();
    expect(graph.linked('cbl/P2.cbl')).toMatchObject({ links: ['cpy/ACCT.cpy'], backlinks: ['jcl/J2.jcl'] });
    expect(graph.linked('jcl/J2.jcl')).toMatchObject({ links: ['cbl/P2.cbl'], backlinks: [] });
    expect(graph.linked('cbl/P1.cbl').links).toEqual(['cbl/SUB.cbl', 'cpy/ACCT.cpy']);
    expect(graph.linked('notes/n.md')).toMatchObject({ links: [], backlinks: [] });
    const around = graph.focus('cbl/P1.cbl', { depth: 1, maxFiles: 20 }, true);
    expect(around.nodes.map(node => [node.path, node.rank])).toEqual(expect.arrayContaining([['jcl/J1.jcl', -1], ['cbl/SUB.cbl', 1], ['cpy/ACCT.cpy', 1]]));
    expect(graph.node('cbl/P1.cbl')).toMatchObject({ links: ['cpy/ACCT.cpy'], backlinks: [] });
    expect(graph.focus('cbl/P1.cbl', { depth: 1, maxFiles: 20 }).nodes.map(node => node.path)).not.toContain('jcl/J1.jcl');
  });

  it('follows a call only to the candidate that wins, and forgets it with its file', async () => {
    const source = new MemorySource();
    source.put('a.cbl', [], [symbol('A', 'module')]);
    source.put('b/a.cbl', [], [symbol('A', 'module')]);
    source.put('j.jcl', [run(['a.cbl#A', 'b/a.cbl#A'], 'J'), run('gone.cbl#GONE', 'J')], [symbol('J', 'module')]);
    const all = [...source.analyses.keys()];
    const graph = await CodeGraph.build({ files: all }, { source, isDocument });
    expect(graph.linked('j.jcl').links).toEqual(['a.cbl']);
    expect(graph.linked('b/a.cbl').backlinks).toEqual([]);
    source.put('j.jcl', [run('b/a.cbl#A', 'J')], [symbol('J', 'module')]);
    const moved = await CodeGraph.build({ files: all }, { source, isDocument });
    expect([moved.linked('a.cbl').backlinks, moved.linked('b/a.cbl').backlinks]).toEqual([[], ['j.jcl']]);
  });
});

describe('impact through calls', () => {
  const ids = (result: { nodes: Array<{ id: string }> }) => result.nodes.map(node => node.id);

  it('reaches every job of a copybook without listing the paragraphs of the programs', async () => {
    const { graph } = await estate();
    const result = impactOf(graph, [{ id: 'cpy/ACCT.cpy' }], { depth: 2, maxFiles: 100 });
    expect(result.truncated).toBe(false);
    expect(ids(result).filter(id => id.startsWith('cbl/'))).toEqual(['cbl/P1.cbl', 'cbl/P2.cbl', 'cbl/P3.cbl', 'cbl/P4.cbl']);
    expect(result.nodes.filter(node => node.depth === 2).map(node => [node.id, node.to])).toEqual(
      [1, 2, 3, 4].map(index => [`jcl/J${index}.jcl#J${index}`, [`cbl/P${index}.cbl`]]));
    expect(result.nodes.filter(node => node.depth === 1).every(node => node.to === undefined)).toBe(true);
  });

  it('gives the job that runs the caller of a sub-program, whatever paragraph calls it', async () => {
    const { graph } = await estate();
    const result = impactOf(graph, [{ id: 'cbl/SUB.cbl' }], { depth: 2, maxFiles: 100 });
    expect(result.nodes).toEqual(expect.arrayContaining([
      { id: 'cbl/P1.cbl#P1.PARA-3', depth: 1, edge: 'calls' }, { id: 'jcl/J1.jcl#J1', depth: 2, edge: 'calls', to: ['cbl/P1.cbl'] }]));
  });

  it('spends a short budget on files before further symbols of the same file', async () => {
    const source = new MemorySource();
    source.put('lib.ts', [], [symbol('f', 'function')]);
    source.put('a.ts', Array.from({ length: 5 }, (_, at) => run('lib.ts#f', `a${at}`)), Array.from({ length: 5 }, (_, at) => symbol(`a${at}`, 'function')));
    source.put('b.ts', [run('lib.ts#f', 'b')], [symbol('b', 'function')]);
    const graph = await CodeGraph.build({ files: ['lib.ts', 'a.ts', 'b.ts'] }, { source, isDocument });
    const result = impactOf(graph, [{ id: 'lib.ts' }], { depth: 1, maxFiles: 2 });
    expect(ids(result).sort()).toEqual(['a.ts#a0', 'b.ts#b']);
    expect(result.truncated).toBe(true);
  });

  it('is sure of what one sure path reaches, whatever path comes first', async () => {
    const source = new MemorySource();
    source.put('t.abap', [run('#show', 'z', 'explicit')], [symbol('z', 'function'), symbol('show', 'function')]);
    source.put('run.abap', [run('t.abap#show', 'RUN', 'name'), run('t.abap#z', 'RUN')], [symbol('RUN', 'module')]);
    source.put('top.abap', [run('run.abap#RUN', 'TOP')], [symbol('TOP', 'module')]);
    // Reached by its name at level 1, for sure at level 2.
    source.put('late.abap', [run('t.abap#z', 'LATE', 'name'), run('run.abap#RUN', 'LATE')], [symbol('LATE', 'module')]);
    source.put('loose.abap', [run('t.abap#z', 'LOOSE', 'name')], [symbol('LOOSE', 'module')]);
    const graph = await CodeGraph.build({ files: [...source.analyses.keys()] }, { source, isDocument });
    const result = impactOf(graph, [{ id: 't.abap' }], { depth: 2, maxFiles: 100 });
    expect(result.nodes.filter(node => node.weak).map(node => node.id)).toEqual(['loose.abap#LOOSE']);
    expect(result.nodes.map(node => [node.id, node.depth]).sort()).toEqual([
      ['late.abap#LATE', 1], ['loose.abap#LOOSE', 1], ['run.abap#RUN', 1], ['top.abap#TOP', 2]]);
  });

  it('shows a changed file that still names what was removed', async () => {
    const { graph } = await estate();
    const users = [{ from: 'cbl/P1.cbl', edge: 'calls' as const, weak: true }];
    const result = impactOf(graph, [{ id: 'cbl/P1.cbl', weak: true }], { depth: 1, maxFiles: 10, users });
    expect(result.nodes).toEqual([{ id: 'cbl/P1.cbl', depth: 1, edge: 'calls', weak: true }, { id: 'jcl/J1.jcl#J1', depth: 1, edge: 'calls', weak: true }]);
  });
});
