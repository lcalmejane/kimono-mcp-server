import { corpusConfig } from '../src/corpus-config.js';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AikidoKnowledgeBase } from '../src/knowledge.js';
import { runtimeFor } from '../src/runtime-tools.js';

const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

const header = '> **Version**: 1.0 | **Date**: 2026-10-31 | **Statut**: Active\n';

async function fixture() {
  const base = await mkdtemp(path.resolve('.delta-test-'));
  directories.push(base);
  const root = path.join(base, 'kimono-root');
  const workspace = path.join(base, 'user-workspace');
  await mkdir(path.join(root, '.aikido/gen/concepts'), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(path.join(root, '.aikido/index.md'), '# Index\n');
  await writeFile(path.join(root, '.aikido/gen/concepts/index.md'), `${header}# Concepts\n`);
  vi.stubEnv('KIMONO_CACHE_DIR', path.join(base, 'cache'));
  vi.stubEnv('FGR_BIN', 'fgr-test');
  const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'aikido' }));
  await knowledge.initialize();
  const runtime = runtimeFor(knowledge);
  const call = async (input: Record<string, unknown>) =>
    JSON.parse(await runtime.call('aikido_collaboration', { clientRoot: workspace, ...input }));
  return { base, root, workspace, knowledge, call };
}

describe('collaboration mode detection', () => {
  it('reports same-root when the client workspace is the exact ROOT, replica otherwise', async () => {
    const { root, call } = await fixture();
    expect(await call({ operation: 'mode', clientRoot: root })).toMatchObject({ mode: 'same-root', verified: true });
    expect(await call({ operation: 'mode' })).toMatchObject({ mode: 'replica', verified: true });
  });
});

describe('same-root: files are already synchronized', () => {
  it('never stages, publishes or writes anything, and tells the caller to reindex', async () => {
    const { root, call, knowledge } = await fixture();
    const before = await readFile(path.join(root, '.aikido/index.md'), 'utf8');
    for (const input of [
      { operation: 'stage', changes: [{ path: '.aikido/gen/concepts/x.md', content: `${header}# X` }] },
      { operation: 'sync', changes: [{ path: '.aikido/gen/concepts/x.md', content: `${header}# X` }] },
      { operation: 'overlay' }, { operation: 'discard', paths: ['.aikido/gen/concepts/x.md'] },
    ]) expect(await call({ ...input, clientRoot: root })).toMatchObject({ mode: 'same-root', skipped: true });
    expect(await readFile(path.join(root, '.aikido/index.md'), 'utf8')).toBe(before);
    await expect(readFile(path.join(root, '.aikido/gen/concepts/x.md'))).rejects.toThrow();
    await expect(readdir(path.join(knowledge.searchIndex.directory, 'collaboration', 'overlays'))).rejects.toThrow();
  });
});

