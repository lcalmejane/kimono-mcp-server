// Pilotage PIL-43: one Kimono work session per orchestrated task. Every sub-agent shares the same id and sees the
// others' writes; writes are serialized with optimistic per-file checks (no overwrite); checkpoints commit complete
// steps; the session closes with its last holder; Kimono writes are faster than the local Git route they replace.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { AikidoKnowledgeBase } from '../src/knowledge.js';
import { corpusConfig } from '../src/corpus-config.js';
import { snapshotsFor } from '../src/snapshots.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true, maxRetries: 5 })));
});
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString();
const commit = (cwd: string, message: string) => git(cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', message);
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

async function project() {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'kimono-session-')));
  directories.push(base);
  const root = path.join(base, 'root');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src/shared.ts'), 'export const shared = "alpha";\n');
  git(base, 'init', '-q', root);
  git(root, 'add', '.'); commit(root, 'init');
  const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'rag' }));
  directories.push(knowledge.searchIndex.directory);
  await knowledge.initialize();
  const worktree = (name: string) => { const directory = path.join(base, name); git(root, 'worktree', 'add', '-q', '-b', name, directory); return directory; };
  return { base, root, knowledge, manager: snapshotsFor(knowledge), worktree };
}
const hits = (manager: ReturnType<typeof snapshotsFor>, id: string, query: string) =>
  manager.withSnapshot(id, async snapshot => (await snapshot.knowledge.search(query)).map(match => match.path));

it('all sub-agents of a task share one id and see each other writes; other tasks do not', async () => {
  const { manager, worktree } = await project();
  const tree = worktree('task-a'), other = worktree('task-b');
  const coordinator = await manager.begin(undefined, undefined, false, tree, 'task-a');
  const delegate = await manager.begin(undefined, undefined, false, tree, 'task-a');
  expect(delegate).toMatchObject({ snapshotId: coordinator.snapshotId, joined: true, holders: 2 });
  const id = String(coordinator.snapshotId);
  const elsewhere = String((await manager.begin(undefined, undefined, false, other, 'task-b')).snapshotId);
  expect(elsewhere).not.toBe(id);
  expect(await manager.write(id, [{ path: 'src/feature.ts', content: 'export const okapifeature = 1;\n', base: null }]))
    .toMatchObject({ written: [{ path: 'src/feature.ts' }], conflicts: [] });
  expect(await hits(manager, id, 'okapifeature')).toContain('src/feature.ts');
  expect(await readFile(path.join(tree, 'src/feature.ts'), 'utf8')).toContain('okapifeature');
  expect(await hits(manager, elsewhere, 'okapifeature')).toEqual([]);
  // A local edit made without Kimono (fallback route) is recovered at the next join.
  await writeFile(path.join(tree, 'src/local.ts'), 'export const lemurlocal = 1;\n');
  expect((await manager.begin(undefined, undefined, false, tree, 'task-a')).snapshotId).toBe(id);
  expect(await hits(manager, id, 'lemurlocal')).toContain('src/local.ts');
  // Closed with the last holder, never before.
  for (let holder = 3; holder > 1; holder--) expect(await manager.end(id)).toMatchObject({ retained: true, holders: holder - 1 });
  expect(await manager.end(id)).toMatchObject({ closed: true });
  await expect(hits(manager, id, 'okapifeature')).rejects.toThrow(/unknown/);
  await manager.closeAll();
});

