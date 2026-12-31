// K0b (plan-kimono-code-graph §4.1): bound work sessions, optional snapshotId, tool profiles, call journal, capabilities.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AikidoKnowledgeBase } from '../src/knowledge.js';
import { corpusConfig } from '../src/corpus-config.js';
import { snapshotsFor, workRootTemplate } from '../src/snapshots.js';
import { withPrincipal } from '../src/principal.js';
import { createAikidoMcpServer, listedTools, startHttpServer } from '../src/server.js';
import { withRequestContext } from '../src/request-context.js';
import { CallJournal } from '../src/call-journal.js';

const directories: string[] = [];
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of closers.splice(0).reverse()) await close().catch(() => undefined);
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true, maxRetries: 5 })));
});
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' }).toString();

async function project() {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'kimono-bound-')));
  directories.push(base);
  const root = path.join(base, 'root');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src/shared.ts'), 'export const shared = "alpha";\n');
  git(base, 'init', '-q', root);
  git(root, 'add', '.');
  git(root, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'rag' }));
  directories.push(knowledge.searchIndex.directory);
  await knowledge.initialize();
  const tree = path.join(base, 'task-1');
  git(root, 'worktree', 'add', '-q', '-b', 'task-1', tree);
  // Only the task worktree holds this marker: a search that finds it ran on the bound session.
  await writeFile(path.join(tree, 'src/task.ts'), 'export const quokkatask = 1;\n');
  return { knowledge, tree };
}

const json = (result: Awaited<ReturnType<Client['callTool']>>) =>
  JSON.parse((result.content as { type: string; text: string }[])[0].text) as Record<string, unknown>;
const message = (result: Awaited<ReturnType<Client['callTool']>>) => (result.content as { text: string }[])[0].text;

async function http(knowledge: AikidoKnowledgeBase) {
  const instance = await startHttpServer(knowledge, { host: '127.0.0.1', port: 0, authToken: 'bound-secret', trustedGitProfileHeader: true });
  closers.push(() => instance.close());
  const url = new URL(`http://127.0.0.1:${instance.port}/mcp`);
  const connect = async (extra: Record<string, string>) => {
    const client = new Client({ name: 'bound-test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: 'Bearer bound-secret', ...extra } } }));
    closers.push(() => client.close());
    return client;
  };
  const initialize = (extra: Record<string, string>) => fetch(url, {
    method: 'POST',
    headers: { authorization: 'Bearer bound-secret', 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extra },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } }),
  });
  return { connect, initialize };
}

it('resolves a call without snapshotId to the bound session and refuses other principals (403) and bad headers (400)', async () => {
  const { knowledge, tree } = await project();
  const { connect, initialize } = await http(knowledge);
  // The host (Core Agent) opens the task session under the user's principal.
  const host = await connect({ 'x-kimono-principal': 'alice' });
  const opened = json(await host.callTool({ name: 'aikido_snapshot', arguments: { operation: 'begin', session: 'task-1', workRoot: tree } }));
  const sessionId = String(opened.sessionId);

  const agent = await connect({ 'x-kimono-principal': 'alice', 'x-kimono-work-session': 'task-1' });
  const found = json(await agent.callTool({ name: 'aikido_search', arguments: { query: 'quokkatask' } }));
  expect(found.snapshotId).toBe(sessionId);
  expect(JSON.stringify(found.searches ?? found.results ?? found)).toContain('src/task.ts');
  const read = json(await agent.callTool({ name: 'aikido_file', arguments: { operation: 'ranges', ranges: [{ path: 'src/task.ts', startLine: 1 }] } }));
  expect(read.snapshotId).toBe(sessionId);
  expect(json(await agent.callTool({ name: 'aikido_structure', arguments: {} })).snapshotId).toBe(sessionId);

  // D-13: another principal naming the same session is refused, at the transport and through begin.
  expect((await initialize({ 'x-kimono-principal': 'bob', 'x-kimono-work-session': 'task-1' })).status).toBe(403);
  const bob = await connect({ 'x-kimono-principal': 'bob' });
  const joined = await bob.callTool({ name: 'aikido_snapshot', arguments: { operation: 'begin', session: 'task-1', workRoot: tree } });
  expect(joined.isError).toBe(true);
  expect(message(joined)).toMatch(/403 Forbidden.*another principal/);
  const used = await bob.callTool({ name: 'aikido_file', arguments: { operation: 'metadata', path: 'src/task.ts', snapshotId: sessionId } });
  expect(message(used)).toMatch(/403 Forbidden/);

  // Invalid header values never reach a tool.
  expect((await initialize({ 'x-kimono-work-session': 'bad label!' })).status).toBe(400);
  expect((await initialize({ 'x-kimono-tools': 'everything' })).status).toBe(400);
  // A label that is not open gives a clear tool error.
  const unknown = await connect({ 'x-kimono-principal': 'alice', 'x-kimono-work-session': 'task-2' });
  expect(message(await unknown.callTool({ name: 'aikido_search', arguments: { query: 'shared' } }))).toMatch(/task-2 is not open/);
}, 60_000);

