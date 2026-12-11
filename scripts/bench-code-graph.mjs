// Code-graph reference benchmark (lot K0 of the code-graph plan), replayed unchanged at K2, K5, K6, K7 and K9.
//   npx tsx scripts/bench-code-graph.mjs --models DIR [--out benchmarks/results] [--label k0] [--runs 3] [--limit 10]
//     [--modes text,semantic,hybrid] [--policy auto-speed] [--cases benchmarks/code-graph-cases.json]
//     [--erag-questions FILE --erag-corpus DIR [--erag-types semantic]] [--rerank] [--warmup] [--no-enrich] [--corpus-dirs A,B]
//   --rerank asks every search for the optional reranker (D2, `rerank: true`; the model must be installed in --models)
//   and records whether an expected file was in the reranked pool (first KIMONO_SEMANTIC_RERANK_CANDIDATES passages, 20
//   by default), through one extra untimed search per case. --warmup runs one untimed search per mode first, so the
//   first measured call does not pay for loading the models. --no-enrich sends `enrich: false` (no glossary
//   expansion). A cases file with `corpusDirs` (directories relative to the repository, copied in order into one corpus)
//   is used as is instead of a frozen git archive; --corpus-dirs overrides that list, for example to swap a glossary
//   variant (benchmarks/glossary-cases.json: glossary-full with Parent and See also columns, glossary-flat without).
// No LLM is called. The engine under test is this working tree (src/ run through tsx, stdio MCP), so every lot measures
// its own code. The corpus is frozen: Kimono's sources at the cases file's corpusRef, extracted with git archive, so
// expected files and line ranges stay valid whatever the lot changes. Optional second suite: the EnterpriseRAG-Bench
// questions of the chosen types (default semantic), converted by enterprise-rag-cases.mjs. The dataset and the questions
// are never written to the repository; only aggregate figures are.
// Environment passed through: KIMONO_SEMANTIC_BIN, ORT_DYLIB_PATH, FGR_BIN, KIMONO_SEMANTIC_* (worker settings).
// Outputs: <out>/code-graph-<label>.json (bench-embedding results.json format, importable with
// `npm run bench:db -- import-embedding`) and <out>/code-graph-<label>.md. With --label baseline the Markdown is
// code-graph-baseline.md, the K0 reference.
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const exec = promisify(execFile);
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = name => { const index = args.indexOf(name); return index < 0 ? undefined : args.splice(index, 2)[1]; };
const toggle = name => { const index = args.indexOf(name); if (index >= 0) args.splice(index, 1); return index >= 0; };
const rerank = toggle('--rerank'), warmup = toggle('--warmup'), enrich = !toggle('--no-enrich');
const corpusDirs = flag('--corpus-dirs')?.split(',').filter(Boolean);
const rerankPool = Number(process.env.KIMONO_SEMANTIC_RERANK_CANDIDATES || 20);
const models = flag('--models'), out = path.resolve(flag('--out') ?? path.join(repository, 'benchmarks', 'results'));
const label = flag('--label') ?? 'baseline';
const runs = Number(flag('--runs') ?? 3), limit = Number(flag('--limit') ?? 10);
const modes = (flag('--modes') ?? 'text,semantic,hybrid').split(',');
const policy = flag('--policy') ?? 'auto-speed';
const casesFile = path.resolve(flag('--cases') ?? path.join(repository, 'benchmarks', 'code-graph-cases.json'));
const eragQuestions = flag('--erag-questions'), eragCorpus = flag('--erag-corpus');
const eragTypes = flag('--erag-types') ?? 'semantic';
const eragModes = (flag('--erag-modes') ?? 'semantic').split(',');
if (!models || !Number.isInteger(runs) || runs < 1 || !(limit > 0) || Boolean(eragQuestions) !== Boolean(eragCorpus)
  || [...modes, ...eragModes].some(mode => !['text', 'semantic', 'hybrid'].includes(mode)) || !/^[a-z0-9-]+$/.test(label)) {
  console.error('Usage: npx tsx scripts/bench-code-graph.mjs --models DIR [--out DIR] [--label NAME] [--runs N] [--limit N] '
    + '[--modes text,semantic,hybrid] [--policy auto-speed] [--cases FILE] [--erag-questions FILE --erag-corpus DIR [--erag-types semantic] [--erag-modes semantic]] [--rerank] [--warmup] [--no-enrich] [--corpus-dirs A,B]');
  process.exit(2);
}

