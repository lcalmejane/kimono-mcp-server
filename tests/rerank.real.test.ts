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

it.skipIf(!native)('the real cross-encoder puts the answering passage first, in English and in French', async () => {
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
  const english = await rerankHits(root, 'how are database credentials rotated', hits, settings);
  expect(english.outcome.status, english.outcome.error).toBe('applied');
  expect(english.results[0]!.path).toBe('src/auth.ts');
  const french = await rerankHits(root, 'combien de temps cuire le pain', hits, settings);
  expect(french.outcome.status).toBe('applied');
  expect(french.results[0]!.path).toBe('docs/cooking.md');
  expect(french.results[0]!.score).toBeGreaterThan(french.results[1]!.score);
}, 120_000);
