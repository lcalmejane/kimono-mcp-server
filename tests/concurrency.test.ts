import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { corpusConfig } from '../src/corpus-config.js';
import { grepPool, mapBounded, poolSetting, ReadWriteLock, Semaphore } from '../src/concurrency.js';
import { AikidoKnowledgeBase } from '../src/knowledge.js';
import { plannedSearch, primeQueryVectors } from '../src/planned-search.js';
import * as processes from '../src/process.js';
import { Retrieval } from '../src/retrieval.js';
import { queryVectors } from '../src/search-cache.js';
import { shutdownSemanticWorkers } from '../src/semantic-worker.js';

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await shutdownSemanticWorkers();
  vi.unstubAllEnvs();
  queryVectors.clear();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

const delay = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds));

it('bounds a semaphore and serves its waiters in order', async () => {
  const pool = new Semaphore(2);
  let inFlight = 0, peak = 0;
  const order: number[] = [];
  await Promise.all(Array.from({ length: 6 }, (_, index) => pool.run(async () => {
    inFlight++; peak = Math.max(peak, inFlight);
    order.push(index);
    await delay(5);
    inFlight--;
  })));
  expect(peak).toBe(2);
  expect(order).toEqual([0, 1, 2, 3, 4, 5]);
  expect(pool.inUse).toBe(0);
});

it('maps with a bounded number of calls in flight and keeps the input order', async () => {
  let inFlight = 0, peak = 0;
  const results = await mapBounded([50, 10, 30, 5, 20], 2, async (milliseconds, index) => {
    inFlight++; peak = Math.max(peak, inFlight);
    await delay(milliseconds);
    inFlight--;
    return index;
  });
  expect(results).toEqual([0, 1, 2, 3, 4]);
  expect(peak).toBe(2);
  await expect(mapBounded([], 3, async () => 1)).resolves.toEqual([]);
});

it('shares a read-write lock between readers and gives a writer exclusive, ordered access', async () => {
  const lock = new ReadWriteLock();
  const events: string[] = [];
  let readers = 0, peakReaders = 0;
  const read = (name: string) => lock.read(async () => {
    readers++; peakReaders = Math.max(peakReaders, readers);
    events.push(`${name}+`);
    await delay(15);
    events.push(`${name}-`);
    readers--;
  });
  const write = (name: string) => lock.write(async () => {
    expect(readers).toBe(0);
    events.push(`${name}+`);
    await delay(5);
    events.push(`${name}-`);
  });
  await Promise.all([read('r1'), read('r2'), write('w'), read('r3')]);
  expect(peakReaders).toBe(2);
  // The writer waits for r1 and r2; r3 arrived after it and waits for it.
  expect(events.indexOf('w+')).toBeGreaterThan(events.indexOf('r1-'));
  expect(events.indexOf('w+')).toBeGreaterThan(events.indexOf('r2-'));
  expect(events.indexOf('r3+')).toBeGreaterThan(events.indexOf('w-'));
});

it('validates pool settings', () => {
  expect(poolSetting('X', 4, 20, {})).toBe(4);
  expect(poolSetting('X', 4, 20, { X: 'auto' })).toBe(4);
  expect(poolSetting('X', 4, 20, { X: '7' })).toBe(7);
  expect(() => poolSetting('X', 4, 20, { X: '0' })).toThrow('X must be auto or an integer between 1 and 20');
  expect(() => poolSetting('X', 4, 20, { X: '21' })).toThrow();
  expect(() => poolSetting('X', 4, 20, { X: '1.5' })).toThrow();
  vi.stubEnv('KIMONO_GREP_CONCURRENCY', '3');
  expect(grepPool().limit).toBe(3);
  expect(grepPool()).toBe(grepPool());
});