const percentile = (values, share) => values.length
  ? [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.ceil(values.length * share) - 1)] : null;
const median = values => values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] : null;
const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
const round = (value, digits = 3) => value === null || value === undefined ? null : Number(value.toFixed(digits));
const payloadOf = result => {
  if (result.structuredContent) return result.structuredContent;
  const text = (result.content ?? []).find(item => item.type === 'text')?.text;
  try { return text ? JSON.parse(text) : { raw: text }; } catch { return { raw: text }; }
};
const errorOf = result => JSON.stringify(payloadOf(result)).slice(0, 400);

/** Ordered unique files of a compact search response, each with the line ranges it returned. */
function documentsOf(value) {
  const files = new Map();
  for (const item of value.results ?? []) {
    if (!item || typeof item.path !== 'string') continue;
    const ranges = files.get(item.path) ?? [];
    for (const range of item.ranges ?? []) if (Array.isArray(range)) ranges.push([range[0], range[1] ?? range[0]]);
    if (typeof item.line === 'number') ranges.push([item.line, item.endLine ?? item.line]);
    files.set(item.path, ranges);
  }
  return [...files].map(([file, ranges]) => ({ path: file, ranges }));
}

const normalizeExpected = expected => expected.map(item => typeof item === 'string' ? { path: item } : item);
const overlaps = (ranges, [start, end]) => ranges.some(([a, b]) => a <= end && b >= start);

/** Scores one response: first relevant rank, recall@limit over expected files, and line hit for ranged expectations. */
function score(documents, expected) {
  const ranks = expected.map(item => documents.findIndex(document => document.path === item.path || (item.path.endsWith('/') && document.path.startsWith(item.path))));
  const found = ranks.filter(rank => rank >= 0);
  const ranged = expected.map((item, index) => ({ item, rank: ranks[index] })).filter(({ item }) => item.lines);
  const lineHit = ranged.length ? ranged.some(({ item, rank }) => rank >= 0 && overlaps(documents[rank].ranges, item.lines)) : null;
  return { firstRelevantRank: found.length ? Math.min(...found) + 1 : null,
    recall: expected.length ? found.length / expected.length : null, lineHit };
}

function summarize(rows) {
  const good = rows.filter(row => row.ok);
  const lineRows = good.filter(row => row.lineHit !== null);
  return {
    queries: rows.length, failed: rows.length - good.length,
    hitAt1: good.filter(row => row.firstRelevantRank === 1).length,
    hitAt3: good.filter(row => row.firstRelevantRank && row.firstRelevantRank <= 3).length,
    hitAt10: good.filter(row => row.firstRelevantRank).length,
    mrr: round(mean(good.map(row => row.firstRelevantRank ? 1 / row.firstRelevantRank : 0))),
    recall: round(mean(good.map(row => row.recall ?? 0))),
    lineHitAt10: lineRows.filter(row => row.lineHit).length, lineCases: lineRows.length,
    firstCallMs: round(good[0]?.coldMs ?? null, 1), medianMs: round(median(good.map(row => row.coldMs)), 1),
    p95Ms: round(percentile(good.map(row => row.coldMs), 0.95), 1),
    meanMs: round(mean(good.map(row => row.coldMs)), 1), warmMs: round(median(good.map(row => row.warmMs).filter(value => value !== null)), 2),
    medianBytes: median(good.map(row => row.bytes)), meanBytes: round(mean(good.map(row => row.bytes)), 0),
    meanTokens: round(mean(good.map(row => row.bytes / 4)), 0),
    ...(rerank ? {
      // Reranker outcome of the measured (cold) call, and an expected file within reach of the reranker.
      rerankApplied: good.filter(row => row.rerank === 'applied').length,
      rerankStatuses: Object.fromEntries([...new Set(good.map(row => row.rerank ?? 'none'))]
        .map(status => [status, good.filter(row => (row.rerank ?? 'none') === status).length])),
      rerankMedianMs: round(median(good.map(row => row.rerankMs).filter(value => typeof value === 'number')), 1),
      inPool: good.filter(row => row.inPool).length,
    } : {}),
  };
}

