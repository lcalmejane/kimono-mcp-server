// Work sessions: no agent loses another one's work, nothing leaves the worktree, a read gives what is on disk.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { corpusConfig } from '../src/corpus-config.js';
import { AikidoKnowledgeBase } from '../src/knowledge.js';
import { withPrincipal } from '../src/principal.js';
import { createAikidoMcpServer } from '../src/server.js';
import { snapshotsFor } from '../src/snapshots.js';

const directories: string[] = [];
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of closers.splice(0).reverse()) await close().catch(() => undefined);
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true, maxRetries: 5 })));
});
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { stdio: 'pipe' }).toString();
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const lines = (count: number) => Array.from({ length: count }, (_, i) => `export const line${i} = ${i};\n`).join('');

type Written = { written: { path: string; sha256: string | null }[]; conflicts: { path: string; error: string; current?: null }[] };

async function project(files: Record<string, string | Buffer> = {}, options: { folder?: string; repositories?: { path: string }[] } = {}) {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'kimono-integrity-')));
  directories.push(base);
  const repository = path.join(base, 'root');
  for (const [file, content] of Object.entries({ 'src/shared.ts': 'export const shared = "alpha";\n', ...files })) {
    await mkdir(path.dirname(path.join(repository, file)), { recursive: true });
    await writeFile(path.join(repository, file), content);
  }
  git(base, 'init', '-q', '-b', 'main', repository);
  git(repository, 'add', '-A');
  git(repository, 'commit', '-qm', 'init');
  const root = path.join(repository, options.folder ?? '');
  const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'rag', ...(options.repositories ? { repositories: options.repositories } : {}) }));
  directories.push(knowledge.searchIndex.directory);
  await knowledge.initialize();
  const manager = snapshotsFor(knowledge);
  closers.push(() => manager.closeAll());
  const worktree = (name: string) => { git(repository, 'worktree', 'add', '-q', '-b', name, path.join(base, name)); return path.join(base, name, options.folder ?? ''); };
  return { base, repository, root, knowledge, manager, worktree };
}

/** An agent bound to a session, through the MCP tools. */
async function agent(knowledge: AikidoKnowledgeBase, label: string) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = createAikidoMcpServer(knowledge, undefined, { requestMeta: true });
  const client = new Client({ name: 'integrity', version: '1' });
  await server.connect(b); await client.connect(a);
  closers.push(async () => { await client.close(); await server.close(); });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args, _meta: { 'x-kimono-work-session': label } });
    const text = (result.content as { text: string }[])[0].text;
    if (result.isError) throw new Error(text);
    return JSON.parse(text);
  };
  return {
    call,
    read: async (file: string): Promise<{ text: string; sha256?: string }> => {
      const result = await call('aikido_file', { operation: 'read', path: file, full: true });
      return { text: result.content, sha256: result.document.sha256 };
    },
    write: (...changes: unknown[]): Promise<Written> => call('aikido_snapshot', { operation: 'write', changes }),
    search: async (query: string): Promise<string[]> => (await call('aikido_search', { query })).results.map((item: { path: string }) => item.path),
  };
}

async function session(files: Record<string, string | Buffer> = {}, options: { folder?: string; repositories?: { path: string }[] } = {}) {
  const made = await project(files, options);
  const tree = made.worktree('task');
  const begin = (paths?: string[], label = 'task') => made.manager.begin(paths, undefined, false, tree, label);
  const id = String((await begin()).sessionId);
  return { ...made, tree, id, begin, disk: (file: string) => readFile(path.join(tree, file), 'utf8'), one: await agent(made.knowledge, 'task') };
}

