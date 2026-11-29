import { mkdtemp, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sha256 } from '../src/collab-util.js';
import { UserOverlay, markdownWarnings, validateOwner } from '../src/overlay.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function cache() {
  const directory = await mkdtemp(path.resolve('.overlay-test-'));
  directories.push(directory);
  return directory;
}

const fiche = '> **Version**: 1.0\n# Fiche\n[source](a.mmd) [index](index.md)\n';

describe('per-user overlay', () => {
  it('persists staged additions, modifications and deletions across instances, with pending status', async () => {
    const directory = await cache();
    const shared = { '.aikido/gen/old.md': sha256('old'), '.aikido/gen/gone.md': sha256('gone') };
    const overlay = new UserOverlay(directory, 'alice');
    const result = await overlay.stage([
      { path: '.aikido/gen/new.md', content: fiche },
      { path: '.aikido/gen/old.md', content: 'old, edited' },
      { path: '.aikido/gen/gone.md', content: null },
    ], shared);
    expect(result).toEqual({ staged: ['.aikido/gen/gone.md', '.aikido/gen/new.md', '.aikido/gen/old.md'], unchanged: [] });

    const reopened = new UserOverlay(directory, 'alice');
    expect(await reopened.content('.aikido/gen/new.md')).toBe(fiche);
    expect(await reopened.content('.aikido/gen/gone.md')).toBeNull();
    expect(await reopened.content('.aikido/gen/absent.md')).toBeUndefined();
    const items = await reopened.items(shared);
    expect(items.map(item => [item.path, item.op, item.status])).toEqual([
      ['.aikido/gen/gone.md', 'delete', 'pending'],
      ['.aikido/gen/new.md', 'put', 'pending'],
      ['.aikido/gen/old.md', 'put', 'pending'],
    ]);
  });

  it('drops changes identical to the global files and keeps users isolated', async () => {
    const directory = await cache();
    const shared = { '.aikido/a.md': sha256('same') };
    const alice = new UserOverlay(directory, 'alice');
    expect(await alice.stage([{ path: '.aikido/a.md', content: 'same' }, { path: '.aikido/none.md', content: null }], shared))
      .toEqual({ staged: [], unchanged: ['.aikido/a.md', '.aikido/none.md'] });
    expect(await alice.entries()).toEqual({});
    await alice.stage([{ path: '.aikido/a.md', content: 'alice only' }], shared);
    expect(Object.keys(await new UserOverlay(directory, 'bob').entries())).toEqual([]);
    expect(await UserOverlay.owners(directory)).toEqual(['alice']);
  });

  it('detects integrated and conflicting changes against the current global manifest', async () => {
    const directory = await cache();
    const base = { '.aikido/a.md': sha256('v1'), '.aikido/b.md': sha256('b1'), '.aikido/c.md': sha256('c1') };
    const overlay = new UserOverlay(directory, 'alice');
    await overlay.stage([
      { path: '.aikido/a.md', content: 'v2' },
      { path: '.aikido/b.md', content: 'b2' },
      { path: '.aikido/c.md', content: null },
      { path: '.aikido/d.md', content: 'd1' },
    ], base);
    const moved = { '.aikido/a.md': sha256('v2'), '.aikido/b.md': sha256('someone else'), '.aikido/d.md': sha256('d-other') };
    const status = Object.fromEntries((await overlay.items(moved)).map(item => [item.path, item.status]));
    expect(status).toEqual({
      '.aikido/a.md': 'integrated', // global already has the same content
      '.aikido/b.md': 'conflict', // global changed to something else since staging
      '.aikido/c.md': 'integrated', // deletion already applied globally
      '.aikido/d.md': 'conflict', // someone added the same path with other content
    });
    expect(await overlay.remove(['.aikido/a.md', '.aikido/c.md', '.aikido/zzz.md'])).toEqual(['.aikido/a.md', '.aikido/c.md']);
    expect(Object.keys(await overlay.entries())).toEqual(['.aikido/b.md', '.aikido/d.md']);
  });

  it('garbage-collects unreferenced blobs when entries are removed', async () => {
    const directory = await cache();
    const overlay = new UserOverlay(directory, 'alice');
    await overlay.stage([{ path: '.aikido/a.md', content: 'one' }, { path: '.aikido/b.md', content: 'two' }], {});
    const blobs = path.join(directory, 'collaboration', 'overlays', 'alice', 'blobs');
    expect(await readdir(blobs)).toHaveLength(2);
    await overlay.remove(['.aikido/a.md']);
    expect(await readdir(blobs)).toEqual([sha256('two')]);
  });

  it('rejects unsafe or ineligible input without storing anything', async () => {
    const directory = await cache();
    const overlay = new UserOverlay(directory, 'alice');
    for (const bad of [
      { path: '../escape.md', content: 'x' }, { path: '/abs.md', content: 'x' }, { path: '.aikido/.env', content: 'x' },
      { path: '.aikido/secrets/a.md', content: 'x' }, { path: '.aikido/visual.html', content: '<p>' },
      { path: '.aikido/bin.md', content: 'a\0b' }, { path: '.aikido/big.md', content: 'x'.repeat(256 * 1024 + 1) },
      { path: '.aikido/num.md', content: 42 as unknown as string },
    ]) await expect(overlay.stage([bad], {})).rejects.toThrow();
    await expect(overlay.stage([{ path: '.aikido/a.md', content: '1' }, { path: '.aikido/a.md', content: '2' }], {})).rejects.toThrow('Duplicate');
    await expect(overlay.stage([], {})).rejects.toThrow();
    expect(await overlay.entries()).toEqual({});
  });

  it('serializes concurrent staging for the same owner without losing updates', async () => {
    const directory = await cache();
    await Promise.all(Array.from({ length: 12 }, (_, index) =>
      new UserOverlay(directory, 'alice').stage([{ path: `.aikido/f${index}.md`, content: `content ${index}` }], {})));
    expect(Object.keys(await new UserOverlay(directory, 'alice').entries())).toHaveLength(12);
  });

  it('validates owner identifiers', () => {
    for (const bad of ['', '.', '..', 'a/b', 'a b', 'x'.repeat(65), undefined, 42]) expect(() => validateOwner(bad)).toThrow();
    expect(validateOwner('alice.dev_1-x')).toBe('alice.dev_1-x');
  });

  it('warns about broken relative links and a missing header in the merged view, ignoring non-knowledge targets', () => {
    const present = new Set(['.aikido/gen/index.md']);
    const exists = (file: string) => present.has(file);
    expect(markdownWarnings('.aikido/gen/f.md', fiche, exists)).toEqual([]); // a.mmd is not a knowledge file; index.md exists
    const broken = '# T\n[x](missing.md) [y](https://e.org/a.md) [z](#top) [w](../../../outside.md) [d](dir/)\n';
    expect(markdownWarnings('.aikido/gen/f.md', broken, exists)).toEqual([
      'broken relative link: missing.md',
      'link leaves the knowledge root: ../../../outside.md',
      'missing AI-KIDO header (> **Version**: ...)',
    ]);
    expect(markdownWarnings('.aikido/gen/f.txt', broken, exists)).toEqual([]);
  });
});