/** Starts this working tree's server on a corpus, indexes it, runs every case in every mode, and stops it. */
async function runSuite(name, corpus, cases, suiteModes) {
  const cache = await mkdtemp(path.join(tmpdir(), `kimono-bench-${name}-`));
  const passthrough = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => /^(PATH|HOME|KIMONO_SEMANTIC_[A-Z_]+|ORT_DYLIB_PATH|FGR_BIN)$/.test(key)));
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--import', 'tsx', path.join(repository, 'src', 'index.ts')], cwd: repository,
    env: { ...passthrough, AIKIDO_ROOT: corpus, KIMONO_CORPUS_MODE: 'rag', KIMONO_CACHE_DIR: cache,
      KIMONO_MODELS_DIR: path.resolve(models), KIMONO_EMBEDDING_POLICY: policy, KIMONO_LOG_LEVEL: 'error', MCP_TRANSPORT: 'stdio' },
    stderr: 'pipe',
  });
  let diagnostics = '';
  transport.stderr?.on('data', chunk => { diagnostics = (diagnostics + String(chunk)).slice(-4000); });
  const client = new Client({ name: 'kimono-code-graph-benchmark', version: '1.0.0' });
  const call = (tool, input, timeout = 120_000) => client.callTool({ name: tool, arguments: input }, undefined, { timeout });
  const report = { policy: `${name}:${policy}`, error: null, modes: {}, rows: {} };
  const started = performance.now();
  let snapshot = null;
  try {
    await client.connect(transport);
    await client.listTools();
    report.startupMs = round(performance.now() - started, 1);
    let began = performance.now();
    const lexical = await call('aikido_index', { operation: 'update', mode: 'literal' }, 900_000);
    if (lexical.isError) throw new Error(`lexical index failed: ${errorOf(lexical)}`);
    report.lexicalIndexMs = round(performance.now() - began, 1);
    if (suiteModes.some(mode => mode !== 'text')) {
      began = performance.now();
      const semantic = await call('aikido_index', { operation: 'update', mode: 'semantic' }, 3_600_000);
      if (semantic.isError) throw new Error(`semantic index failed: ${errorOf(semantic)}`);
      report.semanticIndexMs = round(performance.now() - began, 1);
      report.semanticStatus = payloadOf(await call('aikido_index', { operation: 'status', mode: 'semantic' }));
    }
    let snapshotAt = 0;
    // Snapshots expire after 15 minutes: renew well before, outside any timed call.
    const snapshotId = async () => {
      if (snapshot && performance.now() - snapshotAt < 10 * 60_000) return snapshot.snapshotId;
      if (snapshot) await call('aikido_snapshot', { operation: 'end', snapshotId: snapshot.snapshotId }).catch(() => undefined);
      snapshot = payloadOf(await call('aikido_snapshot', { operation: 'begin' }));
      if (!snapshot.snapshotId) throw new Error(`snapshot failed: ${JSON.stringify(snapshot).slice(0, 300)}`);
      snapshotAt = performance.now();
      return snapshot.snapshotId;
    };
    for (const mode of suiteModes) {
      if (warmup) {
        // Untimed: loads the embedding model (and the reranker) before the first measured call.
        const result = await call('aikido_search', { snapshotId: await snapshotId(), query: 'warm-up search of the benchmark', mode,
          detail: 'compact', limit, ...(rerank ? { rerank: true } : {}), ...(enrich ? {} : { enrich: false }) });
        if (result.isError) throw new Error(`warm-up failed: ${errorOf(result)}`);
      }
      const rows = [];
      for (const item of cases) {
        const expected = normalizeExpected(item.expected);
        let value = null, error = null, coldMs = null;
        const warm = [];
        // Run 1 is the real cost (query embedding and search); later runs hit the search cache.
        for (let run = 0; run < runs && !error; run++) {
          const id = await snapshotId();
          const t = performance.now();
          const result = await call('aikido_search', { snapshotId: id, query: item.query, mode, detail: 'compact', limit, maxBytes: 131072,
            ...(rerank ? { rerank: true } : {}), ...(enrich ? {} : { enrich: false }) });
          const ms = performance.now() - t;
          if (result.isError) error = errorOf(result);
          else { value = payloadOf(result); if (run === 0) coldMs = ms; else warm.push(ms); }
        }
        const documents = error ? [] : documentsOf(value);
        let inPool = null;
        if (rerank && !error) {
          // Untimed: the files of the first `rerankPool` passages are the reranker's pool, whatever its order.
          const pooled = await call('aikido_search', { snapshotId: await snapshotId(), query: item.query, mode, detail: 'compact',
            limit: rerankPool, maxBytes: 131072, rerank: true, ...(enrich ? {} : { enrich: false }) });
          if (!pooled.isError) inPool = score(documentsOf(payloadOf(pooled)), expected).firstRelevantRank !== null;
        }
        rows.push({ ...(rerank ? { rerank: value?.rerank?.status ?? null, rerankMs: value?.rerank?.ms ?? null, inPool,
          ...(value?.rerank?.reason ? { rerankReason: String(value.rerank.reason).slice(0, 200) } : {}) } : {}), id: item.id ?? item.query, category: item.category ?? 'all', lang: item.lang ?? null, ok: !error, error,
          coldMs: round(coldMs, 1), warmMs: round(median(warm), 2), bytes: error ? 0 : Buffer.byteLength(JSON.stringify(value)),
          hits: documents.length, ...score(documents, expected), top: documents.slice(0, 3).map(document => document.path) });
      }
      report.modes[mode] = summarize(rows);
      report.rows[mode] = rows;
      console.error(`   ${name} ${mode}: hit@1 ${report.modes[mode].hitAt1}/${rows.length}, hit@10 ${report.modes[mode].hitAt10}, MRR ${report.modes[mode].mrr}`);
    }
  } catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    report.stderr = diagnostics.slice(-1500);
  } finally {
    if (snapshot) await call('aikido_snapshot', { operation: 'end', snapshotId: snapshot.snapshotId }).catch(() => undefined);
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
    await rm(cache, { recursive: true, force: true }).catch(() => undefined);
  }
  return report;
}

