#!/usr/bin/env node
// Calls and bytes per search task, with and without aikido_search pack (lot K7, plan-kimono-code-graph §7.4).
//   npx tsx scripts/bench-pack.mjs [--cases FILE] [--ids a,b,c] [--mode text] [--pack-bytes N] [--out FILE]
// Same frozen corpus as scripts/bench-code-graph.mjs (Kimono's sources at the cases file's corpusRef). Each task is
// played by a scripted agent until the expected code is in hand (expected line range received as text, or, for
// graph tasks, every expected file named):
//   K0 protocol — aikido_search compact (limit 10), then aikido_file ranges of the hit ranges (±10 lines) of the
//                 files 1-3, 4-6, 7-10, one call per group;
//   pack       — aikido_search pack=true (default maxBytes), then, while needed, aikido_file ranges (±10 lines) on
//                `more`, then on the `others` hits of the files 1-3, 4-6, 7-10, one call per group.
// Needs KIMONO_SEMANTIC_BIN (native analyze, for snap=symbol and the graph); no embedding model (text mode).
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const exec = promisify(execFile);
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = name => { const index = args.indexOf(name); return index < 0 ? undefined : args.splice(index, 2)[1]; };
const casesFile = path.resolve(flag('--cases') ?? path.join(repository, 'benchmarks', 'code-graph-cases.json'));
const ids = (flag('--ids') ?? 'query-terms-en,bearer-auth-en,shutdown-signals-en,checkpoint-commit-en,callers-principal-fr,concept-overlay-en').split(',');
const mode = flag('--mode') ?? 'text';
const out = flag('--out');
const packBytes = flag('--pack-bytes');

const definition = JSON.parse(await readFile(casesFile, 'utf8'));
const cases = ids.map(id => definition.cases.find(item => item.id === id) ?? (() => { throw new Error(`Unknown case ${id}`); })());

const payload = result => JSON.parse((result.content ?? []).find(item => item.type === 'text')?.text ?? '{}');
const bytesOf = result => Buffer.byteLength((result.content ?? []).find(item => item.type === 'text')?.text ?? '');

/** Progress of a task: expected ranges received as text, expected files named. */
function tracker(expected) {
  const items = expected.map(item => typeof item === 'string' ? { path: item } : item);
  const texts = [];
  let named = '';
  return {
    text(file, start, end) { texts.push({ file, start, end }); },
    named(value) { named += JSON.stringify(value); },
    done() {
      return items.every(item => item.lines
        ? texts.some(text => text.file === item.path && text.start <= item.lines[1] && text.end >= item.lines[0])
        : named.includes(`"${item.path}`) || texts.some(text => text.file === item.path));
    },
  };
}