it('a file changed or created on disk by another program is read as it is, and never overwritten', async () => {
  const { tree, one, disk } = await session();
  const before = await one.read('src/shared.ts');
  await writeFile(path.join(tree, 'src/shared.ts'), 'export const shared = "editor";\n');
  const refused = await one.write({ path: 'src/shared.ts', content: 'export const shared = "agent";\n', base: before.sha256 });
  expect(refused.written).toEqual([]);
  expect(refused.conflicts).toEqual([{ path: 'src/shared.ts', error: expect.stringMatching(/changed since .* read it again/) }]);
  const again = await one.read('src/shared.ts');
  expect(again.text).toBe('export const shared = "editor";\n');
  expect(await one.search('"editor"')).toEqual(['src/shared.ts']);
  expect((await one.write({ path: 'src/shared.ts', content: 'export const shared = "both";\n', base: again.sha256 })).conflicts).toEqual([]);
  expect(await disk('src/shared.ts')).toContain('both');

  // No conflict needed: the read itself notices the change, a new file and a deletion.
  await writeFile(path.join(tree, 'src/shared.ts'), 'export const shared = "again";\n');
  await writeFile(path.join(tree, 'src/plan.ts'), 'export const plan = 1;\n');
  expect((await one.read('src/shared.ts')).text).toContain('again');
  expect((await one.read('src/plan.ts')).text).toContain('plan = 1');
  await writeFile(path.join(tree, 'src/plan.ts'), 'export const plan = 2;\n');
  const ranges = await one.call('aikido_file', { operation: 'ranges', ranges: [{ path: 'src/shared.ts', startLine: 1 }, { path: 'src/plan.ts', startLine: 1 }] });
  expect(ranges.passages[1].content).toContain('plan = 2');
  expect(ranges.sha256['src/plan.ts']).toBe(sha('export const plan = 2;\n'));
  await writeFile(path.join(tree, 'src/plan.ts'), 'export const plan = 3;\n');
  const general = await one.call('aikido', { operation: 'read', id: 'src/plan.ts', full: true });
  expect([general.content, general.document.sha256]).toEqual(['export const plan = 3;\n', sha('export const plan = 3;\n')]);
  await rm(path.join(tree, 'src/plan.ts'));
  await expect(one.read('src/plan.ts')).rejects.toThrow(/not found/);
  expect((await one.write({ path: 'src/plan.ts', content: 'x', base: sha('export const plan = 3;\n') })).conflicts)
    .toEqual([{ path: 'src/plan.ts', current: null, error: expect.stringMatching(/does not exist/) }]);
});

it('files that Git reports as unchanged are compared once they were asked for: line endings, assume-unchanged', async () => {
  const { repository, tree, one } = await session({ '.gitattributes': '*.win text eol=lf\nsrc/win.ts text\n', 'src/win.ts': 'export const a = 1;\nexport const b = 2;\n' });
  // Same commit, other bytes: ROOT holds CRLF, the worktree LF.
  await writeFile(path.join(repository, 'src/win.ts'), 'export const a = 1;\r\nexport const b = 2;\r\n');
  git(repository, 'add', '--renormalize', '.');
  expect(git(repository, 'diff', '--name-only', 'HEAD')).toBe('');
  const read = await one.read('src/win.ts');
  expect(read.text).toBe('export const a = 1;\nexport const b = 2;\n');
  expect((await one.write({ path: 'src/win.ts', content: 'export const a = 3;\n', base: read.sha256 })).conflicts).toEqual([]);
  git(tree, 'update-index', '--assume-unchanged', 'src/shared.ts');
  await writeFile(path.join(tree, 'src/shared.ts'), 'export const shared = "hidden from Git";\n');
  expect((await one.read('src/shared.ts')).text).toContain('hidden from Git');
});

it('a read of an unchanged, ignored or refused file keeps the capture', async () => {
  const { manager, tree, one } = await session({ '.gitignore': 'local.ts\n', 'docs/logo.svgz': 'x' });
  await mkdir(path.join(tree, 'secrets'));
  await writeFile(path.join(tree, 'local.ts'), 'export const local = 1;\n');
  await writeFile(path.join(tree, 'secrets/prod.json'), '{}');
  await symlink(path.join(tree, 'src'), path.join(tree, 'alias'));
  const captures = vi.spyOn(manager as any, 'capture');
  await one.read('src/shared.ts');
  await one.read('docs/logo.svgz');
  for (const file of ['local.ts', 'secrets/prod.json', 'alias/shared.ts', 'src/none.ts', '../root/src/shared.ts', '/etc/hosts'])
    await expect(one.read(file)).rejects.toThrow(/not found/);
  expect(captures).not.toHaveBeenCalled();
});