/** Extracts the frozen corpus (git archive of corpusRef, minus excluded prefixes) into a temporary directory. */
async function frozenCorpus(definition) {
  const directory = await mkdtemp(path.join(tmpdir(), 'kimono-code-corpus-'));
  if (localDirs) {
    // Bench-only corpus kept in the repository (no git ref): directories merged in order.
    for (const dir of localDirs) await cp(path.resolve(repository, dir), directory, { recursive: true });
    const { stdout } = await exec('find', [directory, '-type', 'f']);
    return { directory, files: stdout.split('\n').filter(Boolean).length };
  }
  const archive = path.join(directory, '..', `${path.basename(directory)}.tar`);
  await exec('git', ['-C', repository, 'archive', '--format=tar', '-o', archive, definition.corpusRef, '--',
    '.', ...(definition.corpusExclude ?? []).map(prefix => `:(exclude)${prefix}`)]);
  await exec('tar', ['-xf', archive, '-C', directory]);
  await rm(archive, { force: true });
  const { stdout } = await exec('git', ['-C', repository, 'ls-tree', '-r', '--name-only', definition.corpusRef]);
  const files = stdout.split('\n').filter(file => file && !(definition.corpusExclude ?? []).some(prefix => file.startsWith(prefix)));
  return { directory, files: files.length };
}

/** Per-category breakdown of one mode's rows. */
function byCategory(rows) {
  const groups = new Map();
  for (const row of rows) for (const key of [row.category, row.lang ? `lang:${row.lang}` : null].filter(Boolean)) {
    groups.set(key, [...groups.get(key) ?? [], row]);
  }
  return Object.fromEntries([...groups].map(([key, value]) => [key, summarize(value)]));
}