it('concurrent writers on one worktree: per-file optimistic check, no overwrite, nothing lost', async () => {
  const { manager, worktree } = await project();
  const tree = worktree('task-c');
  const id = String((await manager.begin(undefined, undefined, false, tree, 'task-c')).snapshotId);
  const original = sha('export const shared = "alpha";\n');
  const [one, two] = await Promise.all(['beta', 'gamma'].map(value =>
    manager.write(id, [{ path: 'src/shared.ts', content: `export const shared = "${value}";\n`, base: original }])));
  expect([one.conflicts, two.conflicts].map(list => (list as unknown[]).length).sort()).toEqual([0, 1]);
  const kept = await readFile(path.join(tree, 'src/shared.ts'), 'utf8');
  expect(['beta', 'gamma'].filter(value => kept.includes(value))).toHaveLength(1);
  // Twenty agents writing distinct files at once: all land.
  await Promise.all(Array.from({ length: 20 }, (_, index) =>
    manager.write(id, [{ path: `src/agent${index}.ts`, content: `export const a${index} = ${index};\n`, base: null }])));
  expect(git(tree, 'status', '--porcelain').split('\n').filter(line => line.includes('agent'))).toHaveLength(20);
  // Each complete step is committed under the agent name; a step without change makes no commit.
  expect(await manager.checkpoint(id, 'reviewer', 'reviewer: twenty files')).toMatchObject({ commit: expect.stringMatching(/^[0-9a-f]{40}$/) });
  expect(git(tree, 'log', '-1', '--format=%an|%s').trim()).toBe('reviewer|reviewer: twenty files');
  expect(await manager.checkpoint(id, 'reviewer', 'nothing')).toMatchObject({ commit: null });
  for (const bad of ['.git/config', '../escape.ts', '/abs.ts', 'config/.env']) {
    await expect(manager.write(id, [{ path: bad, content: 'x' }])).rejects.toThrow(/refused|relative/);
  }
  await manager.closeAll();
});

it('an existing file is never overwritten or deleted without its fingerprint; a new file needs none', async () => {
  const { manager, worktree } = await project();
  const tree = worktree('task-base');
  const id = String((await manager.begin(undefined, undefined, false, tree, 'task-base')).snapshotId);
  const shared = path.join(tree, 'src/shared.ts');
  const before = await readFile(shared, 'utf8');
  // One batch: the unchecked changes are refused, the others land.
  const result = await manager.write(id, [
    { path: 'src/shared.ts', content: 'export const shared = "lost";\n' },
    { path: 'src/new.ts', content: 'export const fresh = 1;\n' },
    { path: './src/new.ts', content: 'export const fresh = 2;\n' },
  ]) as { written: { path: string }[]; conflicts: { path: string; error?: string; current?: string }[] };
  expect(result.written.map(item => item.path)).toEqual(['src/new.ts']);
  expect(result.conflicts.map(item => item.path)).toEqual(['src/shared.ts', 'src/new.ts']);
  for (const conflict of result.conflicts) {
    expect(conflict.error).toMatch(/base is required/);
    expect(conflict).not.toHaveProperty('current');
  }
  expect(await manager.write(id, [{ path: 'src/shared.ts', content: null }])).toMatchObject({ written: [], conflicts: [{ path: 'src/shared.ts' }] });
  expect(await readFile(shared, 'utf8')).toBe(before);
  expect(await readFile(path.join(tree, 'src/new.ts'), 'utf8')).toContain('fresh = 1');
  expect(await manager.write(id, [{ path: 'src/shared.ts', content: null, base: sha(before) }])).toMatchObject({ written: [{ path: 'src/shared.ts', sha256: null }], conflicts: [] });
  // A path that cannot be read is an error, never taken for a new file.
  expect(await manager.write(id, [{ path: 'src', content: 'x' }])).toMatchObject({ written: [], conflicts: [{ path: 'src', error: expect.stringMatching(/EISDIR/) }] });
  await manager.closeAll();
});

