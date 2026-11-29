import { corpusConfig } from '../src/corpus-config.js';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AikidoKnowledgeBase } from '../src/knowledge.js';
import { runtimeFor } from '../src/runtime-tools.js';
import { synchronizationPaths } from '../src/synchronization.js';

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function fixture() {
  // Keep test data in the project rather than the host's temporary directory.
  const root = await mkdtemp(path.resolve('.sync-test-'));
  directories.push(root);
  await mkdir(path.join(root, '.aikido/selected'), { recursive: true });
  await mkdir(path.join(root, '.aikido/selected-neighbor'), { recursive: true });
  for (const file of ['index.md', 'selected/edit.md', 'selected/delete.md', 'selected/empty.md', 'selected-neighbor/keep.md']) {
    await writeFile(path.join(root, '.aikido', file), file.endsWith('empty.md') ? '' : `old ${file}`);
  }
  const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'aikido' }));
  directories.push(knowledge.searchIndex.directory);
  await knowledge.initialize();
  return { root, knowledge, runtime: runtimeFor(knowledge) };
}

describe('synchronization path contract', () => {
  it('normalizes boundaries and overlaps without expanding unsafe paths', () => {
    expect(synchronizationPaths('src/file.ts')).toEqual(['src/file.ts']);
    expect(synchronizationPaths(['.aikido/selected/edit.md', '.aikido/selected/', '.aikido/selected', '.aikido/selected-neighbor']))
      .toEqual(['.aikido/selected', '.aikido/selected-neighbor']);
    for (const invalid of [[], [''], ['/'], ['/etc'], ['../file'], ['a/../file'], ['./a'], ['a\\b'], ['a//b'], [42], ['a\0']]) {
      expect(() => synchronizationPaths(invalid)).toThrow();
    }
  });
});