it('a write that lands during a capture is seen by the next read', async () => {
  const { manager, id, one } = await session();
  await one.write({ path: 'src/first.ts', content: 'export const first = 1;\n' });
  const capture = (manager as any).capture.bind(manager);
  let late = true;
  vi.spyOn(manager as any, 'capture').mockImplementation(async (...args: unknown[]) => {
    const made = await capture(...args);
    if (late) { late = false; await manager.write(id, [{ path: 'src/late.ts', content: 'export const late = 1;\n' }]); }
    return made;
  });
  expect(await one.search('first')).toEqual(['src/first.ts']);
  expect(await one.search('late')).toEqual(['src/late.ts']);
});

it('a write that lands while another session opens is seen by that session', async () => {
  const { manager, knowledge, id, begin } = await session();
  const capture = (manager as any).capture.bind(manager);
  vi.spyOn(manager as any, 'capture').mockImplementationOnce(async (...args: unknown[]) => {
    const made = await capture(...args);
    await manager.write(id, [{ path: 'src/late.ts', content: 'export const late = 1;\n' }]);
    return made;
  });
  await begin(undefined, 'other');
  expect(await (await agent(knowledge, 'other')).search('late')).toEqual(['src/late.ts']);
});

it('a failed capture is taken again', async () => {
  const { manager, one } = await session();
  await one.write({ path: 'src/first.ts', content: 'export const first = 1;\n' });
  vi.spyOn(manager as any, 'capture').mockRejectedValueOnce(new Error('disk full'));
  await expect(one.search('first')).rejects.toThrow(/disk full/);
  expect(await one.search('first')).toEqual(['src/first.ts']);
});

it('a batch is checked whole before the first write, then each file is reported on its own', async () => {
  const { tree, one, disk } = await session({ 'src/b.ts': 'export const b = 1;\n' });
  const { sha256 } = await one.read('src/b.ts');
  const change = { path: 'src/b.ts', content: 'export const b = 2;\n', base: sha256 };
  for (const wrong of [null, 'x', {}, { path: 'a.ts' }, { path: 'a.ts', content: 3 }, { path: 'a.ts', content: 'x', base: 5 }, { path: '../a.ts', content: 'x' }, { path: '.', content: 'x' }])
    await expect(one.write(change, wrong)).rejects.toThrow(/change/);
  expect(await disk('src/b.ts')).toContain('b = 1');

  const result = await one.write({ path: 'src', content: 'x' }, { path: 'src/b.ts/child.ts', content: 'x' }, change, { path: 'src/c.ts', content: 'export const c = 1;\n' });
  expect(result.written.map(item => item.path)).toEqual(['src/b.ts', 'src/c.ts']);
  expect(result.conflicts).toEqual([{ path: 'src', error: expect.stringMatching(/EISDIR/) }, { path: 'src/b.ts/child.ts', error: expect.any(String) }]);
  expect((await one.read('src/b.ts')).text).toContain('b = 2');
  expect((await stat(path.join(tree, 'src'))).isDirectory()).toBe(true);
});

it('no symbolic link leads a read or a write out of the worktree', async () => {
  const { base, tree, one, manager, begin } = await session();
  const outside = path.join(base, 'outside');
  await mkdir(outside);
  await writeFile(path.join(outside, 'private.ts'), 'export const okapiprivate = 1;\n');
  await symlink(outside, path.join(tree, 'link'));
  await symlink(path.join(outside, 'private.ts'), path.join(tree, 'src/alias.ts'));
  await symlink(path.join(outside, 'nowhere.ts'), path.join(tree, 'src/dangling.ts'));
  await begin();
  expect(await one.search('okapiprivate')).toEqual([]);
  await expect(one.read('src/alias.ts')).rejects.toThrow(/not found/);
  const base64 = sha('export const okapiprivate = 1;\n');
  const result = await one.write({ path: 'link/new.ts', content: 'x' }, { path: 'link/private.ts', content: null, base: base64 },
    { path: 'src/alias.ts', content: 'x', base: base64 }, { path: 'src/dangling.ts', content: 'x' });
  expect(result.written).toEqual([]);
  expect(result.conflicts.map(item => item.error)).toEqual(Array(4).fill(expect.stringMatching(/symbolic link/)));
  expect(await readdir(outside)).toEqual(['private.ts']);
  expect(await readFile(path.join(outside, 'private.ts'), 'utf8')).toContain('okapiprivate');
  await manager.closeAll();
});