it('Kimono session writes are faster than the local Git route for the same concurrent work', async () => {
  const { root, manager, worktree } = await project();
  const agents = 4, edits = 10;
  const content = (agent: number, edit: number) => `export const v${agent}_${edit} = ${edit};\n`;

  // Kimono: one shared worktree, every agent writes through the session, one checkpoint per agent.
  const tree = worktree('task-k');
  const id = String((await manager.begin(undefined, undefined, false, tree, 'task-k')).snapshotId);
  let started = performance.now();
  await Promise.all(Array.from({ length: agents }, async (_, agent) => {
    for (let edit = 0; edit < edits; edit++) {
      await manager.write(id, [{ path: `src/k${agent}.ts`, content: content(agent, edit), base: edit ? sha(content(agent, edit - 1)) : null }]);
    }
    await manager.checkpoint(id, `agent${agent}`, `agent${agent}: done`);
  }));
  const kimono = performance.now() - started;

  // Local Git: one worktree per agent, a commit per edit to share it, then a three-way merge per agent.
  started = performance.now();
  const trees = Array.from({ length: agents }, (_, agent) => worktree(`git-${agent}`));
  for (const [agent, directory] of trees.entries()) {
    for (let edit = 0; edit < edits; edit++) {
      await writeFile(path.join(directory, `src/g${agent}.ts`), content(agent, edit));
      git(directory, 'add', '-A'); commit(directory, `agent${agent} edit ${edit}`);
    }
  }
  git(root, 'checkout', '-q', '-b', 'integration');
  for (let agent = 0; agent < agents; agent++) git(root, '-c', 'user.email=t@t', '-c', 'user.name=t', 'merge', '-q', '--no-edit', `git-${agent}`);
  const local = performance.now() - started;

  console.info(`PIL-43 ${agents}x${edits} edits: kimono ${kimono.toFixed(0)} ms, local git ${local.toFixed(0)} ms`);
  // A checkpoint commits the whole shared worktree: the first finisher may carry the others' work, nothing is lost.
  expect(git(tree, 'log', '--format=%an').split('\n').filter(name => name.startsWith('agent')).length).toBeGreaterThan(0);
  expect(git(tree, 'status', '--porcelain')).toBe('');
  expect(kimono).toBeLessThan(local);
  await manager.closeAll();
}, 60_000);

it('PIL-33 lease: renewed by use, idle sessions close with their uncommitted files, explicit close, worktree gone, status', async () => {
  const { manager, worktree } = await project();
  process.env.KIMONO_SESSION_IDLE_MS = '1000';
  try {
    const tree = await worktree('lease');
    const id = String((await manager.begin(undefined, undefined, false, tree, 'task-lease')).snapshotId);
    await manager.write(id, [{ path: 'src/left.ts', content: 'export const left = 1;\n' }]);
    let status = manager.status() as any;
    expect(status.sessions.map((s: any) => s.sessionId)).toEqual([id]);
    await new Promise(r => setTimeout(r, 600));
    await manager.write(id, [{ path: 'src/left.ts', content: 'export const left = 2;\n', base: sha('export const left = 1;\n') }]); // renews the lease
    await new Promise(r => setTimeout(r, 600));
    await manager.sweepSessions();
    expect((manager.status() as any).sessions).toHaveLength(1);
    await new Promise(r => setTimeout(r, 1100));
    await manager.sweepSessions();
    status = manager.status() as any;
    expect(status.sessions).toHaveLength(0);
    expect(status.closed.at(-1)).toMatchObject({ sessionId: id, reason: 'idle', uncommitted: ['src/left.ts'] });
    await expect(manager.write(id, [{ path: 'x.ts', content: '' }])).rejects.toThrow();

    const two = String((await manager.begin(undefined, undefined, false, await worktree('closed'), 'task-closed')).snapshotId);
    expect(await manager.close(two)).toMatchObject({ closed: true, uncommitted: [] });
    expect(await manager.close(two)).toMatchObject({ closed: false });
    const four = await worktree('by-label');
    await manager.begin(undefined, undefined, false, four, 'task-label');
    expect(await manager.close(undefined, 'task-label', four)).toMatchObject({ closed: true });

    const goneTree = await worktree('gone');
    const three = String((await manager.begin(undefined, undefined, false, goneTree, 'task-gone')).snapshotId);
    await rm(goneTree, { recursive: true, force: true });
    await manager.sweepSessions();
    expect((manager.status() as any).closed.at(-1)).toMatchObject({ sessionId: three, reason: 'worktree-gone' });
  } finally { delete process.env.KIMONO_SESSION_IDLE_MS; }
});