describe('replica: per-user overlay synchronized into the shared ROOT', () => {
  it('keeps staged files in the overlay without touching ROOT, then publishes them with sync', async () => {
    const { root, call } = await fixture();
    const fiche = `${header}# Fiche\n[source](fiche.md) [index](index.md)\n[cassé](absent.md)\n`;
    const staged = await call({ operation: 'stage', owner: 'alice', changes: [{ path: '.aikido/gen/concepts/fiche.md', content: fiche }] });
    expect(staged).toMatchObject({ mode: 'replica', owner: 'alice', staged: ['.aikido/gen/concepts/fiche.md'] });
    expect(staged.items).toEqual([expect.objectContaining({
      path: '.aikido/gen/concepts/fiche.md', op: 'put', status: 'pending', warnings: ['broken relative link: absent.md'],
    })]);
    await expect(readFile(path.join(root, '.aikido/gen/concepts/fiche.md'))).rejects.toThrow();
    expect((await call({ operation: 'overlay', owner: 'alice' })).items).toHaveLength(1);
    expect((await call({ operation: 'overlay', owner: 'bob' })).items).toHaveLength(0);

    const synced = await call({ operation: 'sync', owner: 'alice' });
    expect(synced).toMatchObject({
      published: ['.aikido/gen/concepts/fiche.md'], integrated: [], conflicts: [], remaining: [],
      reindexPaths: ['.aikido/gen/concepts/fiche.md'],
    });
    expect(await readFile(path.join(root, '.aikido/gen/concepts/fiche.md'), 'utf8')).toBe(fiche);
    expect((await call({ operation: 'overlay', owner: 'alice' })).items).toHaveLength(0);
    const again = await call({ operation: 'sync', owner: 'alice' });
    expect(again).toMatchObject({ published: [], integrated: [], conflicts: [], reindexPaths: [] });
  });

  it('accepts inline changes in sync (stage + publish in one call), including deletions', async () => {
    const { root, call } = await fixture();
    await writeFile(path.join(root, '.aikido/gen/concepts/old.md'), `${header}# Old\n`);
    const result = await call({ operation: 'sync', owner: 'alice', changes: [
      { path: '.aikido/gen/concepts/new.md', content: `${header}# New\n` },
      { path: '.aikido/gen/concepts/old.md', content: null },
    ] });
    expect(result.published.sort()).toEqual(['.aikido/gen/concepts/new.md', '.aikido/gen/concepts/old.md']);
    expect(await readFile(path.join(root, '.aikido/gen/concepts/new.md'), 'utf8')).toContain('# New');
    await expect(readFile(path.join(root, '.aikido/gen/concepts/old.md'))).rejects.toThrow();
  });

  it('drops staged files the global repository already contains (integrated) and publishes nothing for them', async () => {
    const { root, call } = await fixture();
    const content = `${header}# Same\n`;
    await call({ operation: 'stage', owner: 'alice', changes: [{ path: '.aikido/gen/concepts/same.md', content }] });
    // The same file reaches the global repository by another route (git pull, teammate, remote sync...).
    await writeFile(path.join(root, '.aikido/gen/concepts/same.md'), content);
    const synced = await call({ operation: 'sync', owner: 'alice' });
    expect(synced).toMatchObject({ published: [], integrated: ['.aikido/gen/concepts/same.md'], conflicts: [], remaining: [] });
    expect((await call({ operation: 'overlay', owner: 'alice' })).items).toHaveLength(0);
  });

  it('reports conflicts and resolves them only with explicit local/shared choices', async () => {
    const { root, call } = await fixture();
    const file = '.aikido/gen/concepts/shared.md';
    await writeFile(path.join(root, file), `${header}# v1\n`);
    await call({ operation: 'stage', owner: 'alice', changes: [{ path: file, content: `${header}# alice\n` }] });
    await writeFile(path.join(root, file), `${header}# bob got there first\n`);

    const blocked = await call({ operation: 'sync', owner: 'alice' });
    expect(blocked.published).toEqual([]);
    expect(blocked.conflicts).toEqual([expect.objectContaining({ path: file })]);
    expect(await readFile(path.join(root, file), 'utf8')).toContain('bob got there first');
    expect((await call({ operation: 'overlay', owner: 'alice' })).items[0]).toMatchObject({ path: file, status: 'conflict' });

    await expect(call({ operation: 'sync', owner: 'alice', resolutions: { '.aikido/gen/concepts/other.md': 'local' } }))
      .rejects.toThrow('does not apply');
    const kept = await call({ operation: 'sync', owner: 'alice', resolutions: { [file]: 'shared' } });
    expect(kept).toMatchObject({ published: [], discarded: [file], conflicts: [], remaining: [] });
    expect(await readFile(path.join(root, file), 'utf8')).toContain('bob got there first');

    await call({ operation: 'stage', owner: 'alice', changes: [{ path: file, content: `${header}# alice again\n` }] });
    await writeFile(path.join(root, file), `${header}# bob again\n`);
    const forced = await call({ operation: 'sync', owner: 'alice', resolutions: { [file]: 'local' } });
    expect(forced).toMatchObject({ published: [file], conflicts: [] });
    expect(await readFile(path.join(root, file), 'utf8')).toContain('alice again');
  });

  it('lets two users sync different files in parallel without losing either', async () => {
    const { root, call } = await fixture();
    const results = await Promise.all(Array.from({ length: 6 }, (_, index) => call({
      operation: 'sync', owner: `user${index}`,
      changes: [{ path: `.aikido/gen/concepts/parallel-${index}.md`, content: `${header}# Parallel ${index}\n` }],
    })));
    for (const [index, result] of results.entries()) expect(result.published).toEqual([`.aikido/gen/concepts/parallel-${index}.md`]);
    for (let index = 0; index < 6; index++) {
      expect(await readFile(path.join(root, `.aikido/gen/concepts/parallel-${index}.md`), 'utf8')).toContain(`Parallel ${index}`);
    }
  });

  it('discards staged paths and rejects invalid input', async () => {
    const { call } = await fixture();
    await call({ operation: 'stage', owner: 'alice', changes: [{ path: '.aikido/gen/concepts/tmp.md', content: `${header}# Tmp\n` }] });
    const discarded = await call({ operation: 'discard', owner: 'alice', paths: ['.aikido/gen/concepts/tmp.md'] });
    expect(discarded).toMatchObject({ discarded: ['.aikido/gen/concepts/tmp.md'], items: [] });
    await expect(call({ operation: 'stage', owner: '../evil', changes: [{ path: '.aikido/a.md', content: 'x' }] })).rejects.toThrow('owner');
    await expect(call({ operation: 'stage', owner: 'alice', changes: [{ path: '../x.md', content: 'x' }] })).rejects.toThrow('Unsafe');
    await expect(call({ operation: 'stage', owner: 'alice' })).rejects.toThrow('at least one change');
    await expect(call({ operation: 'overlay', owner: 'alice', bogus: 1 })).rejects.toThrow('Unknown');
  });
});