it('two servers on one worktree never lose an edit', async () => {
  const { repository, tree, base } = await session({ 'src/count.json': '0' });
  const script = path.join(base, 'writer.mjs');
  await writeFile(script, `
    import { createHash } from 'node:crypto';
    import { readFile } from 'node:fs/promises';
    const [source, root, tree] = process.argv.slice(2);
    const { AikidoKnowledgeBase } = await import(source + '/knowledge.ts');
    const { corpusConfig } = await import(source + '/corpus-config.ts');
    const { snapshotsFor } = await import(source + '/snapshots.ts');
    const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'rag' }));
    await knowledge.initialize();
    const manager = snapshotsFor(knowledge);
    const { snapshotId } = await manager.begin(undefined, undefined, false, tree, 'writer');
    process.stdout.write('ready'); await new Promise(resolve => process.stdin.once('data', resolve));
    for (let done = 0; done < 60;) {
      const text = await readFile(tree + '/src/count.json', 'utf8');
      const result = await manager.write(snapshotId, [{ path: 'src/count.json', content: String(Number(text) + 1), base: createHash('sha256').update(text).digest('hex') }]);
      done += result.written.length;
    }
    process.exit(0);
  `);
  const writers = ['one', 'two'].map(name => {
    const child = spawn(process.execPath, ['--import', 'tsx', script, path.resolve('src'), repository, tree],
      { env: { ...process.env, KIMONO_CACHE_DIR: path.join(base, `cache-${name}`) }, stdio: ['pipe', 'pipe', 'inherit'] });
    return { child, ready: new Promise(resolve => child.stdout.once('data', resolve)), ended: new Promise(resolve => child.once('exit', resolve)) };
  });
  await Promise.all(writers.map(writer => writer.ready));
  for (const { child } of writers) child.stdin.write('go');
  expect(await Promise.all(writers.map(writer => writer.ended))).toEqual([0, 0]);
  expect(await readFile(path.join(tree, 'src/count.json'), 'utf8')).toBe('120');
}, 90_000);