async function main() {
  const corpus = await mkdtemp(path.join(tmpdir(), 'kimono-pack-corpus-'));
  const archive = `${corpus}.tar`;
  await exec('git', ['-C', repository, 'archive', '--format=tar', '-o', archive, definition.corpusRef, '--', '.',
    ...(definition.corpusExclude ?? []).map(prefix => `:(exclude)${prefix}`)]);
  await exec('tar', ['-xf', archive, '-C', corpus]);
  await rm(archive, { force: true });
  const cache = await mkdtemp(path.join(tmpdir(), 'kimono-pack-cache-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|HOME|KIMONO_SEMANTIC_[A-Z_]+|ORT_DYLIB_PATH|FGR_BIN)$/.test(key)));
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--import', 'tsx', path.join(repository, 'src', 'index.ts')], cwd: repository,
    env: { ...env, AIKIDO_ROOT: corpus, KIMONO_CORPUS_MODE: 'rag', KIMONO_CACHE_DIR: cache, KIMONO_LOG_LEVEL: 'error', MCP_TRANSPORT: 'stdio' },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'kimono-pack-benchmark', version: '1.0.0' });
  const rows = [];
  try {
    await client.connect(transport);
    const call = async (name, input) => {
      const result = await client.callTool({ name, arguments: input }, undefined, { timeout: 600_000 });
      if (result.isError) throw new Error(`${name}: ${JSON.stringify(payload(result)).slice(0, 300)}`);
      return result;
    };
    await call('aikido_index', { operation: 'update', mode: 'literal' });
    const { snapshotId } = payload(await call('aikido_snapshot', { operation: 'begin' }));
    await call('aikido_graph', { operation: 'tree', snapshotId, maxFiles: 1 }); // builds the graph once, outside the counts

    for (const item of cases) {
      // K0 protocol.
      const k0 = { calls: 0, bytes: 0, done: false };
      let progress = tracker(item.expected);
      const searched = await call('aikido_search', { snapshotId, query: item.query, mode, detail: 'compact', limit: 10 });
      k0.calls++; k0.bytes += bytesOf(searched);
      const files = payload(searched).results ?? [];
      progress.named(files.map(file => file.path));
      for (const group of [files.slice(0, 3), files.slice(3, 6), files.slice(6, 10)]) {
        if (progress.done() || !group.length) break;
        const ranges = group.flatMap(file => file.ranges.map(([start, end]) => ({ path: file.path, startLine: start, endLine: end }))).slice(0, 50);
        const read = await call('aikido_file', { snapshotId, operation: 'ranges', ranges, contextLines: 10 });
        k0.calls++; k0.bytes += bytesOf(read);
        for (const passage of payload(read).passages ?? []) progress.text(passage.path, passage.startLine, passage.endLine);
      }
      k0.done = progress.done();

      // pack.
      const packed = { calls: 0, bytes: 0, done: false };
      progress = tracker(item.expected);
      const answer = await call('aikido_search', { snapshotId, query: item.query, mode, pack: true, ...(packBytes ? { maxBytes: Number(packBytes) } : {}) });
      packed.calls++; packed.bytes += bytesOf(answer);
      const value = payload(answer);
      progress.named({ items: value.items, others: value.others, neighbors: value.neighbors });
      for (const entry of value.items ?? []) if (entry.text !== undefined) {
        const [start, end] = entry.textLines ?? entry.lines;
        progress.text(entry.path, start, end);
      }
      // Follow-up as in the K0 protocol: `more`, then the other hits three files at a time.
      const others = value.others ?? [];
      const groups = [value.more ?? [], ...[0, 3, 6].map(start => others.slice(start, start + 3)
        .flatMap(file => file.ranges.map(([startLine, endLine]) => ({ path: file.path, startLine, endLine }))))];
      for (const group of groups) {
        if (progress.done() || !group.length) continue;
        const read = await call('aikido_file', { snapshotId, operation: 'ranges', ranges: group.slice(0, 50), contextLines: 10 });
        packed.calls++; packed.bytes += bytesOf(read);
        for (const passage of payload(read).passages ?? []) progress.text(passage.path, passage.startLine, passage.endLine);
      }
      packed.done = progress.done();
      rows.push({ id: item.id, category: item.category, k0, pack: packed, via: value.via,
        k0Top: files.slice(0, 5).map(file => `${file.path}:${file.ranges.map(range => range.join('-')).join(',')}`),
        packItems: (value.items ?? []).map(entry => `${entry.path}:${entry.lines.join('-')}${entry.text === undefined ? '' : '*'}`) });
      console.error(`${item.id}: K0 ${k0.calls} calls ${k0.bytes} B ${k0.done ? 'ok' : 'miss'} · pack ${packed.calls} calls ${packed.bytes} B ${packed.done ? 'ok' : 'miss'}`);
    }
    await call('aikido_snapshot', { operation: 'end', snapshotId });
  } finally {
    await client.close().catch(() => undefined);
    await rm(corpus, { recursive: true, force: true });
    await rm(cache, { recursive: true, force: true });
  }
  const sum = (key, field) => rows.reduce((total, row) => total + row[key][field], 0);
  const report = { corpusRef: definition.corpusRef, mode, packBytes: packBytes ? Number(packBytes) : 16384, rows,
    totals: { k0: { calls: sum('k0', 'calls'), bytes: sum('k0', 'bytes'), done: rows.filter(row => row.k0.done).length },
      pack: { calls: sum('pack', 'calls'), bytes: sum('pack', 'bytes'), done: rows.filter(row => row.pack.done).length } } };
  if (out) await writeFile(path.resolve(out), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report.totals));
}

await main();
