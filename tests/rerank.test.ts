import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EMBEDDING_CATALOGUE, RERANK_CATALOGUE, catalogueModel, installEmbeddingModel, rerankDescriptor, rerankModel,
  rerankModelDirectory, rerankModelInstalled,
} from '../src/embedding-models.js';
import { AikidoKnowledgeBase } from '../src/knowledge.js';
import { corpusConfig } from '../src/corpus-config.js';
import { runtimeFor } from '../src/runtime-tools.js';
import { rerankHits, rerankPassage, rerankSettings, type RerankScorer, type RerankSettings } from '../src/rerank.js';

const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function root(): Promise<string> {
  const parent = await mkdtemp(path.join(tmpdir(), 'kimono-rerank-'));
  directories.push(parent);
  await mkdir(path.join(parent, 'root'));
  vi.stubEnv('KIMONO_MODELS_DIR', path.join(parent, 'models'));
  return path.join(parent, 'root');
}

/** Writes an installed-looking reranker (descriptor and files at their pinned sizes are what is checked). */
async function install(at: string): Promise<void> {
  const model = rerankModel('rerank');
  const directory = rerankModelDirectory(at, model.id);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'model.json'), JSON.stringify(rerankDescriptor(model)));
  for (const item of model.files) {
    const handle = await open(path.join(directory, item.name), 'w');
    await handle.truncate(item.bytes);
    await handle.close();
  }
}

const hits = (count: number) => Array.from({ length: count }, (_, index) => ({
  path: `src/file${index}.ts`, line: index + 1, excerpt: `passage ${index}`, score: 1 - index / 100, scoreDetails: { text: index },
}));
const settings = (patch: Partial<RerankSettings> = {}): RerankSettings => ({ ...rerankSettings({ KIMONO_SEMANTIC_RERANK: 'true' }), ...patch });