it('the lock of a killed server is taken over, the one of a live server is waited for', async () => {
  const { tree, one } = await session();
  const lock = path.join(git(tree, 'rev-parse', '--absolute-git-dir').trim(), 'kimono-write.lock');
  const gone = spawn(process.execPath, ['-e', '']);
  await new Promise(resolve => gone.once('exit', resolve));
  await writeFile(lock, JSON.stringify({ pid: gone.pid, host: hostname() }));
  expect((await one.write({ path: 'src/one.ts', content: '1' })).written).toHaveLength(1);

  // Another host (a container): its processes cannot be asked, an unattended lock is recognised by its age.
  await writeFile(lock, JSON.stringify({ pid: 1, host: 'another-host' }));
  await utimes(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  expect((await one.write({ path: 'src/two.ts', content: '2' })).written).toHaveLength(1);

  await writeFile(lock, JSON.stringify({ pid: process.ppid, host: hostname() }));
  let landed = false;
  const waiting = one.write({ path: 'src/three.ts', content: '3' }).then(result => { landed = true; return result; });
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(landed).toBe(false);
  await rm(lock);
  expect((await waiting).written).toHaveLength(1);
  await expect(stat(lock)).rejects.toThrow(/ENOENT/);
});

it('an edit replaces the file in one step and keeps its mode and its name; a temporary file is never committed', async () => {
  const { manager, tree, id, one } = await session({ 'src/Run.sh': '#!/bin/sh\n' });
  await chmod(path.join(tree, 'src/Run.sh'), 0o755);
  const insensitive = await stat(path.join(tree, 'src/run.sh')).then(() => true, () => false);
  const name = insensitive ? 'src/run.sh' : 'src/Run.sh';
  expect(await one.write({ path: name, content: '#!/bin/sh\necho\n', base: sha('#!/bin/sh\n') })).toMatchObject({ written: [{ path: 'src/Run.sh' }], conflicts: [] });
  expect((await stat(path.join(tree, 'src/Run.sh'))).mode & 0o777).toBe(0o755);
  expect((await readdir(path.join(tree, 'src'))).sort()).toEqual(['Run.sh', 'shared.ts']);
  await writeFile(path.join(tree, 'src/.kimono-left-by-a-crash.tmp'), 'half');
  await manager.checkpoint(id, 'agent', 'step');
  expect(git(tree, 'show', '--name-only', '--format=')).toBe('src/Run.sh\n');
  await chmod(path.join(tree, 'src/shared.ts'), 0o444);
  if (process.getuid?.() !== 0) expect((await one.write({ path: 'src/shared.ts', content: 'x', base: sha('export const shared = "alpha";\n') })).conflicts[0]!.error).toMatch(/EACCES/);
});

it('sessions on one worktree share their writes, whatever their label and paths', async () => {
  const { manager, knowledge, begin, id, one } = await session({ 'docs/a.md': '# first\n' });
  await begin(undefined, 'other');
  const other = await agent(knowledge, 'other');
  const narrow = String((await begin(['docs'])).sessionId);
  expect(narrow).not.toBe(id);
  for (const each of [one, other]) expect(await each.search('first')).toEqual(['docs/a.md']);
  await manager.write(narrow, [{ path: 'docs/a.md', content: '# second\n', base: sha('# first\n') }]);
  expect(await other.search('second')).toEqual(['docs/a.md']);
  expect(await manager.withSnapshot(id, async snapshot => (await snapshot.knowledge.search('second')).map(item => item.path))).toEqual(['docs/a.md']);

  // One queue for both: the second edit of the same base is refused.
  const base = sha('export const shared = "alpha";\n');
  const second = String((manager.status() as any).sessions.find((item: any) => item.label === 'other').sessionId);
  const results = await Promise.all([id, second].map((target, index) => manager.write(target, [{ path: 'src/shared.ts', content: `// ${index}\n`, base }])));
  expect(results.map(result => (result.written as unknown[]).length)).toEqual([1, 0]);
});

it('a renamed file is gone under its old name, in the worktree and in ROOT', async () => {
  const { manager, repository, tree, id, one, begin } = await session({ 'src/old.ts': lines(30), 'src/kept.ts': lines(40).replaceAll('line', 'kept') });
  const { sha256 } = await one.read('src/old.ts');
  await one.write({ path: 'src/new.ts', content: lines(30) }, { path: 'src/old.ts', content: null, base: sha256 });
  await manager.checkpoint(id, 'agent', 'rename');
  await one.write({ path: 'src/next.ts', content: 'export const next = 1;\n' });
  expect(await one.search('line7 ')).toEqual(['src/new.ts']);
  await expect(one.read('src/old.ts')).rejects.toThrow(/not found/);
  git(repository, 'mv', 'src/kept.ts', 'src/moved.ts');
  await begin();
  expect(await one.search('kept7 ')).toEqual(['src/kept.ts']);
  await rename(path.join(tree, 'src/kept.ts'), path.join(tree, 'src/again.ts'));
  git(tree, 'add', '-A');
  expect((await manager.close(id)).uncommitted).toEqual(expect.arrayContaining(['src/again.ts', 'src/kept.ts', 'src/next.ts']));
});

it('ROOT in a folder of its repository: edits are read back, and the work root is that folder in another worktree', async () => {
  const { repository, root, base, tree, manager, one } = await session({ 'pkg/src/a.ts': 'export const a = "root";\n' }, { folder: 'pkg' });
  const { sha256 } = await one.read('src/a.ts');
  await one.write({ path: 'src/a.ts', content: 'export const a = "agent";\n', base: sha256 });
  expect(await one.search('"agent"')).toEqual(['src/a.ts']);
  expect(tree).toBe(path.join(base, 'task/pkg'));
  await expect(manager.begin(undefined, undefined, false, path.join(base, 'task'), 'top')).rejects.toThrow(/task\/pkg/);
  await expect(manager.begin(undefined, undefined, false, path.join(root, 'src'), 'inside')).rejects.toThrow(/worktree of ROOT/);
  await expect(manager.begin(undefined, undefined, false, repository, 'above')).rejects.toThrow(/worktree of ROOT/);
});

it('a nested repository with its own worktree is read there, and from ROOT when the task has none', async () => {
  const made = await project({ '.gitignore': 'nested/\nabsent/\n', 'nested/n.ts': 'export const n = "root";\n', 'absent/m.ts': 'export const m = "root";\n' },
    { repositories: [{ path: 'nested' }, { path: 'absent' }] });
  for (const name of ['nested', 'absent']) {
    git(made.base, 'init', '-q', '-b', 'main', path.join(made.repository, name));
    git(path.join(made.repository, name), 'add', '-A'); git(path.join(made.repository, name), 'commit', '-qm', 'init');
  }
  const tree = made.worktree('task');
  git(path.join(made.repository, 'nested'), 'worktree', 'add', '-q', '-b', 'task', path.join(tree, 'nested'));
  await made.manager.begin(undefined, undefined, false, tree, 'task');
  const one = await agent(made.knowledge, 'task');
  await one.write({ path: 'nested/n.ts', content: 'export const n = "agent";\n', base: sha('export const n = "root";\n') }, { path: 'nested/new.ts', content: 'export const wombat = 1;\n' });
  expect(await one.search('"agent"')).toEqual(['nested/n.ts']);
  expect(await one.search('wombat')).toEqual(['nested/new.ts']);
  const captures = vi.spyOn(made.manager as any, 'capture');
  expect((await one.read('absent/m.ts')).text).toContain('root');
  expect(captures).not.toHaveBeenCalled();
});

it('Git internals and secrets are refused under any spelling the disk may accept', async () => {
  const { tree, one } = await session();
  const pointer = await readFile(path.join(tree, '.git'), 'utf8');
  for (const file of ['.git', '.GIT', '.Git/config', 'a/.git./x', '.git /x', '.env', '.ENV', '.Env.Local', '.env.', 'a/.ENV ', '...', '../x', 'a/../../x', '..\\x', '/etc/x'])
    await expect(one.write({ path: file, content: 'x' }), file).rejects.toThrow(/change path/);
  expect(await readFile(path.join(tree, '.git'), 'utf8')).toBe(pointer);
  expect((await one.write({ path: '.env.example', content: 'KEY=\n' })).written).toHaveLength(1);
});

it('an edit keeps the encoding and the byte order mark of the file, or is refused', async () => {
  const utf16 = (text: string, big = false) => { const bytes = Buffer.from(`\ufeff${text}`, 'utf16le'); return big ? bytes.swap16() : bytes; };
  const files = {
    'src/latin.cbl': Buffer.from('      * r\xe9sum\xe9 \x80\n', 'latin1'),
    'src/le.ts': utf16('export const caf\u00e9 = 1;\n'),
    'src/be.ts': utf16('export const caf\u00e9 = 1;\n', true),
    'src/bom.ts': '\ufeffexport const bom = 1;\n',
    'src/crlf.ts': Buffer.from('a\r\nb\r\n'),
  };
  const { tree, one } = await session({ '.gitattributes': '* -text\n', ...files });
  const bytes = (file: string) => readFile(path.join(tree, file));
  const edit = async (file: string, change: (text: string) => string) => {
    const { text, sha256 } = await one.read(file);
    const result = await one.write({ path: file, content: change(text), base: sha256 });
    // The fingerprint returned is the one of the next read.
    if (result.written.length) expect((await one.read(file)).sha256).toBe(result.written[0]!.sha256);
    return result;
  };
  for (const [file, original] of Object.entries(files)) {
    expect((await edit(file, text => `${text}z\n`)).conflicts, file).toEqual([]);
    const added = file.includes('le.ts') ? Buffer.from('z\n', 'utf16le') : file.includes('be.ts') ? Buffer.from('z\n', 'utf16le').swap16() : Buffer.from('z\n');
    expect(await bytes(file), file).toEqual(Buffer.concat([Buffer.from(original), added]));
  }
  // An agent that does not send the invisible mark back does not remove it.
  await edit('src/bom.ts', () => 'export const bom = 2;\n');
  expect((await bytes('src/bom.ts')).subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));

  const kept = await bytes('src/latin.cbl');
  for (const text of ['      * \u2192\n', '      * \u00c3\u00a9\n']) {
    const refused = await edit('src/latin.cbl', () => text);
    expect(refused).toEqual({ ...refused, written: [], conflicts: [{ path: 'src/latin.cbl', error: expect.stringMatching(/Windows-1252/) }] });
  }
  expect((await one.write({ path: 'src/half.ts', content: '\ud800' })).conflicts[0]!.error).toMatch(/UTF-8/);
  expect(await bytes('src/latin.cbl')).toEqual(kept);
});

