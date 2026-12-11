"use strict";

const { performance } = require("node:perf_hooks");

// Same request/response contract as the Tatami Core and Tatami Agent Kimono search test.
const searchModes = ["literal", "regex", "text", "semantic", "hybrid"];
const kinds = ["command", "agent", "skill", "workflow", "knowledge"];
const rrfConstant = 60;
const graphOptions = ["expand", "snap", "pack", "rerank"];
// The reranker scores text, semantic and hybrid searches only (Kimono refuses it with literal and regex).
const rerankModes = ["text", "semantic", "hybrid"];

const cleanPath = value => value.trim().replace(/^\.?\/+/, "");
const round = (value, digits = 3) => Number(value.toFixed(digits));
const isRecord = value => Boolean(value && typeof value === "object" && !Array.isArray(value));

function parseSearchBench(input) {
  if (!isRecord(input)) throw new Error("Invalid search request.");
  const query = typeof input.query === "string" ? input.query.trim() : "";
  if (!query || Buffer.byteLength(query) > 8192) throw new Error("The query must contain 1 to 8192 bytes.");
  const modes = input.modes ?? ["text", "semantic"];
  if (!Array.isArray(modes) || !modes.length || modes.length > searchModes.length ||
      new Set(modes).size !== modes.length || !modes.every(mode => searchModes.includes(mode))) {
    throw new Error("Invalid search modes: literal, regex, text, semantic and/or hybrid.");
  }
  const limit = input.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error("The limit must be between 1 and 50.");
  if (input.kind !== undefined && !kinds.includes(input.kind)) throw new Error("Invalid knowledge kind.");
  const expected = input.expected ?? [];
  if (!Array.isArray(expected) || expected.length > 20 ||
      !expected.every(value => typeof value === "string" && cleanPath(value) && value.length <= 512)) {
    throw new Error("Invalid expected documents: 20 paths maximum.");
  }
  if (input.repository !== undefined && (typeof input.repository !== "string" || !input.repository
    || input.repository.length > 512 || /[\0\r\n]/.test(input.repository))) throw new Error("Invalid repository.");
  // Graph options: neighbours (expand), enclosing symbol (snap), one-call context (pack), reranker. pack takes neither expand nor snap.
  for (const key of graphOptions) if (input[key] !== undefined && typeof input[key] !== "boolean") throw new Error(`Invalid search option: ${key} must be true or false.`);
  if (input.pack === true && (input.expand === true || input.snap === true)) throw new Error("The one-call context (pack) cannot be combined with graph neighbours or symbol widening.");
  return { query, modes, limit, kind: input.kind, repository: input.repository, expected: [...new Set(expected.map(cleanPath))],
    options: Object.fromEntries(graphOptions.map(key => [key, input[key] === true])) };
}

const strings = value => Array.isArray(value) ? value.filter(item => typeof item === "string") : [];
const lineRange = item => Array.isArray(item) ? [Number(item[0]) || 0, Number(item[1] ?? item[0]) || 0] : [Number(item) || 0, Number(item) || 0];

function hits(value) {
  if (!Array.isArray(value.results)) throw new Error("Invalid Kimono results.");
  // Measure the exact minimal payload agents receive (detail=compact: {path, ranges}); `hits` is the older locations shape.
  // The file's symbols (snap) and graph neighbours (expand) go with its first passage.
  return value.results.filter(isRecord).filter(file => typeof file.path === "string" && Array.isArray(file.hits ?? file.ranges))
    .flatMap((file, index) => (file.hits ?? file.ranges).map((item, position) => {
      const [startLine, endLine] = lineRange(item);
      return { rank: index + 1, path: file.path, title: "", kind: "", line: startLine, startLine, endLine,
        score: typeof file.score === "number" && Number.isFinite(file.score) ? round(file.score, 4) : null,
        ...(file.contentStatus === "metadata-only" ? { contentStatus: "metadata-only" } : {}),
        ...(Array.isArray(file.terms) ? { matchedTerms: file.terms.filter(term => typeof term === "string") } : {}),
        ...(position === 0 && Array.isArray(file.symbols) ? { symbols: strings(file.symbols) } : {}),
        ...(position === 0 && Array.isArray(file.neighbors) ? { neighbors: strings(file.neighbors) } : {}) };
    }));
}

const callList = value => Array.isArray(value) ? value.filter(item => isRecord(item) && typeof item.id === "string")
  .map(item => ({ id: item.id, ...(item.weak === true ? { weak: true } : {}) })) : [];