const definition = JSON.parse(await readFile(casesFile, 'utf8'));
const localDirs = corpusDirs ?? definition.corpusDirs ?? null;
const corpusName = localDirs ? localDirs.join(' + ') : definition.corpusRef.slice(0, 7);
const commit = (await exec('git', ['-C', repository, 'rev-parse', '--short', 'HEAD'])).stdout.trim();
const dirty = (await exec('git', ['-C', repository, 'status', '--porcelain', '--', 'src', 'semantic'])).stdout.trim() !== '';
const corpus = await frozenCorpus(definition);
const results = [];
console.error(`== code (${definition.cases.length} cases, corpus ${corpusName}, ${corpus.files} files)`);
try {
  const code = await runSuite('code', corpus.directory, definition.cases, modes);
  code.categories = Object.fromEntries(Object.entries(code.rows).map(([mode, rows]) => [mode, byCategory(rows)]));
  results.push(code);
} finally { await rm(corpus.directory, { recursive: true, force: true }); }

let eragInfo = null;
if (eragQuestions) {
  const scratch = await mkdtemp(path.join(tmpdir(), 'kimono-erag-cases-'));
  try {
    const casesOut = path.join(scratch, 'cases.json');
    const { stdout } = await exec(process.execPath, [path.join(repository, 'scripts', 'enterprise-rag-cases.mjs'),
      '--questions', path.resolve(eragQuestions), '--corpus', path.resolve(eragCorpus), '--out', casesOut, '--types', eragTypes]);
    eragInfo = JSON.parse(stdout.trim().split('\n').at(-1));
    const cases = JSON.parse(await readFile(casesOut, 'utf8'));
    console.error(`== enterprise-rag (${cases.length} questions, types ${eragTypes})`);
    const erag = await runSuite('enterprise-rag', path.resolve(eragCorpus), cases, eragModes);
    erag.categories = Object.fromEntries(Object.entries(erag.rows).map(([mode, rows]) => [mode, byCategory(rows)]));
    // Question texts stay out of the committed results: the dataset asks to stay out of training corpora.
    for (const rows of Object.values(erag.rows)) for (const row of rows) { row.id = String(row.id); delete row.top; }
    results.push(erag);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

const output = { benchmark: 'code-graph', label, createdAt: new Date().toISOString(), kimonoCommit: commit, kimonoDirty: dirty,
  node: process.version, platform: `${process.platform}-${process.arch}`, policy, runs, limit, rerank, warmup, enrich,
  corpusRef: definition.corpusRef ?? null, corpusDirs: localDirs, corpusFiles: corpus.files, cases: definition.cases.length, enterpriseRag: eragInfo, results };
await mkdir(out, { recursive: true });
const jsonFile = path.join(out, `code-graph-${label}.json`);
await writeFile(jsonFile, `${JSON.stringify(output, null, 2)}\n`);

const fmt = (value, digits = 1) => value === null || value === undefined ? 'n/a' : Number(value).toFixed(digits);
const pct = (count, total) => total ? `${count}/${total} (${Math.round(count / total * 100)} %)` : 'n/a';
const lines = [`# Code-graph benchmark — ${label}`, '',
  `Kimono \`${commit}\`${dirty ? ' (modified working tree)' : ''} · Node ${process.version} · ${output.platform} · policy \`${policy}\` · `
  + `${runs} runs per query (first = cold) · limit ${limit}${rerank ? ` · reranker asked (pool ${rerankPool})` : ''}${warmup ? ' · warm-up search' : ''}${enrich ? '' : ' · enrich off'} · corpus: ${localDirs ? `\`${corpusName}\` (${corpus.files} files)` : `Kimono sources at \`${definition.corpusRef.slice(0, 7)}\` (${corpus.files} files, without ${(definition.corpusExclude ?? []).join(', ') || 'nothing'})`}`, '',
  `Replay: \`npx tsx scripts/bench-code-graph.mjs --models <KIMONO_MODELS_DIR> --label <lot>${rerank ? ' --rerank' : ''}${warmup ? ' --warmup' : ''}${enrich ? '' : ' --no-enrich'}${corpusDirs ? ` --corpus-dirs ${corpusDirs.join(',')}` : ''}${path.basename(casesFile) === 'code-graph-cases.json' ? '' : ` --cases ${path.relative(repository, casesFile)}`}${eragQuestions ? ' --erag-questions <questions.jsonl> --erag-corpus <corpus>' : ''}\` (see the script header).`, ''];
for (const suite of results) {
  lines.push(`## ${suite.policy.split(':')[0]}`, '');
  if (suite.error) { lines.push(`Failed: ${suite.error.replace(/\|/g, '/')}`, ''); continue; }
  lines.push(`Startup ${fmt(suite.startupMs, 0)} ms · lexical index ${fmt(suite.lexicalIndexMs, 0)} ms · semantic index ${fmt(suite.semanticIndexMs, 0)} ms`, '',
    '| Mode | N | Hit@1 | Hit@3 | Hit@10 | MRR | Recall@10 | Lines@10 | Median cold | p95 cold | Repeated | Median bytes | ≈ tokens |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const [mode, m] of Object.entries(suite.modes)) {
    lines.push(`| ${mode} | ${m.queries} | ${pct(m.hitAt1, m.queries)} | ${pct(m.hitAt3, m.queries)} | ${pct(m.hitAt10, m.queries)} | ${fmt(m.mrr, 3)} | ${fmt(m.recall, 3)} | `
      + `${m.lineCases ? `${m.lineHitAt10}/${m.lineCases}` : 'n/a'} | ${fmt(m.medianMs)} ms | ${fmt(m.p95Ms)} ms | ${fmt(m.warmMs, 2)} ms | ${m.medianBytes ?? 'n/a'} | ${fmt(m.meanTokens, 0)} |`);
  }
  if (rerank) {
    lines.push('', '| Mode | Reranker applied | Statuses | Median rerank | Expected file in pool |', '|---|---:|---|---:|---:|');
    for (const [mode, m] of Object.entries(suite.modes)) {
      lines.push(`| ${mode} | ${pct(m.rerankApplied, m.queries)} | ${Object.entries(m.rerankStatuses).map(([status, count]) => `${status} ${count}`).join(', ')} | `
        + `${fmt(m.rerankMedianMs)} ms | ${pct(m.inPool, m.queries)} |`);
    }
  }
  lines.push('', '| Mode | Slice | N | Hit@1 | Hit@10 | MRR | Recall@10 |', '|---|---|---:|---:|---:|---:|---:|');
  for (const [mode, groups] of Object.entries(suite.categories)) {
    for (const [key, m] of Object.entries(groups)) lines.push(`| ${mode} | ${key} | ${m.queries} | ${m.hitAt1} | ${m.hitAt10} | ${fmt(m.mrr, 3)} | ${fmt(m.recall, 3)} |`);
  }
  if (suite.failed || Object.values(suite.modes).some(m => m.failed)) lines.push('', `Failed queries: ${Object.entries(suite.modes).map(([mode, m]) => `${mode} ${m.failed}`).join(', ')}`);
  lines.push('');
}
if (eragInfo) lines.push(`EnterpriseRAG cases: ${JSON.stringify(eragInfo)}`, '');
lines.push('Hit@k: at least one expected file in the first k files. Recall@10: share of expected files in the first 10 (graph cases expect every caller).',
  'Lines@10: the expected file is in the first 10 and one of its returned ranges overlaps the expected lines. Tokens ≈ bytes / 4.',
  'Median cold: first call per query (query embedding and search); p95 cold: 95th percentile of those; Repeated: median of later calls (search cache).',
  ...(rerank ? ['In pool: an expected file among the files of the reranker\'s pool, so the reranker could rank it first.'] : []), '');
const markdown = path.join(out, `code-graph-${label}.md`);
await writeFile(markdown, lines.join('\n'));
console.log(JSON.stringify({ json: path.relative(repository, jsonFile), markdown: path.relative(repository, markdown) }));