describe.skipIf(!process.env.KIMONO_MODEL_DIR)('real engines: targeted synchronization', () => {
  it('updates both independent baselines, deletes missing files, and never rereads or reembeds unselected documents', async () => {
    const { root, knowledge, runtime } = await fixture();
    const call = async (input: Record<string, unknown>) => JSON.parse(await runtime.call('aikido_index', input));
    await call({ operation: 'update', mode: 'all' });
    const stateFile = path.join(knowledge.searchIndex.directory, 'semantic/state.json');
    const before = JSON.parse(await readFile(stateFile, 'utf8'));
    const ownersBefore = JSON.parse(await readFile(path.join(knowledge.searchIndex.directory, 'literal-state.json'), 'utf8'));
    await writeFile(path.join(root, '.aikido/selected/edit.md'), 'new targeted document');
    await writeFile(path.join(root, '.aikido/selected/new.md'), 'new targeted addition');
    await writeFile(path.join(root, '.aikido/selected-neighbor/keep.md'), 'unselected external mutation');
    await writeFile(path.join(root, '.aikido/index.md'), 'unselected entrypoint mutation');
    await rm(path.join(root, '.aikido/selected/delete.md'));
    await rm(path.join(root, '.aikido/selected/empty.md'));
    const read = vi.spyOn(knowledge, 'read');
    const result = await call({ operation: 'update', mode: 'all',
      paths: ['.aikido/selected', '.aikido/selected/edit.md', '.aikido/selected/'] });
    expect(result.scope).toEqual(['.aikido/selected']);
    const changes = { added: ['.aikido/selected/new.md'], modified: ['.aikido/selected/edit.md'],
      deleted: ['.aikido/selected/delete.md', '.aikido/selected/empty.md'] };
    expect(result.indexes.literal.changes).toEqual(changes);
    expect(result.indexes.semantic.changes).toEqual(changes);
    expect(result.indexes.semantic.embedded).toBe(2);
    expect(read.mock.calls.map(([file]) => file).sort()).toEqual([
      '.aikido/selected/edit.md', '.aikido/selected/edit.md', '.aikido/selected/new.md', '.aikido/selected/new.md',
    ]);
    expect(await readFile(path.join(knowledge.searchIndex.directory, 'documents/.aikido/selected-neighbor/keep.md'), 'utf8'))
      .toBe('old selected-neighbor/keep.md');
    const after = JSON.parse(await readFile(stateFile, 'utf8'));
    expect(after.chunks['.aikido/selected-neighbor/keep.md#0']).toEqual(before.chunks['.aikido/selected-neighbor/keep.md#0']);
    const ownersAfter = JSON.parse(await readFile(path.join(knowledge.searchIndex.directory, 'literal-state.json'), 'utf8'));
    expect(ownersAfter['.aikido/selected-neighbor/keep.md']).toBe(ownersBefore['.aikido/selected-neighbor/keep.md']);
    // A no-op targeted call must not invoke literal reindexing or document inference.
    const unchanged = await call({ operation: 'update', mode: 'all', paths: ['.aikido/selected'] });
    expect(unchanged.indexes.literal.changes).toEqual({ added: [], modified: [], deleted: [] });
    expect(unchanged.indexes.semantic.embedded).toBe(0);
    expect(JSON.parse(await readFile(path.join(knowledge.searchIndex.directory, 'literal-state.json'), 'utf8'))).toEqual(ownersAfter);
    read.mockRestore();
    // Literal-only refresh cannot advance the semantic baseline.
    const literal = await call({ operation: 'update', mode: 'literal', paths: ['.aikido/selected-neighbor/keep.md'] });
    expect(literal.indexes.literal.changes.modified).toEqual(['.aikido/selected-neighbor/keep.md']);
    const semantic = await call({ operation: 'update', mode: 'semantic', paths: ['.aikido/selected-neighbor/keep.md'] });
    expect(semantic.indexes.semantic.changes.modified).toEqual(['.aikido/selected-neighbor/keep.md']);
    expect(semantic.indexes.semantic.embedded).toBe(1);
    const full = await call({ operation: 'update', mode: 'all' });
    expect(full.indexes.literal.changes.modified).toEqual(['.aikido/index.md']);
    expect(full.indexes.semantic.changes.modified).toEqual(['.aikido/index.md']);
    expect((await knowledge.search('targeted')).map(hit => hit.path).sort()).toEqual([
      '.aikido/selected/edit.md', '.aikido/selected/new.md',
    ]);
    expect((await knowledge.search('old')).map(hit => hit.path)).toEqual([]);
  }, 120_000);

  it('keeps a cold targeted cache partial and handles ignored/private/symlink scopes as deletions', async () => {
    const { root, knowledge, runtime } = await fixture();
    const call = async (paths: string[]) => JSON.parse(await runtime.call('aikido_index', { operation: 'update', mode: 'all', paths }));
    const read = vi.spyOn(knowledge, 'read');
    const cold = await call(['.aikido/selected/edit.md']);
    expect(cold.indexes.semantic.chunks).toBe(1);
    expect(cold.indexes.literal.files).toBe(1);
    expect(read.mock.calls.every(([file]) => file === '.aikido/selected/edit.md')).toBe(true);
    await writeFile(path.join(root, '.gitignore'), '.aikido/selected/edit.md\n');
    const excluded = await call(['.aikido/selected/edit.md']);
    for (const engine of ['literal', 'semantic']) {
      expect(excluded.indexes[engine].changes.deleted).toEqual(['.aikido/selected/edit.md']);
    }
    await mkdir(path.join(root, '.aikido/spec'), { recursive: true });
    await writeFile(path.join(root, '.aikido/spec/private.md'), 'private');
    await writeFile(path.join(root, '.env.json'), 'private');
    await symlink(path.join(root, '.aikido/selected-neighbor'), path.join(root, 'link'));
    await symlink(path.join(root, '.aikido/index.md'), path.join(root, '.aikido/alias.md'));
    read.mockClear();
    const safe = await call(['.aikido/spec', '.env.json', 'link', '.aikido/alias.md', 'missing/directory']);
    expect(read).not.toHaveBeenCalled();
    expect(safe.indexes.literal.files).toBe(0);
    expect(safe.indexes.semantic.chunks).toBe(0);
    await rm(path.join(root, '.gitignore'));
    await call(['.aikido/selected']);
    await rm(path.join(root, '.aikido/selected'), { recursive: true });
    const removed = await call(['.aikido/selected']);
    expect(removed.indexes.literal.changes.deleted).toHaveLength(3);
    expect(removed.indexes.semantic.changes.deleted).toHaveLength(3);
    for (const operation of ['status']) {
      await expect(runtime.call('aikido_index', { operation, mode: 'semantic', paths: ['.aikido'] })).rejects.toThrow('paths');
    }
    await expect(runtime.call('aikido_index', { operation: 'rebuild', mode: 'semantic', paths: ['.aikido'] })).rejects.toThrow('paths requires operation=update');
    for (const operation of ['stats', 'compact']) {
      await expect(runtime.call('aikido_index', { operation, mode: 'semantic', paths: ['.aikido'] })).rejects.toThrow('Only operation=update');
    }
  }, 120_000);
});