/** aikido_search pack: one hit per item (symbol, signature, callers and callees, text), further hits, neighbours, leftover ranges. */
function packResult(value) {
  if (!isRecord(value) || !Array.isArray(value.items)) throw new Error("Invalid Kimono pack result.");
  const items = value.items.filter(item => isRecord(item) && typeof item.path === "string").map(item => {
    const [startLine, endLine] = lineRange(item.lines);
    return { path: item.path, startLine, endLine,
      ...(typeof item.symbol === "string" ? { symbol: item.symbol } : {}), ...(typeof item.kind === "string" ? { kind: item.kind } : {}),
      ...(typeof item.signature === "string" ? { signature: item.signature } : {}),
      ...(Array.isArray(item.symbolLines) ? { symbolLines: lineRange(item.symbolLines) } : {}),
      calls: callList(item.calls), calledBy: callList(item.calledBy),
      ...(typeof item.text === "string" ? { text: item.text } : {}), ...(Array.isArray(item.textLines) ? { textLines: lineRange(item.textLines) } : {}) };
  });
  const others = Array.isArray(value.others) ? value.others.filter(item => isRecord(item) && typeof item.path === "string")
    .map(item => ({ path: item.path, ranges: (Array.isArray(item.ranges) ? item.ranges : []).map(lineRange) })) : [];
  const neighbors = isRecord(value.neighbors) ? Object.entries(value.neighbors).filter(([, item]) => isRecord(item))
    .map(([path, item]) => ({ path, links: strings(item.links), backlinks: strings(item.backlinks) })) : [];
  const more = Array.isArray(value.more) ? value.more.filter(item => isRecord(item) && typeof item.path === "string")
    .map(item => ({ path: item.path, startLine: Number(item.startLine) || 0, endLine: Number(item.endLine) || 0 })) : [];
  return { via: ["symbol", "file", "search"].includes(value.via) ? value.via : "search", items, others, neighbors, more,
    warnings: strings(value.warnings), truncated: value.truncated === true };
}

// Hits of a pack, for the comparison table: items first, then the further hits.
const packHits = pack => [...pack.items.map(item => ({ path: item.path, ranges: [[item.startLine, item.endLine]] })), ...pack.others]
  .flatMap((file, index) => (file.ranges.length ? file.ranges : [[0, 0]]).map(([startLine, endLine]) => ({
    rank: index + 1, path: file.path, title: "", kind: "", line: startLine, startLine, endLine, score: null })));

/** What Kimono says of the reranker (applied, or why not and the D0 order kept); absent when it was not asked for. */
function rerankResult(value) {
  if (!isRecord(value)) return undefined;
  return { status: typeof value.status === "string" ? value.status : "error",
    ...(typeof value.model === "string" ? { model: value.model } : {}), ...(Number.isFinite(value.ms) ? { ms: value.ms } : {}),
    ...(Number.isInteger(value.candidates) ? { candidates: value.candidates } : {}),
    ...(Number.isInteger(value.firstFromRank) ? { firstFromRank: value.firstFromRank } : {}),
    ...(typeof value.reason === "string" ? { reason: value.reason.slice(0, 500) } : {}) };
}

function searchArguments(input, mode, snapshotId) {
  const { expand, snap, pack, rerank } = input.options;
  return { snapshotId, query: input.query, mode, limit: input.limit,
    ...(pack ? { pack: true } : { detail: "compact", maxBytes: 131072, ...(expand ? { expand: "graph" } : {}), ...(snap ? { snap: "symbol" } : {}) }),
    ...(input.kind ? { kind: input.kind } : {}), ...(input.repository ? { repository: input.repository } : {}),
    ...(rerank && rerankModes.includes(mode) ? { rerank: true } : {}) };
}

const matches = (path, expected) => expected.endsWith("/") ? path.startsWith(expected) : path === expected;

function validateRanking(documents, expected) {
  if (!expected.length) return undefined;
  const ranks = expected.map(path => {
    const index = documents.findIndex(document => matches(document, path));
    return { path, rank: index < 0 ? null : index + 1 };
  });
  const found = ranks.filter(item => item.rank !== null);
  const first = found.length ? Math.min(...found.map(item => item.rank)) : null;
  const relevant = documents.filter(document => expected.some(path => matches(document, path))).length;
  return { expected: ranks, found: found.length, recall: round(found.length / expected.length),
    precision: documents.length ? round(relevant / documents.length) : 0,
    firstRelevantRank: first, reciprocalRank: first ? round(1 / first) : 0 };
}

