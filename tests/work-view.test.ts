// Pilotage PIL-42: Kimono work view of task worktrees (parallelisme § 4).
// Search sees the task's code, not the others'; a worktree clientRoot is a replica; eight tasks without snapshot
// failure; unauthorized roots refused. The S1 to S10 guarantees stay covered by their own suites (kimono-cas-usage).
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { AikidoKnowledgeBase } from '../src/knowledge.js';
import { corpusConfig } from '../src/corpus-config.js';
import { snapshotsFor } from '../src/snapshots.js';
import { detectSyncMode } from '../src/sync-mode.js';
import { withPrincipal } from '../src/principal.js';

const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true, maxRetries: 5 })));
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString();

async function repository() {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'kimono-work-')));
  directories.push(base);
  const root = path.join(base, 'root');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src/shared.ts'), 'export const shared = "alpha";\n');
  await writeFile(path.join(root, 'src/gone.ts'), 'export const gone = "removable";\n');
  git(base, 'init', '-q', root);
  git(root, '-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.');
  git(root, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'rag' }));
  directories.push(knowledge.searchIndex.directory);
  await knowledge.initialize();
  const worktree = async (name: string) => {
    const directory = path.join(base, name);
    git(root, 'worktree', 'add', '-q', '-b', name, directory);
    return directory;
  };
  return { base, root, knowledge, worktree };
}

const hits = async (manager: ReturnType<typeof snapshotsFor>, id: string, query: string) =>
  manager.withSnapshot(id, async snapshot => (await snapshot.knowledge.search(query)).map(match => match.path));

it('work view: search sees the task code, not the other tasks, nor changes to ROOT', async () => {
  const { root, knowledge, worktree } = await repository();
  const one = await worktree('task-one');
  const two = await worktree('task-two');
  await writeFile(path.join(one, 'src/feature.ts'), 'export const zebrafeature = 1;\n');
  await writeFile(path.join(one, 'src/shared.ts'), 'export const shared = "omega";\n');
  await rm(path.join(one, 'src/gone.ts'));
  await writeFile(path.join(two, 'src/other.ts'), 'export const giraffeother = 2;\n');
  const manager = snapshotsFor(knowledge);
  const view = await manager.begin(undefined, undefined, false, one);
  expect(view).toMatchObject({ workRoot: one });
  const id = String(view.snapshotId);
  expect(await hits(manager, id, 'zebrafeature')).toContain('src/feature.ts');
  expect(await hits(manager, id, 'giraffeother')).toEqual([]);
  expect(await hits(manager, id, 'omega')).toContain('src/shared.ts');
  expect(await hits(manager, id, 'removable')).toEqual([]);
  // ROOT itself is unchanged and its plain snapshot never sees task code (read-only view, nothing published).
  const plain = await manager.begin();
  expect(await hits(manager, String(plain.snapshotId), 'zebrafeature')).toEqual([]);
  expect(await hits(manager, String(plain.snapshotId), 'removable')).toContain('src/gone.ts');
  expect(git(root, 'status', '--porcelain')).toBe('');
  await manager.closeAll();
});

it('work view: unauthorized roots are refused; KIMONO_WORK_ROOTS allows a plain copy', async () => {
  const { base, root, knowledge } = await repository();
  const manager = snapshotsFor(knowledge);
  const stranger = path.join(base, 'stranger');
  await mkdir(path.join(stranger, 'src'), { recursive: true });
  await writeFile(path.join(stranger, 'src/shared.ts'), 'export const shared = "copied";\n');
  await expect(manager.begin(undefined, undefined, false, stranger)).rejects.toThrow(/neither a Git worktree/);
  await expect(manager.begin(undefined, undefined, false, root)).rejects.toThrow(/ROOT itself/);
  await expect(manager.begin(undefined, undefined, false, 'relative')).rejects.toThrow(/absolute/);
  await expect(manager.begin(undefined, 'alice', false, stranger)).rejects.toThrow(/cannot be combined/);
  vi.stubEnv('KIMONO_WORK_ROOTS', base);
  const view = await manager.begin(undefined, undefined, false, stranger);
  expect(await hits(manager, String(view.snapshotId), 'copied')).toContain('src/shared.ts');
  await manager.closeAll();
});

it('a worktree of the same repository given as clientRoot is a replica, not same-root', async () => {
  const { root, worktree } = await repository();
  const one = await worktree('task-one');
  expect(await detectSyncMode({ root, transport: 'stdio', clientRoot: one })).toMatchObject({ mode: 'replica', verified: true });
  expect(await detectSyncMode({ root, transport: 'stdio', clientRoot: root })).toMatchObject({ mode: 'same-root' });
});

it('eight parallel tasks and their readers: no snapshot failure; a changed worktree gives a new view', async () => {
  vi.stubEnv('KIMONO_SNAPSHOT_SCOPE', 'prompt');
  const { knowledge, worktree } = await repository();
  const manager = snapshotsFor(knowledge);
  const trees = await Promise.all(Array.from({ length: 8 }, (_, index) => worktree(`t${index}`)));
  await Promise.all(trees.map((tree, index) => writeFile(path.join(tree, 'src/own.ts'), `export const marker${index}x = ${index};\n`)));
  // Each task holds its view, plus a coordinator and a reviewer reading ROOT under their own principals.
  const views = await Promise.all(trees.map(tree => manager.begin(undefined, undefined, false, tree)));
  const readers = await Promise.all(['coordinator', 'reviewer'].map(user => withPrincipal(user, () => manager.begin())));
  for (const [index, view] of views.entries()) {
    expect(await hits(manager, String(view.snapshotId), `marker${index}x`)).toContain('src/own.ts');
    expect(await hits(manager, String(view.snapshotId), `marker${(index + 1) % 8}x`)).toEqual([]);
  }
  expect(new Set(views.map(view => view.snapshotId)).size).toBe(8);
  // Same tree unchanged: reused; edited: a new capture that sees the edit.
  expect(await manager.begin(undefined, undefined, false, trees[0])).toMatchObject({ reused: true, snapshotId: views[0].snapshotId });
  await writeFile(path.join(trees[0], 'src/own.ts'), 'export const lateedit = 0;\n');
  const changed = await manager.begin(undefined, undefined, false, trees[0]);
  expect(changed).toMatchObject({ reused: false });
  expect(await hits(manager, String(changed.snapshotId), 'lateedit')).toContain('src/own.ts');
  expect(readers).toHaveLength(2);
  await manager.closeAll();
}, 60_000);
