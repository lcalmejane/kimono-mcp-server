import { afterAll, expect, it, vi } from 'vitest';
import { rerankModelDirectory, rerankModelInstalled } from '../src/embedding-models.js';
import { rerankHits, rerankSettings, shutdownRerankWorkers } from '../src/rerank.js';
import { embeddedNativeEnvironment } from './native-env.js';

// Opt-in: KIMONO_TEST_RERANK_MODELS_DIR names a models directory where `aikido_models install model=rerank` was run,
// and KIMONO_SEMANTIC_BIN_REAL a kimono-semantic built from this tree (it has the --rerank subcommand).
const modelsDir = process.env.KIMONO_TEST_RERANK_MODELS_DIR;
const binary = process.env.KIMONO_SEMANTIC_BIN_REAL;
const native = modelsDir && binary ? await embeddedNativeEnvironment() : undefined;
afterAll(() => shutdownRerankWorkers());

it.skipIf(!native)('the real cross-encoder scores the answering passage highest, in English and in French', async () => {
  if (native?.ORT_DYLIB_PATH) vi.stubEnv('ORT_DYLIB_PATH', native.ORT_DYLIB_PATH);
  vi.stubEnv('KIMONO_SEMANTIC_BIN', binary!);
  vi.stubEnv('KIMONO_MODELS_DIR', modelsDir!);
  const root = '/nonexistent-kimono-root';
  expect(await rerankModelInstalled(root, 'bge-reranker-v2-m3')).toBe(true);
  expect(rerankModelDirectory(root, 'bge-reranker-v2-m3').startsWith(modelsDir!)).toBe(true);
  const settings = { ...rerankSettings({}, true), budgetMs: 60_000 };
  const hits = [
    { path: 'docs/cooking.md', line: 1, excerpt: 'Bake the bread for forty minutes at 200 degrees.', score: 0.9 },
    { path: 'src/auth.ts', line: 1, excerpt: 'export function rotateCredentials(db: Database) { db.rotatePassword(); }', score: 0.5 },
    { path: 'docs/garden.md', line: 1, excerpt: 'Water the tomatoes every evening in summer.', score: 0.4 },
  ];
  const crossEncoder = (results: Array<{ path: string; scoreDetails?: object }>) => Object.fromEntries(results.map(hit =>
    [hit.path, (hit.scoreDetails as { rerank: number }).rerank]));
  const english = await rerankHits(root, 'how are database credentials rotated', hits, settings);
  expect(english.outcome.status, english.outcome.error).toBe('applied');
  const en = crossEncoder(english.results);
  expect(en['src/auth.ts']).toBeGreaterThan(Math.max(en['docs/cooking.md']!, en['docs/garden.md']!));
  // Fused with D0: rank 2 in D0 and 1 for the cross-encoder ties the D0 head ranked 2 by it; the tie keeps D0.
  expect(english.results.map(hit => hit.path).slice(0, 2).sort()).toEqual(['docs/cooking.md', 'src/auth.ts']);
  const french = await rerankHits(root, 'combien de temps cuire le pain', hits, settings);
  expect(french.outcome.status).toBe('applied');
  const fr = crossEncoder(french.results);
  expect(fr['docs/cooking.md']).toBeGreaterThan(Math.max(fr['src/auth.ts']!, fr['docs/garden.md']!));
  expect(french.results[0]!.path).toBe('docs/cooking.md');
}, 120_000);