function compareRuns(runs, limit, expected) {
  const ok = runs.filter(run => run.ok && run.documents);
  const pairs = [];
  for (let left = 0; left < ok.length; left++) {
    for (let right = left + 1; right < ok.length; right++) {
      const a = new Set(ok[left].documents), b = new Set(ok[right].documents);
      const shared = [...a].filter(path => b.has(path));
      const union = new Set([...a, ...b]).size;
      pairs.push({ modes: [ok[left].mode, ok[right].mode], shared, sharedCount: shared.length,
        jaccard: union ? round(shared.length / union) : 0,
        topAgreement: ok[left].documents[0] !== undefined && ok[left].documents[0] === ok[right].documents[0] });
    }
  }
  const exclusive = Object.fromEntries(ok.map(run => [run.mode,
    run.documents.filter(path => ok.every(other => other === run || !other.documents.includes(path)))]));
  if (ok.length < 2) return { pairs, exclusive, fused: null };
  const fused = new Map();
  for (const run of ok) {
    run.documents.forEach((path, index) => {
      const entry = fused.get(path) ?? { path, title: run.results.find(hit => hit.path === path)?.title ?? "", score: 0, ranks: {} };
      entry.score += 1 / (rrfConstant + index + 1);
      entry.ranks[run.mode] = index + 1;
      fused.set(path, entry);
    });
  }
  const ranking = [...fused.values()].sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, limit)
    .map((entry, index) => ({ ...entry, rank: index + 1, score: round(entry.score, 5) }));
  return { pairs, exclusive, fused: { method: `reciprocal-rank-fusion k=${rrfConstant}`, results: ranking,
    validation: validateRanking(ranking.map(entry => entry.path), expected) } };
}

async function runSearchBench(call, raw) {
  const input = parseSearchBench(raw);
  const snapshot = await call("aikido_snapshot", { operation: "begin" });
  if (typeof snapshot.snapshotId !== "string" || !snapshot.snapshotId) throw new Error("Invalid Kimono snapshot.");
  const runs = [];
  try {
    runs.push(...await Promise.all(input.modes.map(async mode => {
      const started = performance.now();
      try {
        const value = await call("aikido_search", searchArguments(input, mode, snapshot.snapshotId));
        const ms = round(performance.now() - started, 1);
        if (value.status === "not-ready" || value.status === "error") return {
          mode, ok: false, ms, status: value.status, error: String(value.error ?? value.status),
          queryPlan: value.query, branches: value.branches,
        };
        const pack = input.options.pack ? packResult(value) : undefined;
        const results = pack ? packHits(pack) : hits(value);
        const documents = [...new Set(results.map(hit => hit.path))];
        const rerank = rerankResult(value.rerank);
        return { mode, ok: true, ms, status: value.status ?? "ok", queryPlan: pack ? undefined : value.query,
          ...(pack ? { pack } : {}), ...(rerank ? { rerank } : {}),
          branches: value.branches, engine: typeof value.engine === "string" ? value.engine : "",
          model: typeof value.model === "string" ? value.model : undefined, bytes: Buffer.byteLength(JSON.stringify(value)),
          count: results.length, truncated: value.truncated === true, documents, results,
          validation: validateRanking(documents, input.expected),
          // Exact MCP payload returned to agents, for the panel raw view.
          payload: value };
      } catch (error) {
        return { mode, ok: false, ms: round(performance.now() - started, 1),
          error: (error instanceof Error ? error.message : String(error)).slice(0, 500) };
      }
    })));
  } finally {
    await call("aikido_snapshot", { operation: "end", snapshotId: snapshot.snapshotId }).catch(error => {
      console.error("Kimono search snapshot cleanup failed", error instanceof Error ? error.message : String(error));
    });
  }
  return { query: input.query, limit: input.limit, kind: input.kind ?? null, repository: input.repository ?? null, expected: input.expected, options: input.options,
    snapshot: { version: snapshot.version ?? null, documents: snapshot.documents ?? null, capturedAt: snapshot.capturedAt ?? null },
    runs, comparison: compareRuns(runs, input.limit, input.expected) };
}

module.exports = { compareRuns, packResult, parseSearchBench, rerankResult, runSearchBench, searchArguments, searchModes, validateRanking };