async function corpus() {
  const root = await mkdtemp(path.join(tmpdir(), 'kimono-concurrency-'));
  directories.push(root);
  await mkdir(path.join(root, '.aikido/spec'), { recursive: true });
  await writeFile(path.join(root, '.aikido/index.md'), '# AI-KIDO knowledge\nneedle in the index\n');
  for (let index = 0; index < 6; index++) {
    await writeFile(path.join(root, '.aikido', `note-${index}.md`), `needle ${index}\nalpha beta gamma\n`);
  }
  const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'aikido' }));
  directories.push(knowledge.searchIndex.directory);
  await knowledge.initialize();
  return knowledge;
}

it('runs concurrent literal searches together but never more fgr processes than KIMONO_GREP_CONCURRENCY', async () => {
  vi.stubEnv('KIMONO_GREP_CONCURRENCY', '2');
  const knowledge = await corpus();
  await knowledge.searchIndex.search('needle', undefined, 10);
  const original = processes.runProcess;
  let inFlight = 0, peak = 0;
  vi.spyOn(processes, 'runProcess').mockImplementation(async (...args: Parameters<typeof processes.runProcess>) => {
    if (args[0] !== (process.env.FGR_BIN ?? 'fgr')) return original(...args);
    inFlight++; peak = Math.max(peak, inFlight);
    try {
      await delay(20);
      return await original(...args);
    } finally { inFlight--; }
  });
  const results = await Promise.all(Array.from({ length: 6 }, (_, index) =>
    knowledge.searchIndex.search(`needle ${index}`, undefined, 10)));
  results.forEach((matches, index) => expect(matches.map(match => match.path)).toContain(`.aikido/note-${index}.md`));
  // Reads of a fresh index share it (more than one at once), within the instance-wide process pool.
  expect(peak).toBe(2);
});

