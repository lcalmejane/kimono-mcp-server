"use strict";

// File graph from the Kimono panel: aikido_graph `focus` and `find`, on one snapshot, read-only.
// Same request/response contract as the Tatami Core Kimono panel. Results follow code-graph/1
// (`focusResult`, `searchResult`); a server without aikido_graph answers { status: "unavailable" }.
const operations = ["focus", "find"];
const limits = { depth: 2, maxFiles: 50, find: 50 };

const isRecord = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const cleanPath = value => value.trim().replace(/\\/g, "/").replace(/^\.?\/+/, "").replace(/\/+$/, "");

function parseGraphRequest(input) {
  if (!isRecord(input) || !operations.includes(input.operation)) throw new Error("Invalid graph request: focus or find.");
  if (input.operation === "find") {
    const query = typeof input.query === "string" ? input.query.trim() : "";
    if (!query || query.length > 256 || /[\0\r\n]/.test(query)) throw new Error("The graph search must contain 1 to 256 characters.");
    const limit = input.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > limits.find) throw new Error(`The graph search limit must be between 1 and ${limits.find}.`);
    return { operation: "find", query, limit };
  }
  const file = typeof input.path === "string" ? cleanPath(input.path) : "";
  if (!file || file.length > 1024 || /[\0\r\n]/.test(file) || file.split("/").some(part => part === ".." || part === "."))
    throw new Error("The graph focus needs a file path relative to the ROOT.");
  const depth = input.depth ?? limits.depth;
  if (!Number.isInteger(depth) || depth < 0 || depth > limits.depth) throw new Error(`The graph depth must be between 0 and ${limits.depth}.`);
  const maxFiles = input.maxFiles ?? limits.maxFiles;
  if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > limits.maxFiles) throw new Error(`The graph file limit must be between 1 and ${limits.maxFiles}.`);
  return { operation: "focus", path: file, depth, maxFiles };
}

const strings = value => Array.isArray(value) ? value.filter(item => typeof item === "string") : [];

/** code-graph/1 focusResult, tolerant of a wrapping object ({ result }) and of extra members (snapshotId). */
function focusResult(value) {
  const result = isRecord(value?.result) && Array.isArray(value.result.nodes) ? value.result : value;
  if (!isRecord(result) || !Array.isArray(result.nodes)) throw new Error("Invalid Kimono graph result.");
  const nodes = result.nodes.filter(item => isRecord(item) && typeof item.path === "string" && Number.isInteger(item.rank))
    .map(item => ({ path: item.path, rank: item.rank, links: strings(item.links), backlinks: strings(item.backlinks), broken: strings(item.broken) }))
    .sort((a, b) => Math.abs(a.rank) - Math.abs(b.rank) || a.rank - b.rank || a.path.localeCompare(b.path));
  return { focus: typeof result.focus === "string" ? result.focus : nodes.find(item => item.rank === 0)?.path ?? "",
    nodes, truncated: result.truncated === true,
    limits: { depth: Number(result.limits?.depth) || 0, maxFiles: Number(result.limits?.maxFiles) || 0 } };
}

/** code-graph/1 searchResult: an array of { path, name }, bare or under results/entries. */
function searchResult(value) {
  const list = Array.isArray(value) ? value : [value?.results, value?.entries, value?.items, value?.result].find(Array.isArray);
  if (!list) throw new Error("Invalid Kimono graph search result.");
  return list.filter(item => isRecord(item) && typeof item.path === "string")
    .map(item => ({ path: item.path, name: typeof item.name === "string" && item.name ? item.name : item.path.split("/").pop() }));
}

// Older servers: the tool is not listed, or the call names it unknown.
const missingTool = error => /aikido_graph/.test(String(error?.message)) && /not found|unknown|disabled|no such/i.test(String(error?.message))
  || /^(tool not found|unknown tool)/i.test(String(error?.message));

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
    const base = { status: "ok", operation, snapshot: { version: snapshot.version ?? null, documents: snapshot.documents ?? null }, payload: value };
    return operation === "focus" ? { ...base, ...focusResult(value) } : { ...base, query: input.query, entries: searchResult(value) };
  } catch (error) {
    if (missingTool(error)) return { status: "unavailable", operation: input.operation };
    throw error;
  } finally {
    await client.call("aikido_snapshot", { operation: "end", snapshotId: snapshot.snapshotId }).catch(error => {
      console.error("Kimono graph snapshot cleanup failed", error instanceof Error ? error.message : String(error));
    });
  }
}

module.exports = { focusResult, limits, parseGraphRequest, runGraph, searchResult };
