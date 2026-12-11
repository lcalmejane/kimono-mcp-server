import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { semanticWorkerFor, shutdownSemanticWorkers } from '../src/semantic-worker.js';

const directories: string[] = [];

afterEach(async () => {
  await shutdownSemanticWorkers();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

it('reuses one worker process across correlated requests and shuts it down cleanly', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'kimono-worker-test-'));
  directories.push(root);
  const binary = path.join(root, 'fake-semantic-worker');
  await writeFile(binary, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
let count = 0;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  const respond = result => process.stdout.write(JSON.stringify({
    version: 1, id: request.id, ok: true, result
  }) + '\\n');
  if (request.operation === 'shutdown') { respond({ shutdown: true }); process.exit(0); }
  const payload = JSON.parse(fs.readFileSync(request.requestPath, 'utf8'));
  respond({ pid: process.pid, count: ++count, payload });
});
`);
  await chmod(binary, 0o700);
  const model = path.join(root, 'model');
  const env = { ...process.env, KIMONO_SEMANTIC_BIN: binary };
  const phases: string[] = [];
  const worker = semanticWorkerFor(model, root, env, status => phases.push(status.phase));
  expect(phases).toEqual(['stopped']);
  const firstPath = path.join(root, 'request-one.json');
  const secondPath = path.join(root, 'request-two.json');
  await writeFile(firstPath, JSON.stringify({ operation: 'search' }));
  await writeFile(secondPath, JSON.stringify({ operation: 'stats' }));

  const [first, second] = await Promise.all([
    worker.request(firstPath, 5000) as Promise<{ pid: number; count: number; payload: { operation: string } }>,
    worker.request(secondPath, 5000) as Promise<{ pid: number; count: number; payload: { operation: string } }>,
  ]);
  expect(second.pid).toBe(first.pid);
  expect([first.count, second.count]).toEqual([1, 2]);
  expect([first.payload.operation, second.payload.operation]).toEqual(['search', 'stats']);
  expect(worker.status()).toMatchObject({ phase: 'ready', pid: first.pid });
  expect(phases).toContain('starting');
  expect(phases).toContain('ready');
  await worker.close();
  expect(worker.status()).toEqual({ phase: 'stopped' });
  expect(phases.at(-1)).toBe('stopped');
});

it('reports a worker failure and recovers on the next request', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'kimono-worker-restart-test-'));
  directories.push(root);
  const binary = path.join(root, 'fake-semantic-worker');
  const marker = path.join(root, 'crashed-once');
  await writeFile(binary, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
if (!fs.existsSync(process.env.KIMONO_TEST_CRASH_MARKER)) {
  fs.writeFileSync(process.env.KIMONO_TEST_CRASH_MARKER, '1');
  process.exit(17);
}
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  process.stdout.write(JSON.stringify({
    version: 1, id: request.id, ok: true, result: { recovered: true }
  }) + '\\n');
});
`);
  await chmod(binary, 0o700);
  const model = path.join(root, 'model');
  const env = { ...process.env, KIMONO_SEMANTIC_BIN: binary, KIMONO_TEST_CRASH_MARKER: marker };
  const worker = semanticWorkerFor(model, root, env);
  const request = path.join(root, 'request.json');
  await writeFile(request, JSON.stringify({ operation: 'search' }));

  await expect(worker.request(request, 5000)).rejects.toThrow('Semantic worker exited with 17');
  expect(worker.status()).toMatchObject({ phase: 'error' });
  await expect(worker.request(request, 5000)).resolves.toEqual({ recovered: true });
  expect(worker.status()).toMatchObject({ phase: 'ready' });
});