/** Fake native engine for SemanticIndex: logs every request, a slow `update`, instant reads. */
async function semanticFixture() {
  const knowledge = await corpus();
  const binary = path.join(knowledge.root, 'fake-semantic-worker');
  const log = path.join(knowledge.root, 'semantic.log');
  await writeFile(log, '');
  await writeFile(binary, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const log = line => fs.appendFileSync(process.env.KIMONO_TEST_LOG, line + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  const respond = result => process.stdout.write(JSON.stringify({ version: 1, id: message.id, ok: true, result }) + '\\n');
  if (message.operation === 'shutdown') { respond({ shutdown: true }); process.exit(0); }
  if (message.operation === 'cancel') { respond({ cancelled: false }); return; }
  const payload = JSON.parse(fs.readFileSync(message.requestPath, 'utf8'));
  const base = { engine: 'embsearch-core', version: 'test', model: 'test-model' };
  if (payload.operation === 'embed') {
    log('embed ' + (payload.texts ? payload.texts.length : 1) + ' ' + (message.priority || 'maintenance'));
    const vector = [0.6, 0.8];
    respond({ ...base, usage: payload.usage, normalized: true, dimensions: 2, maxTokens: 16,
      ...(payload.texts ? { vectors: payload.texts.map(() => vector) } : { vector }) });
    return;
  }
  if (payload.operation === 'profile') { respond({ ...base, fingerprint: 'a'.repeat(64) }); return; }
  log(payload.operation + ' ' + (payload.vector ? 'vector' : 'text') + ' ' + (message.priority || 'maintenance'));
  const result = { ...base, chunks: 7, embedded: payload.operation === 'update' ? 7 : 0, skippedChunks: 0,
    generation: 'store-' + 'b'.repeat(24), changes: { added: [], modified: [], deleted: [] },
    count: payload.operation === 'search' ? 1 : 0,
    results: payload.operation === 'search' ? [{ path: '.aikido/index.md', line: 1, score: 0.9, excerpt: '# AI-KIDO knowledge' }] : [] };
  if (payload.operation === 'update') {
    fs.readFileSync(message.requestPath);
    setTimeout(() => { log('update done'); respond(result); }, 600);
    return;
  }
  respond(result);
});
`);
  await chmod(binary, 0o700);
  vi.stubEnv('KIMONO_MODEL_DIR', path.join(knowledge.root, 'model'));
  vi.stubEnv('KIMONO_SEMANTIC_BIN', binary);
  vi.stubEnv('KIMONO_SEMANTIC_PERSISTENT_WORKER', 'true');
  vi.stubEnv('KIMONO_SEMANTIC_DEVICE', 'cpu');
  vi.stubEnv('KIMONO_TEST_LOG', log);
  const lines = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean);
  return { knowledge, lines };
}

it('answers a semantic search while an index update runs, without touching the update status', async () => {
  const { knowledge, lines } = await semanticFixture();
  let updated = false;
  const update = knowledge.semanticIndex.run('update').then(result => { updated = true; return result; });
  for (let attempt = 0; attempt < 200 && !(await lines()).some(line => line.startsWith('update ')); attempt++) await delay(10);
  expect(knowledge.semanticIndex.status().phase).toBe('running');
  const searches = await Promise.all(['knowledge', 'index'].map(query => knowledge.semanticIndex.run('search', { query })));
  expect(updated).toBe(false);
  for (const result of searches) expect(result.results[0]).toMatchObject({ path: '.aikido/index.md', line: 1 });
  expect(knowledge.semanticIndex.status()).toMatchObject({ phase: 'running', operation: 'update' });
  await expect(update).resolves.toMatchObject({ chunks: 7 });
  const log = await lines();
  expect(log.filter(line => line.startsWith('search ')).every(line => line.endsWith(' query'))).toBe(true);
  expect(log).toContain('update text maintenance');
  // Both searches were answered before the update finished.
  expect(log.lastIndexOf('search text query')).toBeLessThan(log.indexOf('update done'));
  expect(knowledge.semanticIndex.status().phase).toBe('ready');
});

it('embeds the queries of a batch in one native request, then searches each by its cached vector', async () => {
  const { knowledge, lines } = await semanticFixture();
  // A first search tells planned search which single model the index uses.
  await knowledge.semanticIndex.run('search', { query: 'warm up' });
  const queries = ['alpha beta', 'gamma needle', 'index knowledge'];
  const plans = await Promise.all(queries.map(query => knowledge.vocabulary.plan(query, false)));
  await primeQueryVectors(knowledge, plans);
  expect((await lines()).filter(line => line.startsWith('embed '))).toEqual(['embed 3 query']);
  for (const plan of plans) {
    const { results } = await plannedSearch(knowledge, plan, 'semantic', undefined, () => true, 5);
    expect(results[0]).toMatchObject({ path: '.aikido/index.md' });
  }
  const log = await lines();
  expect(log.filter(line => line.startsWith('embed '))).toEqual(['embed 3 query']);
  expect(log.filter(line => line === 'search vector query')).toHaveLength(3);
  // A single query is unchanged: nothing is primed for it.
  await primeQueryVectors(knowledge, plans.slice(0, 1));
  expect((await lines()).filter(line => line.startsWith('embed '))).toHaveLength(1);
});

it('fetches expand=graph neighbours concurrently within KIMONO_EXPAND_CONCURRENCY and keeps the result order', async () => {
  vi.stubEnv('KIMONO_EXPAND_CONCURRENCY', '3');
  const knowledge = await corpus();
  const retrieval = new Retrieval(knowledge);
  let inFlight = 0, peak = 0;
  retrieval.code = {
    symbols: async () => undefined,
    neighbors: async file => {
      inFlight++; peak = Math.max(peak, inFlight);
      await delay(15);
      inFlight--;
      return [`${file}#neighbour`];
    },
  } as unknown as NonNullable<Retrieval['code']>;
  const files = Array.from({ length: 6 }, (_, index) => `.aikido/note-${index}.md`);
  const matches = files.map(file => ({ ...knowledge.list().find(entry => entry.path === file)!, line: 1, excerpt: 'needle' }));
  const output = JSON.parse(await retrieval.search({ query: 'needle', expand: 'graph' }, matches, {}));
  expect(output.results.map((result: { path: string }) => result.path)).toEqual(files);
  expect(output.results.map((result: { neighbors: string[] }) => result.neighbors[0])).toEqual(files.map(file => `${file}#neighbour`));
  expect(peak).toBe(3);
});
