"use strict";

// File graph from the Kimono panel: every aikido_graph operation the panel offers, on one snapshot, read-only.
// Same request/response contract as the Tatami Core Kimono panel (src/kimono-graph.ts). Results follow code-graph/1
// (`focusResult`, `searchResult`) and docs/retrieval.md (impact, broken, orphans, cycles, concept); a server without
// aikido_graph answers { status: "unavailable" }. Every argument is whitelisted and bounded before any call.
const operations = ["focus", "find", "impact", "broken", "orphans", "cycles", "concept"];
const limits = { depth: 2, maxFiles: 50, find: 50, query: 256, since: 200, definitions: 10 };
const reasons = ["ignored", "policy", "hidden", "snapshot"];

const isRecord = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const cleanPath = value => value.trim().replace(/\\/g, "/").replace(/^\.?\/+/, "").replace(/\/+$/, "");
const unsafePath = file => file.length > 1024 || /[\0\r\n#]/.test(file) || file.split("/").some(part => part === ".." || part === ".");
// A git revision (branch, tag, commit, HEAD~n) or an earlier snapshot id: no option, no range, no whitespace.
const revision = /^(?!-)(?!.*\.\.)(?!.*@\{)[A-Za-z0-9._/~^@+-]{1,200}$/;

function bounded(input, key, min, max, fallback, label) {
  const value = input[key] ?? fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`The graph ${label} must be between ${min} and ${max}.`);
  return value;
}
function text(input, key, message) {
  const value = typeof input[key] === "string" ? input[key].trim() : "";
  if (!value || value.length > limits.query || /[\0\r\n]/.test(value)) throw new Error(message);
  return value;
}
function file(input) {
  const value = typeof input.path === "string" ? cleanPath(input.path) : "";
  if (!value || unsafePath(value)) throw new Error("The graph operation needs a file path relative to the ROOT.");
  return value;
}
// Optional folder scope of the audits (broken, orphans, cycles): "" or absent is the whole ROOT.
function folder(input) {
  if (input.path === undefined) return "";
  const value = typeof input.path === "string" ? cleanPath(input.path) : null;
  if (value === null || (value && unsafePath(value))) throw new Error("The graph folder must be a path relative to the ROOT.");
  return value;
}

function parseGraphRequest(input) {
  if (!isRecord(input) || !operations.includes(input.operation)) {
    throw new Error("Invalid graph request: focus, find, impact, broken, orphans, cycles or concept.");
  }
  const operation = input.operation;
  const maxFiles = () => bounded(input, "maxFiles", 1, limits.maxFiles, limits.maxFiles, "file limit");
  if (operation === "find") {
    const query = text(input, "query", "The graph search must contain 1 to 256 characters.");
    return { operation, query, limit: bounded(input, "limit", 1, limits.find, 20, "search limit") };
  }
  if (operation === "concept") {
    const query = text(input, "query", "The graph concept needs a glossary term of 1 to 256 characters.");
    return { operation, query, depth: bounded(input, "depth", 0, limits.depth, 1, "depth"),
      maxFiles: bounded(input, "maxFiles", 1, limits.maxFiles, 20, "file limit") };
  }
  if (operation === "focus" || operation === "impact") {
    const request = { operation, path: file(input), depth: bounded(input, "depth", 0, limits.depth, limits.depth, "depth"), maxFiles: maxFiles() };
    if (operation === "impact" && input.since !== undefined && input.since !== "") {
      const since = typeof input.since === "string" ? input.since.trim() : "";
      if (!revision.test(since)) throw new Error("The graph impact revision must be a git revision (branch, tag, commit, HEAD~n) or a snapshot id.");
      request.since = since;
    }
    return request;
  }
  const scope = folder(input);
  return { operation, ...(scope ? { path: scope } : {}), maxFiles: maxFiles() };
}

const strings = value => Array.isArray(value) ? value.filter(item => typeof item === "string") : [];
const integer = value => Number.isInteger(value) ? value : 0;
const excludedList = value => Array.isArray(value) ? value.filter(item => isRecord(item) && typeof item.path === "string")
  .map(item => ({ path: item.path, reason: reasons.includes(item.reason) ? item.reason : "policy" })) : [];
const fileOf = id => id.split("#")[0];
const unwrap = (value, key) => isRecord(value?.result) && key in value.result ? value.result : value;

/** code-graph/1 focusResult, tolerant of a wrapping object ({ result }) and of extra members (snapshotId). */
function focusResult(value) {
  const result = unwrap(value, "nodes");
  if (!isRecord(result) || !Array.isArray(result.nodes)) throw new Error("Invalid Kimono graph result.");
  const nodes = result.nodes.filter(item => isRecord(item) && typeof item.path === "string" && Number.isInteger(item.rank))
    .map(item => ({ path: item.path, rank: item.rank, links: strings(item.links), backlinks: strings(item.backlinks), broken: strings(item.broken),
      ...(Array.isArray(item.excluded) ? { excluded: excludedList(item.excluded) } : {}) }))
    .sort((a, b) => Math.abs(a.rank) - Math.abs(b.rank) || a.rank - b.rank || a.path.localeCompare(b.path));
  return { focus: typeof result.focus === "string" ? result.focus : nodes.find(item => item.rank === 0)?.path ?? "",
    nodes, truncated: result.truncated === true,
    ...(result.missing === true ? { missing: true, suggestions: Array.isArray(result.suggestions) ? searchResult(result.suggestions).slice(0, 10) : [] } : {}),
    limits: { depth: Number(result.limits?.depth) || 0, maxFiles: Number(result.limits?.maxFiles) || 0 } };
}

/** code-graph/1 searchResult: an array of { path, name }, bare or under results/entries. */
function searchResult(value) {
  const list = Array.isArray(value) ? value : [value?.results, value?.entries, value?.items, value?.result].find(Array.isArray);
  if (!list) throw new Error("Invalid Kimono graph search result.");
  return list.filter(item => isRecord(item) && typeof item.path === "string")
    .map(item => ({ path: item.path, name: typeof item.name === "string" && item.name ? item.name : item.path.split("/").pop() }));
}

const edgeText = edge => isRecord(edge) && typeof edge.from === "string" && typeof edge.to === "string"
  ? `${edge.from} → ${edge.to}${typeof edge.type === "string" ? ` (${edge.type})` : ""}` : typeof edge === "string" ? edge : "";
const changeSet = value => ({ added: strings(value?.added), removed: strings(value?.removed), modified: strings(value?.modified) });

/** impact: who depends on the target (file or symbol ids), the test files reached and, with `since`, what changed. */
function impactResult(value) {
  const result = unwrap(value, "nodes");
  if (!isRecord(result) || !Array.isArray(result.nodes)) throw new Error("Invalid Kimono impact result.");
  const nodes = result.nodes.filter(item => isRecord(item) && typeof item.id === "string")
    .map(item => ({ id: item.id, path: fileOf(item.id), ...(item.id.includes("#") ? { symbol: item.id.slice(item.id.indexOf("#") + 1) } : {}),
      depth: integer(item.depth), edge: typeof item.edge === "string" ? item.edge : "", weak: item.weak === true,
      ...(Array.isArray(item.to) ? { to: strings(item.to) } : {}) }))
    .sort((a, b) => a.depth - b.depth || Number(a.weak) - Number(b.weak) || a.id.localeCompare(b.id));
  const tests = Array.isArray(result.tests) ? result.tests.filter(item => isRecord(item) && typeof item.path === "string")
    .map(item => ({ path: item.path, depth: integer(item.depth), weak: item.weak === true })) : [];
  const changes = isRecord(result.changes) ? {
    files: changeSet(result.changes.files), symbols: changeSet(result.changes.symbols),
    edges: { added: (result.changes.edges?.added ?? []).map(edgeText).filter(Boolean), removed: (result.changes.edges?.removed ?? []).map(edgeText).filter(Boolean) },
    truncated: result.changes.truncated === true } : undefined;
  return { target: typeof result.target === "string" ? result.target : "",
    ...(typeof result.since === "string" ? { since: result.since } : {}), ...(typeof result.revision === "string" ? { revision: result.revision } : {}),
    ...(changes ? { changes } : {}), nodes, tests, sure: integer(result.sure), truncated: result.truncated === true,
    limits: { depth: Number(result.limits?.depth) || 0, maxFiles: Number(result.limits?.maxFiles) || 0 } };
}

/** broken: files with really absent targets, and apart the files whose only unresolved targets are excluded (with reasons). */
function brokenResult(value) {
  const result = unwrap(value, "nodes");
  if (!isRecord(result) || !Array.isArray(result.nodes)) throw new Error("Invalid Kimono broken-links result.");
  const nodes = result.nodes.filter(item => isRecord(item) && typeof item.path === "string")
    .map(item => ({ path: item.path, broken: strings(item.broken), excluded: excludedList(item.excluded) }));
  const excluded = Array.isArray(result.excluded) ? result.excluded.filter(item => isRecord(item) && typeof item.path === "string")
    .map(item => ({ path: item.path, excluded: excludedList(item.excluded) })) : [];
  return { root: typeof result.root === "string" ? result.root : "", nodes, excluded, truncated: result.truncated === true };
}

/** orphans: document files nothing references, entry points excepted. */
function orphansResult(value) {
  const result = unwrap(value, "nodes");
  if (!isRecord(result) || !Array.isArray(result.nodes)) throw new Error("Invalid Kimono orphans result.");
  const nodes = strings(result.nodes);
  return { root: typeof result.root === "string" ? result.root : "", nodes, total: Number.isInteger(result.total) ? result.total : nodes.length,
    truncated: result.truncated === true, limits: { maxFiles: Number(result.limits?.maxFiles) || 0 } };
}

/** cycles: dependency cycles between files, each with its files and one concrete loop. */
function cyclesResult(value) {
  const result = unwrap(value, "cycles");
  if (!isRecord(result) || !Array.isArray(result.cycles)) throw new Error("Invalid Kimono cycles result.");
  const cycles = result.cycles.filter(item => isRecord(item) && Array.isArray(item.files))
    .map(item => ({ size: Number.isInteger(item.size) ? item.size : strings(item.files).length, files: strings(item.files), path: strings(item.path) }));
  return { root: typeof result.root === "string" ? result.root : "", cycles, total: Number.isInteger(result.total) ? result.total : cycles.length,
    truncated: result.truncated === true, limits: { maxFiles: Number(result.limits?.maxFiles) || 0 } };
}

// A glossary row as readable text: its cells, without Markdown pipes and emphasis.
const glossaryRow = line => line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/)
  .map(cell => cell.replaceAll("\\|", "|").replace(/[*_`]/g, "").trim()).filter(Boolean).join(" · ").slice(0, 600);

/** concept: glossary concepts (and related ones), the symbols that mention them, their files. */
function conceptResult(value, query = "") {
  const result = unwrap(value, "concepts");
  if (!isRecord(result) || !Array.isArray(result.concepts)) throw new Error("Invalid Kimono concept result.");
  const concepts = result.concepts.filter(item => isRecord(item) && typeof item.term === "string")
    .map(item => ({ id: typeof item.id === "string" ? item.id : "", term: item.term, hops: integer(item.hops),
      ...(item.relation === "is_a" || item.relation === "see_also" ? { relation: item.relation } : {}),
      ...(typeof item.via === "string" ? { via: item.via } : {}),
      path: typeof item.path === "string" ? item.path : "", line: integer(item.line) }));
  const symbols = Array.isArray(result.symbols) ? result.symbols.filter(item => isRecord(item) && typeof item.id === "string" && typeof item.path === "string")
    .map(item => ({ id: item.id, path: item.path, name: typeof item.name === "string" ? item.name : item.id, kind: typeof item.kind === "string" ? item.kind : "",
      ...(isRecord(item.range) && Number.isInteger(item.range.start) ? { range: { start: item.range.start, end: integer(item.range.end) || item.range.start } } : {}),
      concept: typeof item.concept === "string" ? item.concept : "", match: typeof item.match === "string" ? item.match : "",
      hops: integer(item.hops), score: typeof item.score === "number" ? item.score : 0 })) : [];
  const files = Array.isArray(result.files) ? result.files.filter(item => isRecord(item) && typeof item.path === "string")
    .map(item => ({ path: item.path, score: typeof item.score === "number" ? item.score : 0, symbols: strings(item.symbols) })) : [];
  return { query, concepts, symbols, files, truncated: result.truncated === true, policy: typeof result.policy === "string" ? result.policy : "" };
}

/** aikido_file ranges `{ passages: [{ path, startLine, content }] }`: the glossary row of each concept, as its definition. */
function withDefinitions(concept, passages) {
  const rows = new Map((Array.isArray(passages?.passages) ? passages.passages : [])
    .filter(item => isRecord(item) && typeof item.path === "string" && typeof item.content === "string")
    .map(item => [`${item.path}:${item.startLine}`, glossaryRow(item.content.split("\n")[0] ?? "")]));
  return { ...concept, concepts: concept.concepts.map(item => rows.get(`${item.path}:${item.line}`) ? { ...item, definition: rows.get(`${item.path}:${item.line}`) } : item) };
}

// Older servers: the tool is not listed, or the call names it unknown.
const missingTool = error => /aikido_graph/.test(String(error?.message)) && /not found|unknown|disabled|no such/i.test(String(error?.message))
  || /^(tool not found|unknown tool)/i.test(String(error?.message));

function shape(operation, value, input) {
  if (operation === "focus") return focusResult(value);
  if (operation === "find") return { query: input.query, entries: searchResult(value) };
  if (operation === "impact") return impactResult(value);
  if (operation === "broken") return brokenResult(value);
  if (operation === "orphans") return orphansResult(value);
  if (operation === "cycles") return cyclesResult(value);
  return conceptResult(value, input.query);
}

/**
 * `client.call(name, args)` returns parsed JSON; `client.tools()` (optional) lists the server's tool names.
 * The panel's own server runs the full profile, so a missing aikido_graph means an older Kimono.
 */
async function runGraph(client, raw) {
  const input = parseGraphRequest(raw);
  if (typeof client.tools === "function") {
    const names = await client.tools();
    if (Array.isArray(names) && !names.includes("aikido_graph")) return { status: "unavailable", operation: input.operation };
  }
  const snapshot = await client.call("aikido_snapshot", { operation: "begin" });
  if (typeof snapshot?.snapshotId !== "string" || !snapshot.snapshotId) throw new Error("Invalid Kimono snapshot.");
  try {
    const { operation, ...args } = input;
    const value = await client.call("aikido_graph", { operation, snapshotId: snapshot.snapshotId, ...args });
    let result = shape(operation, value, input);
    if (operation === "concept") {
      // The glossary rows of the concepts found: one bounded read on the same snapshot; never a failure.
      const ranges = result.concepts.filter(item => item.path && item.line > 0).slice(0, limits.definitions)
        .map(item => ({ path: item.path, startLine: item.line, endLine: item.line }));
      if (ranges.length) {
        const passages = await client.call("aikido_file", { operation: "ranges", snapshotId: snapshot.snapshotId, ranges, maxBytes: 8192 }).catch(() => undefined);
        result = withDefinitions(result, passages);
      }
    }
    return { status: "ok", operation, snapshot: { version: snapshot.version ?? null, documents: snapshot.documents ?? null }, payload: value, ...result };
  } catch (error) {
    if (missingTool(error)) return { status: "unavailable", operation: input.operation };
    throw error;
  } finally {
    await client.call("aikido_snapshot", { operation: "end", snapshotId: snapshot.snapshotId }).catch(error => {
      console.error("Kimono graph snapshot cleanup failed", error instanceof Error ? error.message : String(error));
    });
  }
}

module.exports = { brokenResult, conceptResult, cyclesResult, focusResult, impactResult, limits, operations, orphansResult,
  parseGraphRequest, runGraph, searchResult, withDefinitions };
