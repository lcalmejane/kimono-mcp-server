import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { analyzeFiles, type FileAnalysis } from '../src/semantic.js';
import { nativeAnalyzer } from './native-env.js';

const directories: string[] = [];
const saved = Object.fromEntries(['KIMONO_SEMANTIC_BIN', 'KIMONO_SEMANTIC_PERSISTENT_WORKER']
  .map(name => [name, process.env[name]]));
afterEach(async () => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

/** One-shot fake: records each request and answers one analysis per document, with the context paths it received. */
async function fakeBinary(answer = 'valid') {
  const root = await mkdtemp(path.join(tmpdir(), 'kimono-analyze-test-'));
  directories.push(root);
  const binary = path.join(root, 'fake-semantic');
  const log = path.join(root, 'requests.jsonl');
  await writeFile(binary, `#!/usr/bin/env node
const fs = require('node:fs');
const request = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(request) + '\\n');
if (${JSON.stringify(answer)} === 'invalid') { process.stdout.write(JSON.stringify({ analyses: [{ path: 'a' }] })); process.exit(0); }
const signature = ${JSON.stringify(answer)} === 'large' ? 'x'.repeat(5 * 1024 * 1024) : undefined;
process.stdout.write(JSON.stringify({ analyses: request.documents.map(document => ({
  path: document.path, language: 'typescript.typescript',
  symbols: [{ name: document.path.replace(/\\W/g, '_'), kind: 'function', range: { start: 1, end: 1 }, signature }],
  references: (request.context ?? []).map(file => ({ to: [file.path], kind: 'call', confidence: 'name', line: 1 })),
})) }));
`);
  await chmod(binary, 0o700);
  process.env.KIMONO_SEMANTIC_BIN = binary;
  process.env.KIMONO_SEMANTIC_PERSISTENT_WORKER = 'true';
  return { root, requests: async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)) };
}

describe('analyzeFiles', () => {
  it('runs one-shot without a model even when the persistent worker is enabled', async () => {
    const fake = await fakeBinary();
    const analyses = await analyzeFiles([{ path: 'src/a.ts', content: 'export function a() {}' }],
      { cwd: fake.root, files: ['src/a.ts', 'src/b.ts'] });
    expect(analyses).toEqual([expect.objectContaining({ path: 'src/a.ts', language: 'typescript.typescript' })]);
    const [request] = await fake.requests();
    expect(request).toMatchObject({ operation: 'analyze', files: ['src/a.ts', 'src/b.ts'], context: [] });
    expect(request).not.toHaveProperty('model');
  });

  it('gives every batch the symbols of the others when the documents need several requests', async () => {
    const fake = await fakeBinary();
    const documents = ['a', 'b', 'c'].map(name => ({ path: `src/${name}.ts`, content: 'x'.repeat(10) }));
    const analyses = await analyzeFiles(documents, { cwd: fake.root, batchBytes: 15,
      context: [{ path: 'lib/outside.ts', symbols: [] }] });
    const requests = await fake.requests();
    expect(requests).toHaveLength(6);
    // First the symbols alone, then every batch with those of the others.
    expect(requests.map(request => !!request.symbolsOnly)).toEqual([true, true, true, false, false, false]);
    expect(requests.slice(3).every(request => request.files.length === 3)).toBe(true);
    expect(analyses.map(analysis => analysis.path)).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    expect(analyses[0].references.map(reference => reference.to[0]).sort())
      .toEqual(['lib/outside.ts', 'src/b.ts', 'src/c.ts']);
    expect(requests[3].context.find((file: { path: string }) => file.path === 'src/b.ts').symbols)
      .toEqual([{ name: 'src_b_ts', kind: 'function', range: { start: 1, end: 1 } }]);
  });

  it('reads an answer several times larger than its sources', async () => {
    const fake = await fakeBinary('large');
    const [analysis] = await analyzeFiles([{ path: 'src/a.ts', content: '' }], { cwd: fake.root });
    expect(JSON.stringify(analysis).length).toBeGreaterThan(4 * 1024 * 1024);
  });

  it('rejects a malformed native answer', async () => {
    const fake = await fakeBinary('invalid');
    await expect(analyzeFiles([{ path: 'a.ts', content: '' }], { cwd: fake.root }))
      .rejects.toThrow('Invalid semantic file analysis');
  });
});

const fixtures = path.resolve('tests/fixtures/code-graph');

async function walk(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(entry => entry.isDirectory()
    ? walk(path.join(directory, entry.name)) : Promise.resolve([path.join(directory, entry.name)])));
  return nested.flat();
}

describe.skipIf(!nativeAnalyzer)('native analyze on the code-graph/1 fixtures', () => {
  it('reproduces every expected file analysis', async () => {
    process.env.KIMONO_SEMANTIC_BIN = nativeAnalyzer;
    const languages = await readdir(fixtures);
    expect(languages.length).toBe(15);
    for (const language of languages) {
      const repo = path.join(fixtures, language, 'repo');
      const files = (await walk(repo)).map(file => path.relative(repo, file).split(path.sep).join('/')).sort();
      const documents = await Promise.all(files.map(async file => ({ path: file, content: await readFile(path.join(repo, file), 'utf8') })));
      const analyses = await analyzeFiles(documents, { cwd: repo, files });
      const expectedDirectory = path.join(fixtures, language, 'expected/analysis');
      const expected: FileAnalysis[] = await Promise.all((await walk(expectedDirectory))
        .map(async file => JSON.parse(await readFile(file, 'utf8')).analysis));
      const byPath = (left: FileAnalysis, right: FileAnalysis) => left.path.localeCompare(right.path);
      expect({ language, analyses: [...analyses].sort(byPath) })
        .toEqual({ language, analyses: [...expected].sort(byPath) });
    }
  }, 120_000);
});
