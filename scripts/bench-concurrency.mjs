// Concurrency load test: several agents querying ONE Kimono server at the same time (HTTP transport, as in Docker).
//   node bench-concurrency.mjs --repo <kimono working tree> --models DIR --corpus-repo <git repo> [--label after]
//     [--agents 1,2,4,8] [--seconds 20] [--policy auto-speed] [--out DIR] [--no-maintenance]
// For each agent count, every agent opens its own MCP connection and sends, back to back for --seconds, a rotation of
// text, semantic and hybrid searches plus one `queries` batch of 3 every 5th call. Every query text is unique, and each
// level opens a fresh snapshot, so neither the search cache nor the query-vector cache answers instead of the engine.
// The "maintenance" variant replays each level while a writer touches 25 files every 3 s and asks for a semantic index
// update, as an editor and the watcher would. Measured per level: latency p50/p95/max per mode, calls per second,
// errors, and the peak RSS of the server process tree (sampled every 500 ms). No LLM is called; nothing is written to
// the corpus repository (the corpus is a `git archive` copy in a temporary directory).
// Environment passed through: KIMONO_* (pool settings), ORT_DYLIB_PATH, FGR_BIN, KIMONO_SEMANTIC_BIN.
import { execFile, spawn } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';

const exec = promisify(execFile);
const args = process.argv.slice(2);
const flag = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1]; };
const has = name => args.includes(name);
const repo = path.resolve(flag('--repo', process.cwd()));
const models = path.resolve(flag('--models'));
const corpusRepo = path.resolve(flag('--corpus-repo'));
const label = flag('--label', 'run');
const agentLevels = flag('--agents', '1,2,4,8').split(',').map(Number);
const seconds = Number(flag('--seconds', '20'));
const policy = flag('--policy', 'auto-speed');
const out = path.resolve(flag('--out', path.join(repo, 'benchmarks', 'results')));
const maintenance = !has('--no-maintenance');

const sdk = path.join(repo, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'client');
const { Client } = await import(path.join(sdk, 'index.js'));
const { StreamableHTTPClientTransport } = await import(path.join(sdk, 'streamableHttp.js'));

const round = (v, d = 1) => v === null || v === undefined || Number.isNaN(v) ? null : Number(v.toFixed(d));
const pct = (values, p) => { if (!values.length) return null; const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(p / 100 * s.length) - 1)]; };
const freePort = () => new Promise((resolve, reject) => { const s = createServer(); s.listen(0, '127.0.0.1', () => {
  const { port } = s.address(); s.close(() => resolve(port)); }); s.on('error', reject); });

// ---- corpus and queries ----------------------------------------------------------------------------------------
const work = await mkdtemp(path.join(tmpdir(), 'kimono-concurrency-'));
const corpus = path.join(work, 'corpus'), cache = path.join(work, 'cache');
await mkdir(corpus, { recursive: true });
await exec('sh', ['-c', `git -C "${corpusRepo}" archive HEAD | tar -x -C "${corpus}"`], { maxBuffer: 1 << 26 });
const { stdout: corpusRev } = await exec('git', ['-C', corpusRepo, 'rev-parse', '--short', 'HEAD']);
const { stdout: engineRev } = await exec('git', ['-C', repo, 'rev-parse', '--short', 'HEAD']);

async function walk(dir, acc = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, acc); else if (/\.(ts|mjs|js|md)$/.test(entry.name)) acc.push(full);
  }
  return acc;
}
const files = await walk(corpus);
const identifiers = new Set();
for (const file of files.filter(f => /\.(ts|mjs|js)$/.test(f))) {
  for (const m of (await readFile(file, 'utf8')).matchAll(/export (?:async )?(?:function|class|const) ([A-Za-z_]\w{3,})/g)) identifiers.add(m[1]);
}
const names = [...identifiers].sort();
const templates = [
  name => `where is ${name} called`, name => `how does ${name} work`, name => `qui utilise ${name}`,
  name => `error handling around ${name}`, name => `configuration read by ${name}`, name => `tests covering ${name}`,
];
let cursor = 0;
const nextQuery = () => { const i = cursor++; return templates[i % templates.length](names[Math.floor(i / templates.length) % names.length]) + (i >= names.length * templates.length ? ` ${i}` : ''); };