describe('reranker catalogue', () => {
  it('offers bge-reranker-v2-m3 from a pinned ONNX revision with its licence and card, apart from embedding models', () => {
    const model = rerankModel('rerank');
    expect(model).toMatchObject({
      id: 'bge-reranker-v2-m3', policy: 'rerank', kind: 'reranker', license: 'Apache-2.0', requiresLicenseAcceptance: false,
      repository: 'onnx-community/bge-reranker-v2-m3-ONNX', baseModel: 'BAAI/bge-reranker-v2-m3',
      card: 'https://huggingface.co/BAAI/bge-reranker-v2-m3', maxTokens: 256,
    });
    expect(model.revision).toMatch(/^[a-f0-9]{40}$/);
    expect(model.files.map(item => [item.name, item.source])).toEqual([['model.onnx', 'onnx/model_int8.onnx'], ['tokenizer.json', undefined]]);
    for (const item of model.files) expect(item.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(model.downloadBytes).toBe(model.files.reduce((sum, item) => sum + item.bytes, 0));
    expect(rerankModel('bge-reranker-v2-m3')).toBe(model);
    expect(RERANK_CATALOGUE).toHaveLength(1);
    // Never an embedding model: the custom policy pickers and embedding status stay unchanged.
    expect(EMBEDDING_CATALOGUE.some(item => (item.id as string) === model.id)).toBe(false);
    expect(() => catalogueModel('bge-reranker-v2-m3')).toThrow('pinned catalogue');
    expect(() => rerankModel('qwen3-reranker')).toThrow('pinned catalogue');
  });

  it('installs a reranker only with confirmation, from the pinned revision, verified', async () => {
    const at = await root();
    const model = rerankModel('rerank'), original = model.files;
    const data = Buffer.from('tiny reranker');
    model.files = [{ name: 'model.onnx', source: 'onnx/model_int8.onnx', bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }];
    const fetch = vi.fn(async (_url: string) => {
      const response = new Response(data);
      Object.defineProperty(response, 'url', { value: 'https://huggingface.co/public-fixture' });
      return response;
    });
    vi.stubGlobal('fetch', fetch);
    try {
      await expect(installEmbeddingModel(at, 'rerank', false)).rejects.toThrow('Explicit confirmation');
      expect(fetch).not.toHaveBeenCalled();
      await installEmbeddingModel(at, 'rerank', true);
      expect(fetch.mock.calls[0]![0]).toBe(`https://huggingface.co/${model.repository}/resolve/${model.revision}/onnx/model_int8.onnx`);
      expect(await rerankModelInstalled(at, model.id)).toBe(true);
      expect(JSON.parse(await readFile(path.join(rerankModelDirectory(at, model.id), 'model.json'), 'utf8'))).toEqual(rerankDescriptor(model));
      await installEmbeddingModel(at, 'bge-reranker-v2-m3', true);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally { model.files = original; }
  });

  it('asks for licence acceptance when a reranker licence is restrictive', async () => {
    const at = await root();
    const model = rerankModel('rerank');
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    model.requiresLicenseAcceptance = true;
    try {
      await expect(installEmbeddingModel(at, 'rerank', true)).rejects.toThrow('licence acceptance');
      expect(fetch).not.toHaveBeenCalled();
    } finally { model.requiresLicenseAcceptance = false; }
  });
});

describe('reranker settings', () => {
  it('is off by default and turned on explicitly, by variable or search option', () => {
    expect(rerankSettings({}).enabled).toBe(false);
    expect(rerankSettings({ KIMONO_SEMANTIC_RERANK: 'false' }).enabled).toBe(false);
    expect(rerankSettings({ KIMONO_SEMANTIC_RERANK: 'true' }).enabled).toBe(true);
    expect(rerankSettings({ KIMONO_SEMANTIC_RERANK: 'rerank' }).enabled).toBe(true);
    expect(rerankSettings({}, true).enabled).toBe(true);
    expect(rerankSettings({ KIMONO_SEMANTIC_RERANK: 'true' }, false).enabled).toBe(false);
    expect(() => rerankSettings({ KIMONO_SEMANTIC_RERANK: 'maybe' })).toThrow('KIMONO_SEMANTIC_RERANK');
  });

  it('keeps the guards: at most 20 candidates, passages of 16-256 tokens (128 by default), a time budget', () => {
    expect(rerankSettings({})).toMatchObject({ candidates: 20, tokens: 128, budgetMs: 2500 });
    expect(rerankSettings({ KIMONO_SEMANTIC_RERANK_CANDIDATES: '8', KIMONO_SEMANTIC_RERANK_TOKENS: '256',
      KIMONO_SEMANTIC_RERANK_BUDGET_MS: '900' })).toMatchObject({ candidates: 8, tokens: 256, budgetMs: 900 });
    expect(() => rerankSettings({ KIMONO_SEMANTIC_RERANK_CANDIDATES: '21' })).toThrow('1-20');
    expect(() => rerankSettings({ KIMONO_SEMANTIC_RERANK_TOKENS: '512' })).toThrow('16-256');
    expect(() => rerankSettings({ KIMONO_SEMANTIC_RERANK_BUDGET_MS: '0' })).toThrow('50-60000');
  });
});

describe('rerankHits', () => {
  it('reorders only the first candidates by D0 rank fused with the cross-encoder rank, the others after them', async () => {
    const at = await root();
    await install(at);
    const scorer = vi.fn<RerankScorer>(async (_directory, _query, passages) => passages.map((_, index) => index === 1 ? 0.9 : index === 0 ? 0 : 0.5 - index / 100));
    const input = hits(25);
    const { results, outcome } = await rerankHits(at, 'which file', input, settings(), scorer);
    expect(scorer).toHaveBeenCalledTimes(1);
    const [directory, query, passages, tokens] = scorer.mock.calls[0]!;
    expect(directory).toBe(rerankModelDirectory(at, 'bge-reranker-v2-m3'));
    expect(query).toBe('which file');
    expect(passages).toHaveLength(20);
    expect(passages[0]).toBe(rerankPassage(input[0]!));
    expect(tokens).toBe(128);
    expect(results).toHaveLength(25);
    // Fusion 1 / (10 + D0 rank) + 1 / (10 + cross-encoder rank): the D0 head, judged worst, drops to sixth.
    expect(results[0]).toMatchObject({ path: 'src/file1.ts', score: 0.1742,
      scoreDetails: { text: 1, rerank: 0.9, rerankRank: 1, d0: 0.99, d0Rank: 2 } });
    expect(results.slice(1, 7).map(hit => hit.path)).toEqual(['src/file2.ts', 'src/file3.ts', 'src/file4.ts', 'src/file5.ts',
      'src/file0.ts', 'src/file6.ts']);
    expect(results.slice(20).map(hit => hit.path)).toEqual(input.slice(20).map(hit => hit.path));
    expect(outcome).toMatchObject({ status: 'applied', candidates: 20, tokens: 128, firstFromRank: 2,
      model: `bge-reranker-v2-m3@${rerankModel('rerank').revision}` });
  });

  it('keeps the D0 order and says why when the model is missing, fails, returns bad scores or exceeds the budget', async () => {
    const at = await root();
    const input = hits(5);
    const never = vi.fn<RerankScorer>();
    const missing = await rerankHits(at, 'q', input, settings(), never);
    expect(missing.results).toEqual(input);
    expect(missing.outcome).toMatchObject({ status: 'model-missing', install: expect.stringContaining('aikido_models install model=bge-reranker-v2-m3 confirmed=true') });
    expect(missing.outcome.install).toContain('Apache-2.0');
    expect(never).not.toHaveBeenCalled();

    await install(at);
    const failed = await rerankHits(at, 'q', input, settings(), async () => { throw new Error('ONNX exploded'); });
    expect(failed.results).toEqual(input);
    expect(failed.outcome).toMatchObject({ status: 'error', error: 'ONNX exploded' });

    const invalid = await rerankHits(at, 'q', input, settings(), async () => [0.1]);
    expect(invalid.results).toEqual(input);
    expect(invalid.outcome.status).toBe('error');

    let aborted = false;
    const slow: RerankScorer = (_directory, _query, passages, _tokens, signal) => new Promise(resolve => {
      signal.addEventListener('abort', () => { aborted = true; });
      setTimeout(() => resolve(passages.map(() => 1)), 400);
    });
    const late = await rerankHits(at, 'q', input, settings({ budgetMs: 50 }), slow);
    expect(late.results).toEqual(input);
    expect(late.outcome).toMatchObject({ status: 'timeout', budgetMs: 50 });
    expect(late.outcome.ms).toBeLessThan(400);
    expect(aborted).toBe(true);

    const single = await rerankHits(at, 'q', hits(1), settings(), never);
    expect(single.outcome.status).toBe('skipped');
    expect(never).not.toHaveBeenCalled();
  });

  it('cuts long passages before they reach the process', () => {
    expect(rerankPassage({ path: 'a.md', excerpt: 'x'.repeat(10_000) })).toHaveLength(4096);
    expect(rerankPassage({ path: 'src/a.ts', excerpt: 'export const a = 1;' })).toBe('src/a.ts\nexport const a = 1;');
  });
});

describe('search with the reranker asked for', () => {
  async function corpus() {
    const at = await root();
    await writeFile(path.join(at, 'auth.ts'), 'export function rotateCredentials() {\n  return "database credentials rotated";\n}\n');
    await writeFile(path.join(at, 'notes.md'), '# Notes\n\nCredentials of the database are rotated monthly.\n');
    vi.stubEnv('KIMONO_CACHE_DIR', path.join(path.dirname(at), 'cache'));
    const knowledge = new AikidoKnowledgeBase(at, false, corpusConfig({ mode: 'rag' }));
    await knowledge.initialize();
    const search = async (options: Record<string, unknown>) => JSON.parse(await runtimeFor(knowledge).call('aikido_search',
      { query: 'database credentials rotated', mode: 'text', ...options }));
    return { at, knowledge, search };
  }

  /** A stand-in for `kimono-semantic --rerank`: answers each request with increasing scores and counts requests. */
  async function fakeBinary(at: string): Promise<string> {
    const directory = path.dirname(at);
    const binary = path.join(directory, `fake-rerank-${path.basename(directory)}.mjs`);
    await writeFile(binary, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  appendFileSync(${JSON.stringify(path.join(directory, 'requests'))}, 'x');
  process.stdout.write(JSON.stringify({ id: request.id, ok: true, scores: request.passages.map((_, index) => index) }) + '\\n');
}
`);
    await chmod(binary, 0o755);
    vi.stubEnv('KIMONO_SEMANTIC_BIN', binary);
    return path.join(directory, 'requests');
  }

  it('never fails: without the model the D0 order is kept and every detail level says so in metadata.rerank', async () => {
    const { search } = await corpus();
    const off = await search({ detail: 'locations' });
    expect(off.rerank).toBeUndefined();
    vi.stubEnv('KIMONO_SEMANTIC_RERANK', 'true');
    const asked = await search({ detail: 'locations' });
    expect(asked.results.map((item: { path: string }) => item.path)).toEqual(off.results.map((item: { path: string }) => item.path));
    expect(asked.rerank).toMatchObject({ status: 'model-missing', model: expect.stringContaining('bge-reranker-v2-m3'), order: 'D0',
      reason: expect.stringContaining('aikido_models install model=bge-reranker-v2-m3 confirmed=true') });
    expect(asked.rerank.ms).toEqual(expect.any(Number));
    expect((await search({})).rerank).toMatchObject({ status: 'model-missing', order: 'D0' });
    const excerpts = await search({ detail: 'excerpts' });
    expect(excerpts.rerank).toMatchObject({ status: 'model-missing' });
    // The search option wins over the variable, both ways.
    expect((await search({ rerank: false })).rerank).toBeUndefined();
    vi.stubEnv('KIMONO_SEMANTIC_RERANK', 'false');
    expect((await search({ rerank: true })).rerank).toMatchObject({ status: 'model-missing' });
  });

  it('rejects rerank where there is no planned ranking to reorder', async () => {
    const { search } = await corpus();
    await expect(search({ mode: 'literal', rerank: true })).rejects.toThrow('rerank requires');
    await expect(search({ rerank: 'yes' })).rejects.toThrow('rerank must be boolean');
    expect((await search({ mode: 'literal', rerank: false })).results.length).toBeGreaterThan(0);
  });

  it('caches by reranker setting and never caches a degraded reranker', async () => {
    const { at, knowledge, search } = await corpus();
    const requests = await fakeBinary(at);
    const count = () => readFile(requests, 'utf8').then(value => value.length, () => 0);
    // Missing model: degraded, so not cached; installed afterwards, the same search is reranked.
    expect((await search({ rerank: true })).rerank.status).toBe('model-missing');
    await install(at);
    const status = JSON.parse(await runtimeFor(knowledge).call('aikido_models', { operation: 'status' }));
    expect(status.rerankers).toEqual([expect.objectContaining({ id: 'bge-reranker-v2-m3', license: 'Apache-2.0', installed: true })]);
    const applied = await search({ rerank: true });
    expect(applied.rerank).toMatchObject({ status: 'applied', candidates: 2, firstFromRank: expect.any(Number) });
    expect(await count()).toBe(1);
    // Applied: cached under the reranker setting; the same search without it is not served from that entry.
    expect((await search({ rerank: true })).rerank.status).toBe('applied');
    expect(await count()).toBe(1);
    expect((await search({})).rerank).toBeUndefined();
    // Another guard (budget) is another key.
    vi.stubEnv('KIMONO_SEMANTIC_RERANK_BUDGET_MS', '60000');
    expect((await search({ rerank: true })).rerank.status).toBe('applied');
    expect(await count()).toBe(2);
  });
});
