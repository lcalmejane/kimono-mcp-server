import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AikidoKnowledgeBase } from '../src/knowledge.js';
import { corpusConfig } from '../src/corpus-config.js';
import * as models from '../src/embedding-models.js';
import * as processes from '../src/process.js';
import { queryVectors } from '../src/search-cache.js';

// K5b: with two embedding profiles (auto-speed on a mixed corpus), each profile embeds the query once per process
// through the query vector cache and searches by vector; the two lists are fused by rank, never by file name.

const directories: string[] = [];
beforeEach(() => queryVectors.clear());
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  queryVectors.clear();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

interface Request { operation: string; model: string; cache: string; query?: string; vector?: number[]; embeddingModel?: string;
  text?: string; paths?: string[]; limit?: number; documents?: Array<{ path: string; kind: string; content: string }> }

async function mixedIndex(options: { refuseVectors?: boolean } = {}) {
  const parent = await mkdtemp(path.join(tmpdir(), 'kimono-profiles-'));
  directories.push(parent);
  const root = path.join(parent, 'root'), e5 = path.join(parent, 'e5');
  await mkdir(root);
  await mkdir(e5);
  await writeFile(path.join(e5, 'model.json'), '{}');
  await writeFile(path.join(e5, 'model.onnx'), '');
  vi.stubEnv('KIMONO_CACHE_DIR', path.join(parent, 'cache'));
  vi.stubEnv('KIMONO_MODELS_DIR', path.join(parent, 'models'));
  vi.stubEnv('KIMONO_MODEL_DIR', e5);
  vi.stubEnv('KIMONO_EMBEDDING_POLICY', 'e5');
  vi.stubEnv('KIMONO_SEMANTIC_PERSISTENT_WORKER', 'false');
  // `alpha.md` sorts before `zeta.ts`: a tie broken on the path would put the document first.
  for (const file of ['zeta.ts', 'alpha.md']) await writeFile(path.join(root, file), `${file}\nsource text`);
  const knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'rag' }));
  await knowledge.initialize();
  vi.spyOn(models, 'modelInstalled').mockResolvedValue(true);
  const calls: Request[] = [];
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const original = processes.runProcess;
  vi.spyOn(processes, 'runProcess').mockImplementation(async (executable, args, ...rest) => {
    if (!executable.includes('kimono-semantic')) return original(executable, args, ...rest);
    const request = JSON.parse(await readFile(args[0]!, 'utf8')) as Request;
    calls.push(request);
    const { operation, model, cache } = request;
    const name = path.basename(model);
    if (operation === 'profile') return { stdout: JSON.stringify({ engine: 'embsearch-core', fingerprint: sha(model) }), stderr: '' };
    if (operation === 'embed') {
      return { stdout: JSON.stringify({ engine: 'embsearch-core', version: 'test', model: name, usage: 'query', normalized: true,
        dimensions: 2, maxTokens: 512, vector: [1, 0] }), stderr: '' };
    }
    if (operation === 'search' && request.vector && (options.refuseVectors || request.embeddingModel !== name)) {
      throw new Error('embedding model mismatch');
    }
    const generation = `store-${'a'.repeat(24)}`;
    if (operation === 'rebuild' || operation === 'update') {
      const documents = Object.fromEntries((request.documents ?? []).map(document => [document.path, sha(JSON.stringify([document.kind, document.content]))]));
      const chunks = Object.fromEntries((request.documents ?? []).map(document =>
        [`${document.path}#0`, { path: document.path, kind: document.kind, text: document.content, line: 1, hash: sha(document.content) }]));
      await mkdir(path.join(cache, generation), { recursive: true });
      await writeFile(path.join(cache, 'state.json'), JSON.stringify({ generation, model: sha(model), index_version: 'test', documents, chunks }));
    }
    const state = JSON.parse(await readFile(path.join(cache, 'state.json'), 'utf8')) as { chunks: Record<string, { path: string; text: string }> };
    const results = operation === 'search' ? Object.values(state.chunks).filter(chunk => request.paths!.includes(chunk.path))
      .map(chunk => ({ path: chunk.path, line: 1, score: 0.9, excerpt: chunk.text })) : [];
    return { stdout: JSON.stringify({ engine: 'embsearch-core', version: 'test', model: name,
      chunks: Object.keys(state.chunks).length, embedded: operation === 'rebuild' ? Object.keys(state.chunks).length : 0,
      count: results.length, results, changes: { added: [], modified: [], deleted: [] } }), stderr: '' };
  });
  await knowledge.semanticIndex.configureModels('auto-speed', true);
  await knowledge.semanticIndex.idle();
  calls.length = 0;
  return { knowledge, calls };
}

it('embeds the query once per profile, searches each profile by vector and reuses the vectors', async () => {
  const { knowledge, calls } = await mixedIndex();
  const first = await knowledge.semanticIndex.run('search', { query: 'source', paths: ['zeta.ts', 'alpha.md'] });
  const embeds = calls.filter(call => call.operation === 'embed');
  expect(embeds).toHaveLength(2);
  expect(new Set(embeds.map(call => call.model)).size).toBe(2);
  const searches = calls.filter(call => call.operation === 'search');
  expect(searches).toHaveLength(2);
  expect(searches.every(call => call.vector && !call.query && call.embeddingModel === path.basename(call.model))).toBe(true);
  // The n-th passage of each profile ties: the list order decides (code profile first), not the file name.
  expect(first.results.map(hit => hit.path)).toEqual(['zeta.ts', 'alpha.md']);
  expect(first.model).toContain('+');

  calls.length = 0;
  const again = await knowledge.semanticIndex.run('search', { query: 'source', paths: ['zeta.ts', 'alpha.md'] });
  expect(calls.filter(call => call.operation === 'embed')).toHaveLength(0);
  expect(calls.filter(call => call.operation === 'search' && call.vector)).toHaveLength(2);
  expect(again.results).toEqual(first.results);
});

it('falls back to a text search and forgets the vector when the engine refuses it', async () => {
  const { knowledge, calls } = await mixedIndex({ refuseVectors: true });
  const result = await knowledge.semanticIndex.run('search', { query: 'source', paths: ['zeta.ts', 'alpha.md'] });
  expect(result.results.map(hit => hit.path)).toEqual(['zeta.ts', 'alpha.md']);
  expect(calls.filter(call => call.operation === 'search' && call.query === 'source' && !call.vector)).toHaveLength(2);
  expect(queryVectors.size).toBe(0);
});