it('without a principal, a session belongs to the connection identity', async () => {
  const { knowledge, tree } = await project();
  const manager = snapshotsFor(knowledge);
  const opened = await withRequestContext({ connection: 'token-a' }, () => manager.begin(undefined, undefined, false, tree, 'task-1'));
  const id = await withRequestContext({ connection: 'token-a', workSession: 'task-1' },
    () => manager.withResolvedSnapshot(undefined, async (_snapshot, used) => used));
  expect(id).toBe(opened.snapshotId);
  await expect(withRequestContext({ connection: 'token-b', workSession: 'task-1' },
    () => manager.withResolvedSnapshot(undefined, async (_snapshot, used) => used))).rejects.toThrow(/403/);
  await expect(withRequestContext({ connection: 'token-b' }, () => manager.begin(undefined, undefined, false, tree, 'task-1'))).rejects.toThrow(/403/);
});

it('falls back to the caller live snapshot (prompt scope) and reuses it', async () => {
  const { knowledge } = await project();
  const server = createAikidoMcpServer(knowledge);
  const client = new Client({ name: 'implicit', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await client.connect(a);
  closers.push(async () => { await client.close(); await server.close(); });
  const first = json(await client.callTool({ name: 'aikido_search', arguments: { query: 'shared' } }));
  const second = json(await client.callTool({ name: 'aikido_file', arguments: { operation: 'read', path: 'src/shared.ts' } }));
  expect(first.snapshotId).toMatch(/^[0-9a-f-]{36}$/);
  expect(second.snapshotId).toBe(first.snapshotId);
});

it('a session read gives the fingerprint that the next write needs, in one round trip', async () => {
  const { knowledge, tree } = await project();
  await writeFile(path.join(tree, 'src/latin.ts'), Buffer.from('export const caf\u00e9 = 1;\n', 'latin1'));
  const { connect } = await http(knowledge);
  const opener = await connect({});
  const { sessionId } = json(await opener.callTool({ name: 'aikido_snapshot', arguments: { operation: 'begin', session: 'task-1', workRoot: tree } }));
  const [first, second] = [await connect({ 'x-kimono-work-session': 'task-1' }), await connect({ 'x-kimono-work-session': 'task-1' })];
  const call = async (client: Client, name: string, args: Record<string, unknown>) => json(await client.callTool({ name, arguments: args })) as any;
  const write = (client: Client, change: Record<string, unknown>) => call(client, 'aikido_snapshot', { operation: 'write', snapshotId: sessionId, changes: [change] });

  const ranges = await call(first, 'aikido_file', { operation: 'ranges', ranges: [
    { path: 'src/shared.ts', startLine: 1 }, { path: 'src/task.ts', startLine: 1 }, { path: 'src/latin.ts', startLine: 1 }] });
  expect(Object.keys(ranges.sha256)).toEqual(['src/shared.ts', 'src/task.ts', 'src/latin.ts']);
  expect(ranges.passages[2].content).toContain('caf\u00e9');
  const whole = await call(second, 'aikido_file', { operation: 'read', path: 'src/shared.ts', full: true });
  const metadata = await call(second, 'aikido_file', { operation: 'metadata', path: 'src/shared.ts' });
  expect([whole.document.sha256, metadata.sha256]).toEqual([ranges.sha256['src/shared.ts'], ranges.sha256['src/shared.ts']]);

  // The first agent writes; the second, which read before, neither overwrites with nor without its fingerprint.
  expect((await write(first, { path: 'src/shared.ts', content: 'export const shared = "first";\n', base: ranges.sha256['src/shared.ts'] })).conflicts).toEqual([]);
  expect((await write(second, { path: 'src/shared.ts', content: 'lost', base: whole.document.sha256 })).conflicts).toHaveLength(1);
  expect((await write(second, { path: 'src/shared.ts', content: 'lost' })).conflicts[0].error).toMatch(/base is required/);
  const again = await call(second, 'aikido_file', { operation: 'ranges', ranges: [{ path: 'src/shared.ts', startLine: 1 }] });
  expect(again.passages[0].content).toContain('first');
  expect((await write(second, { path: 'src/shared.ts', content: 'export const shared = "second";\n', base: again.sha256['src/shared.ts'] })).conflicts).toEqual([]);
  // The fingerprint is the one of the text read, whatever the encoding of the file.
  expect((await write(first, { path: 'src/latin.ts', content: 'export const cafe = 1;\n', base: ranges.sha256['src/latin.ts'] })).conflicts).toEqual([]);

  // Outside a session nothing can be written: reads keep their former shape.
  const plain = await call(opener, 'aikido_file', { operation: 'ranges', ranges: [{ path: 'src/shared.ts', startLine: 1 }] });
  expect(plain).not.toHaveProperty('sha256');
});

it('stdio reads the work session and tool profile from params._meta (a bridge cannot send headers)', async () => {
  const { knowledge, tree } = await project();
  const server = createAikidoMcpServer(knowledge, undefined, { requestMeta: true });
  const client = new Client({ name: 'stdio-meta', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await client.connect(a);
  closers.push(async () => { await client.close(); await server.close(); });
  const opened = json(await client.callTool({ name: 'aikido_snapshot', arguments: { operation: 'begin', session: 'task-1', workRoot: tree } }));
  const bound = { 'x-kimono-work-session': 'task-1' };
  const found = json(await client.callTool({ name: 'aikido_search', arguments: { query: 'quokkatask' }, _meta: bound }));
  expect(found.snapshotId).toBe(opened.sessionId);
  expect(JSON.stringify(found)).toContain('src/task.ts');
  expect((await client.listTools({ _meta: { 'x-kimono-tools': 'agent' } })).tools.map(tool => tool.name))
    .toEqual(['aikido_snapshot', 'aikido_search', 'aikido_structure', 'aikido_file', 'aikido_graph']);
  expect((await client.listTools()).tools.map(tool => tool.name)).toContain('aikido_root');
  await expect(client.callTool({ name: 'aikido_search', arguments: { query: 'x' }, _meta: { 'x-kimono-work-session': 'bad label!' } }))
    .rejects.toThrow(/Invalid work session/);
  await expect(client.listTools({ _meta: { 'x-kimono-tools': 'all' } })).rejects.toThrow(/Invalid tools/);
  // D-13 still holds: a session opened by another identity is refused.
  await withRequestContext({ connection: 'other' }, () => snapshotsFor(knowledge).begin(undefined, undefined, false, tree, 'task-9'));
  const foreign = await client.callTool({ name: 'aikido_search', arguments: { query: 'x' }, _meta: { 'x-kimono-work-session': 'task-9' } });
  expect(message(foreign)).toMatch(/403 Forbidden/);
});

it('the agent profile lists retrieval tools only; hidden tools stay callable; a header only restricts', async () => {
  const { knowledge } = await project();
  vi.stubEnv('KIMONO_TOOLS', 'agent');
  expect(listedTools().map(tool => tool.name)).toEqual(['aikido_snapshot', 'aikido_search', 'aikido_structure', 'aikido_file', 'aikido_graph']);
  vi.stubEnv('KIMONO_TOOLS', 'full');
  expect(listedTools().map(tool => tool.name)).toContain('aikido_root');
  vi.stubEnv('KIMONO_TOOLS', 'agent');
  expect(withRequestContext({ tools: 'full' }, () => listedTools()).length).toBe(5);
  vi.stubEnv('KIMONO_TOOLS', 'full');
  const { connect } = await http(knowledge);
  const agent = await connect({ 'x-kimono-tools': 'agent' });
  expect((await agent.listTools()).tools.map(tool => tool.name)).toEqual(['aikido_snapshot', 'aikido_search', 'aikido_structure', 'aikido_file', 'aikido_graph']);
  const root = json(await agent.callTool({ name: 'aikido_root', arguments: { operation: 'status' } }));
  expect(root.capabilities).toEqual(['work-session', 'bound-session', 'tool-profiles', 'call-journal', 'code-graph', 'pack', 'graph-impact', 'checked-writes']);
}, 60_000);

it('journals one line per call without query, path or content', async () => {
  const { knowledge } = await project();
  const file = path.join(directories[0], 'state', 'calls.jsonl');
  vi.stubEnv('KIMONO_CALL_LOG', file);
  const { connect } = await http(knowledge);
  const client = await connect({ 'x-kimono-principal': 'alice' });
  await client.callTool({ name: 'aikido_search', arguments: { query: 'secretquokka', mode: 'literal' } });
  await client.callTool({ name: 'aikido_file', arguments: { operation: 'ranges', ranges: [{ path: 'src/shared.ts', startLine: 1 }] } });
  await client.callTool({ name: 'aikido_file', arguments: { operation: 'read', path: 'src/hidden-secret.ts' } });
  await client.callTool({ name: 'aikido_root', arguments: { operation: 'status' } });
  const lines = await vi.waitFor(async () => {
    const value = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
    expect(value).toHaveLength(4);
    return value;
  });
  const text = await readFile(file, 'utf8');
  for (const forbidden of ['secretquokka', 'shared.ts', 'hidden-secret', 'alice', knowledge.root]) expect(text).not.toContain(forbidden);
  expect(lines[0]).toMatchObject({ tool: 'aikido_search', mode: 'literal', ok: true });
  expect(lines[1]).toMatchObject({ tool: 'aikido_file', operation: 'ranges', ok: true });
  expect(lines[2]).toMatchObject({ tool: 'aikido_file', operation: 'read', ok: false, error: { code: expect.any(String) } });
  expect(String((lines[2].error as { message: string }).message).length).toBeLessThanOrEqual(200);
  for (const line of lines) {
    expect(Object.keys(line).every(key => ['ts', 'tool', 'operation', 'mode', 'ms', 'bytes', 'ok', 'error', 'session', 'principal'].includes(key))).toBe(true);
    expect(line.principal).toMatch(/^[0-9a-f]{16}$/);
    expect(typeof line.ms).toBe('number');
    expect(line.bytes).toBeGreaterThan(0);
  }
}, 60_000);

it('rotates the journal by size and keeps three files', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'kimono-journal-'));
  directories.push(base);
  const journal = new CallJournal(path.join(base, 'calls.jsonl'), 300, 3);
  for (let index = 0; index < 20; index++) {
    await journal.append({ ts: new Date().toISOString(), tool: 'aikido_search', ms: index, bytes: 10, ok: true });
  }
  const read = (name: string) => readFile(path.join(base, name), 'utf8');
  expect((await read('calls.jsonl')).length).toBeLessThanOrEqual(300);
  expect(await read('calls.jsonl.1')).toContain('aikido_search');
  expect(await read('calls.jsonl.2')).toContain('aikido_search');
  await expect(read('calls.jsonl.3')).rejects.toMatchObject({ code: 'ENOENT' });
});

it('D-13 close and status: each identity closes and sees only its own sessions', async () => {
  const { knowledge, tree } = await project();
  const manager = snapshotsFor(knowledge);
  const as = <T>(principal: string, action: () => T) => withPrincipal(principal, action);
  const alice = await as('alice', () => manager.begin(undefined, undefined, false, tree, 'shared-label'));
  // Bob cannot join Alice's label (403), so he opens his own label on the same worktree.
  const bob = await as('bob', () => manager.begin(undefined, undefined, false, tree, 'bob-task'));

  // status: own sessions in full; others only counted, without label or path.
  const seen = await as('alice', () => manager.status()) as { sessions: Record<string, unknown>[]; otherSessions: number; closed: unknown[] };
  expect(seen.sessions.map(item => item.sessionId)).toEqual([alice.sessionId]);
  expect(seen.otherSessions).toBe(1);
  expect(JSON.stringify(seen)).not.toContain('bob-task');
  expect(JSON.stringify(seen)).not.toContain(String(bob.sessionId));

  // close by explicit id of another identity: 403, the session stays open.
  await expect(as('bob', () => manager.close(String(alice.sessionId)))).rejects.toThrow(/403 Forbidden/);
  // close by label: sessions of other identities are skipped silently (cleanup paths never fail).
  expect(await as('bob', () => manager.close(undefined, 'shared-label'))).toMatchObject({ closed: false, known: false, sessions: [] });
  expect(await as('bob', () => manager.close(undefined, 'shared-label', tree))).toMatchObject({ closed: false });
  expect((await as('alice', () => manager.status()) as { sessions: unknown[] }).sessions).toHaveLength(1);
  // An identity without principal or connection (in-process) is another identity too.
  expect(await manager.close(undefined, 'shared-label')).toMatchObject({ closed: false });

  // The owner closes its session; the closure journal is shown to its owner only.
  expect(await as('alice', () => manager.close(undefined, 'shared-label'))).toMatchObject({ closed: true, sessions: [alice.sessionId] });
  const after = await as('alice', () => manager.status()) as { sessions: unknown[]; otherSessions: number; closed: Record<string, unknown>[] };
  expect(after.sessions).toHaveLength(0);
  expect(after.otherSessions).toBe(1);
  expect(after.closed.map(entry => entry.sessionId)).toEqual([alice.sessionId]);
  expect(Object.keys(after.closed[0])).not.toContain('owner');
  const bobView = await as('bob', () => manager.status()) as { sessions: Record<string, unknown>[]; otherSessions: number; closed: unknown[] };
  expect(bobView.sessions.map(item => item.sessionId)).toEqual([bob.sessionId]);
  expect(bobView.otherSessions).toBe(0);
  expect(bobView.closed).toEqual([]);
  expect(await as('bob', () => manager.close(String(bob.sessionId)))).toMatchObject({ closed: true });
});

it('D-13 close and status over HTTP: two principals', async () => {
  const { knowledge, tree } = await project();
  const { connect } = await http(knowledge);
  const alice = await connect({ 'x-kimono-principal': 'alice' });
  const bob = await connect({ 'x-kimono-principal': 'bob' });
  const opened = json(await alice.callTool({ name: 'aikido_snapshot', arguments: { operation: 'begin', session: 'task-1', workRoot: tree } }));
  const status = json(await bob.callTool({ name: 'aikido_snapshot', arguments: { operation: 'status' } }));
  expect(status).toMatchObject({ sessions: [], otherSessions: 1 });
  expect(JSON.stringify(status)).not.toContain(tree);
  const byId = await bob.callTool({ name: 'aikido_snapshot', arguments: { operation: 'close', snapshotId: opened.sessionId } });
  expect(message(byId)).toMatch(/403 Forbidden/);
  expect(json(await bob.callTool({ name: 'aikido_snapshot', arguments: { operation: 'close', session: 'task-1' } }))).toMatchObject({ closed: false });
  expect(json(await alice.callTool({ name: 'aikido_snapshot', arguments: { operation: 'status' } })))
    .toMatchObject({ sessions: [{ sessionId: opened.sessionId, label: 'task-1', workRoot: tree }], otherSessions: 0 });
  expect(json(await alice.callTool({ name: 'aikido_snapshot', arguments: { operation: 'close', session: 'task-1' } }))).toMatchObject({ closed: true });
}, 60_000);

it('KIMONO_WORK_ROOT_TEMPLATE binds workRoot to the caller own root', async () => {
  const { knowledge, tree } = await project();
  const base = path.dirname(knowledge.root);
  const project_ = path.basename(knowledge.root);
  const aliceTasks = path.join(base, 'alice', `.${project_}.tasks`);
  const bobTasks = path.join(base, 'bob', `.${project_}.tasks`);
  await mkdir(path.join(aliceTasks, 't1'), { recursive: true });
  await mkdir(path.join(bobTasks, 't1'), { recursive: true });
  vi.stubEnv('KIMONO_WORK_ROOTS', base);
  const manager = snapshotsFor(knowledge);
  // Off by default: any allowed workRoot is accepted.
  const free = await withPrincipal('bob', () => manager.begin(undefined, undefined, false, path.join(aliceTasks, 't1'), 'free'));
  await withPrincipal('bob', () => manager.close(String(free.sessionId)));

  vi.stubEnv('KIMONO_WORK_ROOT_TEMPLATE', path.join(base, '{principal}', '.{project}.tasks'));
  const own = await withPrincipal('alice', () => manager.begin(undefined, undefined, false, path.join(aliceTasks, 't1'), 'own'));
  expect(own.sessionId).toBeTruthy();
  await expect(withPrincipal('bob', () => manager.begin(undefined, undefined, false, path.join(aliceTasks, 't1'), 'theft')))
    .rejects.toThrow(/403 Forbidden.*outside the caller work root/);
  // A Git worktree of ROOT outside the caller root is refused too, and so is the template root itself.
  await expect(withPrincipal('alice', () => manager.begin(undefined, undefined, false, tree, 'wt'))).rejects.toThrow(/outside the caller/);
  await expect(withPrincipal('alice', () => manager.begin(undefined, undefined, false, aliceTasks, 'top'))).rejects.toThrow(/outside the caller/);
  // Without a principal, or with a principal that could climb the tree, nothing is accepted.
  await expect(withRequestContext({ connection: 'token' }, () => manager.begin(undefined, undefined, false, path.join(aliceTasks, 't1'), 'anon')))
    .rejects.toThrow(/needs a trusted principal/);
  await expect(withPrincipal('..', () => manager.begin(undefined, undefined, false, path.join(aliceTasks, 't1'), 'dots')))
    .rejects.toThrow(/cannot be derived safely/);
  await withPrincipal('alice', () => manager.close(String(own.sessionId)));
});

it('KIMONO_WORK_ROOT_TEMPLATE format is validated', () => {
  for (const bad of ['relative/{principal}', '/workspaces/{user}/x', '/workspaces/static', '/workspaces/{principal}/../x'])
    expect(() => workRootTemplate({ KIMONO_WORK_ROOT_TEMPLATE: bad })).toThrow(/KIMONO_WORK_ROOT_TEMPLATE/);
  expect(workRootTemplate({ KIMONO_WORK_ROOT_TEMPLATE: '/workspaces/{principal}/.{project}.tasks' })).toBe('/workspaces/{principal}/.{project}.tasks');
  expect(workRootTemplate({})).toBeUndefined();
});

it('writes and checkpoints in the bound session without snapshotId, and asks for one elsewhere', async () => {
  const { knowledge, tree } = await project();
  const { connect } = await http(knowledge);
  const opener = await connect({});
  await opener.callTool({ name: 'aikido_snapshot', arguments: { operation: 'begin', session: 'task-1', workRoot: tree } });
  const agent = await connect({ 'x-kimono-work-session': 'task-1' });
  const snapshot = (client: Client, args: Record<string, unknown>) => client.callTool({ name: 'aikido_snapshot', arguments: args });
  const changes = [{ path: 'src/new.ts', content: 'export const fresh = 1;\n' }];
  expect(json(await snapshot(agent, { operation: 'write', changes })).conflicts).toEqual([]);
  expect(await readFile(path.join(tree, 'src/new.ts'), 'utf8')).toContain('fresh');
  expect((await snapshot(agent, { operation: 'checkpoint', message: 'new file' })).isError).toBeFalsy();
  expect(git(tree, 'show', '--stat', '--format=%s', 'HEAD')).toContain('src/new.ts');
  for (const args of [{ operation: 'write', changes }, { operation: 'checkpoint', message: 'x' }]) {
    const refused = await snapshot(opener, args);
    expect(refused.isError).toBe(true);
    expect(message(refused)).toMatch(/snapshotId is required outside a bound work session/);
  }
});
