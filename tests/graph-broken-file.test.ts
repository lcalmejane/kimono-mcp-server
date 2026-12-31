// A file on which the analyser dies is left out of the graph alone, and comes back once corrected.
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { corpusConfig } from '../src/corpus-config.js';
import { graphToolsFor } from '../src/graph-tools.js';
import { AikidoKnowledgeBase } from '../src/knowledge.js';
import { runtimeFor } from '../src/runtime-tools.js';
import { nativeAnalyzer } from './native-env.js';

describe.skipIf(!nativeAnalyzer)('a file that breaks the analyser', () => {
  let scratch: string;
  let root: string;
  let knowledge: AikidoKnowledgeBase | undefined;
  const call = async (name: string, input: Record<string, unknown>) => JSON.parse(await runtimeFor(knowledge!).call(name, input));
  const graph = (input: Record<string, unknown>) => call('aikido_graph', input);
  const write = (file: string, content: string) => writeFile(path.join(root, file), content);
  /** The real analyser, behind a program that dies when `guilty` (a JavaScript test on the request) holds. */
  const analyser = async (guilty: string) => {
    const file = path.join(scratch, 'analyser.mjs');
    await writeFile(file, `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const request = process.argv[2]?.endsWith('.json') ? readFileSync(process.argv[2], 'utf8') : '';
if (${guilty}) process.kill(process.pid, 'SIGKILL');
process.exit(spawnSync(${JSON.stringify(nativeAnalyzer)}, process.argv.slice(2), { stdio: 'inherit' }).status ?? 1);
`);
    await chmod(file, 0o755);
    vi.stubEnv('KIMONO_SEMANTIC_BIN', file);
  };

  beforeEach(async () => {
    scratch = await mkdtemp(path.join(process.cwd(), '.local-graph-broken-'));
    root = path.join(scratch, 'project');
    await mkdir(root);
    vi.stubEnv('KIMONO_CACHE_DIR', path.join(scratch, 'cache'));
    vi.stubEnv('KIMONO_SNAPSHOT_SCOPE', 'call');
    vi.stubEnv('KIMONO_SEMANTIC_PERSISTENT_WORKER', 'false');
    await write('a.ts', "import { helper } from './b.js';\nimport { odd } from './odd.js';\nexport function run() { helper(); odd(); }\n");
    await write('b.ts', 'export function helper() {}\n');
    await write('odd.ts', "import { helper } from './b.js';\nexport function odd() { helper(); } // DEADLY\n");
    knowledge = new AikidoKnowledgeBase(root, false, corpusConfig({ mode: 'rag' }));
    await knowledge.initialize();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    if (knowledge) graphToolsFor(knowledge).close();
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('is named, and the links of the others stay', async () => {
    await analyser("request.includes('DEADLY')");
    expect((await graph({ operation: 'tree' })).leftOut).toEqual(['odd.ts']);
    const callers = async () => (await graph({ operation: 'backlinks', path: 'b.ts#helper', edge: ['calls'] }))
      .edges.map((edge: { from: string }) => edge.from).sort();
    expect(await callers()).toEqual(['a.ts#run']);
    for (const operation of ['focus', 'links', 'impact']) {
      expect((await graph({ operation, path: 'odd.ts' })).leftOut, operation).toEqual(['odd.ts']);
      expect((await graph({ operation, path: 'a.ts' })).leftOut, operation).toBeUndefined();
    }
    await write('odd.ts', "import { helper } from './b.js';\nexport function odd() { helper(); }\n");
    await call('aikido_index', { operation: 'update', mode: 'literal' });
    expect((await graph({ operation: 'tree' })).leftOut).toBeUndefined();
    expect(await callers()).toEqual(['a.ts#run', 'odd.ts#odd']);
  });

  it('is not blamed when the analyser itself is broken', async () => {
    await analyser('true');
    await expect(graph({ operation: 'tree' })).rejects.toThrow();
  });
});