it('does not let a timed-out worker overwrite the restarted worker status', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'kimono-worker-stale-close-test-'));
  directories.push(root);
  const binary = path.join(root, 'fake-semantic-worker');
  const marker = path.join(root, 'first-worker');
  await writeFile(binary, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const firstWorker = !fs.existsSync(process.env.KIMONO_TEST_FIRST_WORKER);
if (firstWorker) fs.writeFileSync(process.env.KIMONO_TEST_FIRST_WORKER, '1');
process.on('SIGTERM', () => {
  if (firstWorker) setTimeout(() => process.exit(0), 150);
});
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  const respond = result => process.stdout.write(JSON.stringify({
    version: 1, id: request.id, ok: true, result
  }) + '\\n');
  if (request.operation === 'shutdown') { respond({ shutdown: true }); process.exit(0); }
  const payload = JSON.parse(fs.readFileSync(request.requestPath, 'utf8'));
  const result = { recovered: true, pid: process.pid };
  if (firstWorker && payload.slow) setTimeout(() => respond(result), 500);
  else respond(result);
});
`);
  await chmod(binary, 0o700);
  const model = path.join(root, 'model');
  const env = {
    ...process.env,
    KIMONO_SEMANTIC_BIN: binary,
    KIMONO_TEST_FIRST_WORKER: marker,
  };
  const worker = semanticWorkerFor(model, root, env);
  const slowRequest = path.join(root, 'slow-request.json');
  const fastRequest = path.join(root, 'fast-request.json');
  await writeFile(slowRequest, JSON.stringify({ slow: true }));
  await writeFile(fastRequest, JSON.stringify({ slow: false }));

  await expect(worker.request(slowRequest, 50)).rejects.toThrow('timed out');
  const recovered = await worker.request(fastRequest, 5000) as { recovered: boolean; pid: number };
  await new Promise(resolve => setTimeout(resolve, 200));

  expect(recovered.recovered).toBe(true);
  expect(worker.status()).toMatchObject({ phase: 'ready', pid: recovered.pid });
});

it('rejects requests beyond the bounded worker queue', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'kimono-worker-queue-test-'));
  directories.push(root);
  const binary = path.join(root, 'fake-semantic-worker');
  await writeFile(binary, `#!/usr/bin/env node
const readline = require('node:readline');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.operation === 'shutdown') {
    process.stdout.write(JSON.stringify({
      version: 1, id: request.id, ok: true, result: { shutdown: true }
    }) + '\\n');
    process.exit(0);
  }
  setTimeout(() => process.stdout.write(JSON.stringify({
    version: 1, id: request.id, ok: true, result: { completed: true }
  }) + '\\n'), 25);
});
`);
  await chmod(binary, 0o700);
  const model = path.join(root, 'model');
  const env = { ...process.env, KIMONO_SEMANTIC_BIN: binary, KIMONO_SEMANTIC_QUEUE_LIMIT: '8' };
  const worker = semanticWorkerFor(model, root, env);
  const request = path.join(root, 'request.json');
  await writeFile(request, '{}');

  const accepted = Array.from({ length: 8 }, () => worker.request(request, 5000));
  await expect(worker.request(request, 5000)).rejects.toThrow('queue is full');
  await expect(Promise.all(accepted)).resolves.toHaveLength(8);
});

/** Fake native worker that serves requests concurrently and reports the lanes' in-flight peaks. */
async function concurrentWorker(env: Record<string, string> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'kimono-worker-concurrency-'));
  directories.push(root);
  const binary = path.join(root, 'fake-semantic-worker');
  const log = path.join(root, 'worker.log');
  await writeFile(log, '');
  await writeFile(binary, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const inflight = { query: 0, maintenance: 0 }, max = { query: 0, maintenance: 0 };
const timers = new Map();
const log = line => fs.appendFileSync(process.env.KIMONO_TEST_LOG, line + '\\n');
const send = (id, ok, body) => process.stdout.write(JSON.stringify(ok
  ? { version: 1, id, ok: true, result: body } : { version: 1, id, ok: false, error: body }) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  if (message.operation === 'shutdown') { send(message.id, true, { shutdown: true }); process.exit(0); }
  if (message.operation === 'cancel') {
    log('cancel ' + message.target);
    const running = timers.get(message.target);
    if (running) {
      clearTimeout(running.timer); timers.delete(message.target); inflight[running.lane]--;
      send(message.target, false, 'Semantic worker request cancelled');
    }
    send(message.id, true, { cancelled: Boolean(running) });
    return;
  }
  const payload = JSON.parse(fs.readFileSync(message.requestPath, 'utf8'));
  const lane = message.priority === 'query' ? 'query' : 'maintenance';
  inflight[lane]++; max[lane] = Math.max(max[lane], inflight[lane]);
  log('start ' + payload.name);
  process.stderr.write('KIMONO_REQUEST ' + message.id + ' progress ' + payload.name + '\\n');
  const timer = setTimeout(() => {
    timers.delete(message.id); inflight[lane]--;
    send(message.id, true, { name: payload.name, lane, max: { ...max }, pid: process.pid });
  }, payload.delay ?? 20);
  timers.set(message.id, { timer, lane });
});
`);
  await chmod(binary, 0o700);
  const worker = semanticWorkerFor(path.join(root, 'model'), root,
    { ...process.env, KIMONO_SEMANTIC_BIN: binary, KIMONO_TEST_LOG: log, ...env });
  let count = 0;
  // Synchronous write: requests reach the worker in call order.
  const request = (name: string, delay: number, lane: 'query' | 'maintenance', options: {
    signal?: AbortSignal; onStderr?: (chunk: string) => void;
  } = {}) => {
    const file = path.join(root, `request-${count++}.json`);
    writeFileSync(file, JSON.stringify({ name, delay }));
    return worker.request(file, 5000, options.onStderr, options.signal, lane) as Promise<{
      name: string; lane: string; max: { query: number; maintenance: number }; pid: number;
    }>;
  };
  const started = async () => (await readFile(log, 'utf8')).split('\n').filter(line => line.startsWith('start ')).map(line => line.slice(6));
  return { worker, request, log, started };
}