// ---- server --------------------------------------------------------------------------------------------------------
const token = randomBytes(24).toString('hex');
const port = await freePort();
const passthrough = Object.fromEntries(Object.entries(process.env)
  .filter(([k]) => /^(PATH|HOME|KIMONO_[A-Z_]+|ORT_DYLIB_PATH|FGR_BIN)$/.test(k)));
const server = spawn(process.execPath, ['--import', 'tsx', path.join(repo, 'src', 'index.ts')], { cwd: repo,
  env: { ...passthrough, AIKIDO_ROOT: corpus, KIMONO_CORPUS_MODE: 'rag', KIMONO_CACHE_DIR: cache, KIMONO_MODELS_DIR: models,
    KIMONO_EMBEDDING_POLICY: policy, KIMONO_LOG_LEVEL: 'error', MCP_TRANSPORT: 'http', MCP_PORT: String(port),
    MCP_HOST: '127.0.0.1', MCP_AUTH_TOKEN: token }, stdio: ['ignore', 'ignore', 'pipe'] });
let serverLog = '';
server.stderr.on('data', c => { serverLog = (serverLog + c).slice(-4000); });
const url = new URL(`http://127.0.0.1:${port}/mcp`);

async function connect(name) {
  const client = new Client({ name, version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  await client.connect(transport);
  return client;
}
const payload = result => JSON.parse(result.content?.[0]?.text ?? '{}');
const errorOf = result => String(result.content?.[0]?.text ?? 'error').slice(0, 200);

for (let i = 0; ; i++) {
  try { const c = await connect('probe'); await c.close(); break; } catch {
    if (i > 240 || server.exitCode !== null) throw new Error(`server did not start: ${serverLog}`);
    await new Promise(r => setTimeout(r, 250));
  }
}
const admin = await connect('admin');
const call = (client, name, input, timeout = 600_000) => client.callTool({ name, arguments: input }, undefined, { timeout });
const started = performance.now();
for (const mode of ['literal', 'semantic']) {
  const r = await call(admin, 'aikido_index', { operation: 'update', mode }, 3_600_000);
  if (r.isError) throw new Error(`${mode} index: ${errorOf(r)}`);
}
const indexMs = performance.now() - started;

// ---- RSS sampling of the server tree -------------------------------------------------------------------------------
async function treeRssMb() {
  const { stdout } = await exec('ps', ['-axo', 'pid=,ppid=,rss=']);
  const rows = stdout.trim().split('\n').map(l => l.trim().split(/\s+/).map(Number));
  const tree = new Set([server.pid]);
  for (let grew = true; grew;) { grew = false; for (const [pid, ppid] of rows) if (tree.has(ppid) && !tree.has(pid)) { tree.add(pid); grew = true; } }
  return rows.filter(([pid]) => tree.has(pid)).reduce((s, [, , rss]) => s + rss, 0) / 1024;
}

// ---- one level -----------------------------------------------------------------------------------------------------
const MODES = ['text', 'semantic', 'hybrid'];
async function level(agents, withMaintenance) {
  const snap = payload(await call(admin, 'aikido_snapshot', { operation: 'begin' }));
  const clients = await Promise.all(Array.from({ length: agents }, (_, i) => connect(`agent-${i}`)));
  const samples = [];
  let peak = 0, stop = false, writes = 0, updates = 0;
  const sampler = (async () => { while (!stop) { peak = Math.max(peak, await treeRssMb()); await new Promise(r => setTimeout(r, 500)); } })();
  const writer = withMaintenance ? (async () => {
    const targets = files.filter(f => f.endsWith('.md') || f.endsWith('.ts'));
    while (!stop) {
      for (let k = 0; k < 25; k++) await appendFile(targets[(writes * 25 + k) % targets.length], `\n// concurrency bench edit ${writes}-${k}\n`);
      writes++;
      const r = await call(admin, 'aikido_index', { operation: 'update', mode: 'semantic' }, 600_000).catch(e => ({ isError: true, content: [{ text: String(e) }] }));
      if (!r.isError) updates++;
      await new Promise(res => setTimeout(res, 3000));
    }
  })() : Promise.resolve();
  const deadline = performance.now() + seconds * 1000;
  await Promise.all(clients.map(async (client, a) => {
    for (let n = 0; performance.now() < deadline; n++) {
      const batch = n % 5 === 4;
      const mode = MODES[(n + a) % MODES.length];
      const input = batch ? { snapshotId: snap.snapshotId, queries: [nextQuery(), nextQuery(), nextQuery()], mode: 'hybrid', limit: 5, maxBytes: 32768 }
        : { snapshotId: snap.snapshotId, query: nextQuery(), mode, limit: 10, maxBytes: 16384 };
      const t = performance.now();
      let ok = true, error = null;
      try { const r = await call(client, 'aikido_search', input, 120_000); if (r.isError) { ok = false; error = errorOf(r); } }
      catch (e) { ok = false; error = String(e).slice(0, 200); }
      samples.push({ kind: batch ? 'batch3' : mode, ms: performance.now() - t, ok, error });
    }
  }));
  stop = true;
  await Promise.all([sampler, writer]);
  await Promise.all(clients.map(c => c.close().catch(() => undefined)));
  await call(admin, 'aikido_snapshot', { operation: 'end', snapshotId: snap.snapshotId }).catch(() => undefined);
  const good = samples.filter(s => s.ok);
  const byKind = Object.fromEntries(['text', 'semantic', 'hybrid', 'batch3'].map(k => {
    const ms = good.filter(s => s.kind === k).map(s => s.ms);
    return [k, { n: ms.length, p50: round(pct(ms, 50)), p95: round(pct(ms, 95)), max: round(Math.max(...ms, 0)) }];
  }));
  const all = good.map(s => s.ms);
  return { agents, maintenance: withMaintenance, calls: samples.length, errors: samples.length - good.length,
    firstErrors: [...new Set(samples.filter(s => !s.ok).map(s => s.error))].slice(0, 3),
    callsPerSecond: round(samples.length / seconds, 2), p50: round(pct(all, 50)), p95: round(pct(all, 95)),
    byKind, peakRssMb: round(peak, 0), maintenanceUpdates: updates };
}

const results = [];
try {
  // Untimed warm-up: loads both embedding models.
  { const s = payload(await call(admin, 'aikido_snapshot', { operation: 'begin' }));
    for (const mode of MODES) await call(admin, 'aikido_search', { snapshotId: s.snapshotId, query: 'warm-up search', mode, limit: 5 });
    await call(admin, 'aikido_snapshot', { operation: 'end', snapshotId: s.snapshotId }); }
  for (const withMaintenance of maintenance ? [false, true] : [false]) {
    for (const agents of agentLevels) {
      const r = await level(agents, withMaintenance);
      results.push(r);
      console.error(`${label} agents=${agents} maint=${withMaintenance}: ${r.calls} calls, ${r.callsPerSecond}/s, p50 ${r.p50} ms, p95 ${r.p95} ms, errors ${r.errors}, rss ${r.peakRssMb} MB`);
    }
  }
} finally {
  await admin.close().catch(() => undefined);
  server.kill('SIGTERM');
  await new Promise(r => setTimeout(r, 1500));
  await rm(work, { recursive: true, force: true });
}

const pools = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^KIMONO_(SEMANTIC|SEARCH|GREP|EXPAND|FGR)_(?!BIN$)/.test(k)));
const report = { label, engine: engineRev.trim(), corpus: { repo: path.basename(corpusRepo), rev: corpusRev.trim(), files: files.length },
  policy, seconds, indexMs: round(indexMs, 0), pools, cpus: (await import('node:os')).cpus().length, results };
await mkdir(out, { recursive: true });
await writeFile(path.join(out, `concurrency-${label}.json`), JSON.stringify(report, null, 2) + '\n');
const md = [`# Concurrency load test — ${label}`, '',
  `Engine \`${report.engine}\`, corpus ${report.corpus.repo}@${report.corpus.rev} (${report.corpus.files} files), policy ${policy}, ${report.cpus} CPUs, ${seconds} s per level. Pools: ${JSON.stringify(pools)}.`, '',
  '| Agents | Maintenance | Calls/s | p50 ms | p95 ms | text p95 | semantic p95 | hybrid p95 | batch×3 p95 | Errors | Peak RSS MB |',
  '|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ...results.map(r => `| ${r.agents} | ${r.maintenance ? 'yes' : 'no'} | ${r.callsPerSecond} | ${r.p50} | ${r.p95} | ${r.byKind.text.p95} | ${r.byKind.semantic.p95} | ${r.byKind.hybrid.p95} | ${r.byKind.batch3.p95} | ${r.errors} | ${r.peakRssMb} |`), ''].join('\n');
await writeFile(path.join(out, `concurrency-${label}.md`), md);
console.log(md);