it('a label open on two worktrees asks for snapshotId; other paths of one worktree do not', async () => {
  const { manager, worktree, begin, id, one, tree } = await session();
  await begin(['src']);
  expect((await one.write({ path: 'src/one.ts', content: '1' })).written).toHaveLength(1);
  const second = worktree('second');
  await manager.begin(undefined, undefined, false, second, 'task');
  await expect(one.write({ path: 'src/two.ts', content: '2' })).rejects.toThrow(/snapshotId/);
  await expect(one.read('src/shared.ts')).rejects.toThrow(/snapshotId/);
  expect((await one.call('aikido_snapshot', { operation: 'write', snapshotId: id, changes: [{ path: 'src/two.ts', content: '2' }] })).written).toHaveLength(1);
  expect(await readdir(path.join(tree, 'src'))).toContain('two.ts');
  expect(await readdir(path.join(second, 'src'))).toEqual(['shared.ts']);
});

it('a session closed during a capture leaves none behind', async () => {
  const { manager, id, one } = await session();
  await one.write({ path: 'src/first.ts', content: '1' });
  const capture = (manager as any).capture.bind(manager);
  vi.spyOn(manager as any, 'capture').mockImplementationOnce(async (...args: unknown[]) => {
    const made = await capture(...args);
    await manager.close(id);
    return made;
  });
  await expect(one.search('first')).rejects.toThrow(/closed/);
  expect((manager as any).snapshots.size).toBe(0);
});