it('runs query requests concurrently within KIMONO_SEMANTIC_QUERY_CONCURRENCY and keeps each result with its caller', async () => {
  const { request } = await concurrentWorker({ KIMONO_SEMANTIC_QUERY_CONCURRENCY: '3' });
  // Later requests answer first: replies arrive out of order and must still reach their own caller.
  const results = await Promise.all(Array.from({ length: 10 }, (_, index) => request(`q${index}`, 80 - index * 6, 'query')));
  expect(results.map(result => result.name)).toEqual(Array.from({ length: 10 }, (_, index) => `q${index}`));
  expect(Math.max(...results.map(result => result.max.query))).toBe(3);
  expect(new Set(results.map(result => result.pid)).size).toBe(1);
});

it('serializes maintenance requests in arrival order while queries overtake them', async () => {
  const { request } = await concurrentWorker({ KIMONO_SEMANTIC_QUERY_CONCURRENCY: '2' });
  const finished: string[] = [];
  const track = (promise: ReturnType<typeof request>) => promise.then(result => { finished.push(result.name); return result; });
  const maintenance = [track(request('m1', 250, 'maintenance')), track(request('m2', 10, 'maintenance')),
    track(request('m3', 10, 'maintenance'))];
  await delay(20);
  const query = await track(request('q1', 10, 'query'));
  expect(query.name).toBe('q1');
  // The query finished while the first update was still running and two more were queued.
  expect(finished).toEqual(['q1']);
  const results = await Promise.all(maintenance);
  expect(finished).toEqual(['q1', 'm1', 'm2', 'm3']);
  expect(Math.max(...results.map(result => result.max.maintenance))).toBe(1);
});

it('bounds each lane queue with KIMONO_SEMANTIC_QUEUE_LIMIT', async () => {
  const { request } = await concurrentWorker({ KIMONO_SEMANTIC_QUEUE_LIMIT: '2' });
  const accepted = [request('m1', 60, 'maintenance'), request('m2', 10, 'maintenance')];
  await expect(request('m3', 10, 'maintenance')).rejects.toThrow('maintenance queue is full (maximum 2)');
  // The query lane has its own bound: a full maintenance queue does not block queries.
  await expect(request('q1', 10, 'query')).resolves.toMatchObject({ name: 'q1' });
  await expect(Promise.all(accepted)).resolves.toHaveLength(2);
});

it('cancels one running request in the native worker without stopping the others or the process', async () => {
  const { worker, request, log } = await concurrentWorker();
  const controller = new AbortController();
  const slow = request('slow', 2000, 'maintenance', { signal: controller.signal });
  const other = request('other', 150, 'query');
  await delay(30);
  const started = Date.now();
  controller.abort(new Error('stopped by the caller'));
  await expect(slow).rejects.toThrow('stopped by the caller');
  expect(Date.now() - started).toBeLessThan(500);
  const survivor = await other;
  // Same process: the model stays loaded, and the maintenance lane is free again.
  const after = await request('after', 10, 'maintenance');
  expect(after.pid).toBe(survivor.pid);
  expect(worker.status()).toMatchObject({ phase: 'ready', pid: survivor.pid });
  expect(await readFile(log, 'utf8')).toMatch(/^cancel [0-9a-f-]{36}$/m);
});

it('never sends a request cancelled while it waits for a slot', async () => {
  const { request, started } = await concurrentWorker({ KIMONO_SEMANTIC_QUERY_CONCURRENCY: '1' });
  const controller = new AbortController();
  const first = request('first', 80, 'query');
  const queued = request('queued', 10, 'query', { signal: controller.signal });
  await delay(10);
  controller.abort();
  await expect(queued).rejects.toThrow('aborted');
  await first;
  await expect(request('next', 10, 'query')).resolves.toMatchObject({ name: 'next' });
  expect(await started()).toEqual(['first', 'next']);
});

it('routes tagged diagnostics to the request that wrote them', async () => {
  const { request } = await concurrentWorker();
  const lines: Record<string, string> = { a: '', b: '' };
  await Promise.all(['a', 'b'].map(name => request(name, 30, 'query', { onStderr: chunk => { lines[name] += chunk; } })));
  expect(lines).toEqual({ a: 'progress a\n', b: 'progress b\n' });
});

function delay(milliseconds: number) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}