describe('replica on a RAG code project: collaboration covers the files the index covers', () => {
  // Outside the repository (system temp dir) so editors and watchers do not scan the generated project.
  async function ragFixture(generated = 0) {
    const base = await mkdtemp(path.join(tmpdir(), 'kimono-delta-rag-test-'));
    directories.push(base);
    const root = path.join(base, 'project');
    const workspace = path.join(base, 'user-workspace');
    await mkdir(workspace, { recursive: true });
    const write = async (file: string, content: string | Buffer) => {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), content);
    };
    vi.stubEnv('KIMONO_CACHE_DIR', path.join(base, 'cache'));
    vi.stubEnv('FGR_BIN', 'fgr-test');
    await write('src/App.tsx', 'export const App = () => <main/>;\n');
    await write('styles/app.css', 'main { color: red; }\n');
    await write('public/index.html', '<!doctype html><title>x</title>\n');
    await write('spec/api.go', 'package api\n');
    await write('src/big.ts', `export const big = '${'x'.repeat(300 * 1024)}';\n`);
    await write('logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1, 2]));
    await write('legacy.txt', Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])); // windows-1252, not UTF-8
    await write('.env', 'TOKEN=secret\n');
    for (let index = 0; index < generated; index++) await write(`src/gen/f${index}.ts`, `export const v${index} = ${index};\n`);
    const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'rag' }));
    await knowledge.initialize();
    const runtime = runtimeFor(knowledge);
    const call = async (input: Record<string, unknown>) =>
      JSON.parse(await runtime.call('aikido_collaboration', { clientRoot: workspace, ...input }));
    const plain = async (input: Record<string, unknown>) => JSON.parse(await runtime.call('aikido_collaboration', input));
    return { root, call, plain };
  }

  it('lists every indexed UTF-8 text file without a global cap, and leaves binary, non-UTF-8 and secret files out', async () => {
    const { plain } = await ragFixture(2_100);
    const status = await plain({ operation: 'status' });
    const files = Object.keys(status.localManifest);
    expect(files).toEqual(expect.arrayContaining(['src/App.tsx', 'styles/app.css', 'public/index.html', 'spec/api.go', 'src/big.ts']));
    expect(files).toHaveLength(2_105);
    for (const excluded of ['logo.png', 'legacy.txt', '.env']) expect(files).not.toContain(excluded);
    expect(status.limits).toEqual({ perFileBytes: 4 * 1024 * 1024, pageSize: 100 });
    const page = await plain({ operation: 'compare', offset: 2_000, limit: 100 });
    expect(page.manifestCount).toBe(2_105);
    expect(Object.keys(page.manifestPage)).toHaveLength(100);
  }, 60_000);

  it('syncs .tsx, .css and .html changes into ROOT, writing only the changed files', async () => {
    const { root, call } = await ragFixture(10);
    const untouched = path.join(root, 'src/gen/f7.ts');
    const before = (await import('node:fs/promises')).stat(untouched);
    const result = await call({ operation: 'sync', owner: 'alice', changes: [
      { path: 'src/App.tsx', content: 'export const App = () => <main>v2</main>;\n' },
      { path: 'src/components/Button.tsx', content: 'export const Button = () => <button/>;\n' },
      { path: 'public/index.html', content: '<!doctype html><title>v2</title>\n' },
      { path: 'styles/app.css', content: null },
    ] });
    expect(result.published.sort()).toEqual(['public/index.html', 'src/App.tsx', 'src/components/Button.tsx', 'styles/app.css']);
    expect(await readFile(path.join(root, 'src/App.tsx'), 'utf8')).toContain('v2');
    expect(await readFile(path.join(root, 'src/components/Button.tsx'), 'utf8')).toContain('button');
    await expect(readFile(path.join(root, 'styles/app.css'))).rejects.toThrow();
    expect(await readFile(path.join(root, 'logo.png'))).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1, 2]));
    expect(await readFile(path.join(root, 'legacy.txt'))).toEqual(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    expect((await (await import('node:fs/promises')).stat(untouched)).mtimeMs).toBe((await before).mtimeMs);
    await expect(call({ operation: 'stage', owner: 'alice', changes: [{ path: 'logo.png', content: 'x' }] })).rejects.toThrow('ineligible');
    await expect(call({ operation: 'stage', owner: 'alice', changes: [{ path: 'docs/a.pdf', content: 'x' }] })).rejects.toThrow('ineligible');
  }, 60_000);

  it('pages a large change set through repeated stage calls, then publishes it in one sync', async () => {
    const { root, call } = await ragFixture();
    for (let batch = 0; batch < 3; batch++) {
      const changes = Array.from({ length: 50 }, (_, index) => ({ path: `src/new/b${batch}-${index}.ts`, content: `export const n = ${index};\n` }));
      expect((await call({ operation: 'stage', owner: 'alice', changes })).staged).toHaveLength(50);
    }
    const result = await call({ operation: 'sync', owner: 'alice' });
    expect(result.published).toHaveLength(150);
    expect(result.remaining).toEqual([]);
    expect(await readFile(path.join(root, 'src/new/b2-49.ts'), 'utf8')).toBe('export const n = 49;\n');
  }, 60_000);
});