it('the raw capture of a session belongs to its owner', async () => {
  const { manager, tree } = await session();
  const { capture } = await withPrincipal('alice', () => manager.begin(undefined, undefined, false, tree, 'alice-task'));
  const read = () => manager.withSnapshot(String(capture), async snapshot => (await snapshot.knowledge.read('src/shared.ts')).content);
  expect(await withPrincipal('alice', read)).toContain('alpha');
  for (const refused of [read, () => manager.end(String(capture))]) await expect(withPrincipal('bob', async () => refused())).rejects.toThrow(/403/);
  expect(await withPrincipal('alice', read)).toContain('alpha');
});

it('a copy without Git shows the new files of the session', async () => {
  const { base, manager, knowledge } = await project();
  const copy = path.join(base, 'copies/one');
  await mkdir(path.join(copy, 'src'), { recursive: true });
  await writeFile(path.join(copy, 'src/shared.ts'), 'export const shared = "copy";\n');
  vi.stubEnv('KIMONO_WORK_ROOTS', path.join(base, 'copies'));
  await manager.begin(undefined, undefined, false, copy, 'task');
  const one = await agent(knowledge, 'task');
  await one.write({ path: 'src/new.ts', content: 'export const wombat = 1;\n' });
  expect(await one.search('wombat')).toEqual(['src/new.ts']);
});
