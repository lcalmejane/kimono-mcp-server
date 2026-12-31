"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parseGraphRequest, runGraph } = require("../graph.cjs");

// Fake Kimono following schemas/code-graph-1.schema.json (focusResult, searchResult).
const focus = {
  focus: "docs/guide.md", truncated: true, limits: { depth: 2, maxFiles: 50 },
  nodes: [
    { path: "README.md", rank: -1, links: ["docs/guide.md"], backlinks: [], broken: [] },
    { path: "docs/guide.md", rank: 0, links: ["README.md", "src/a.ts"], backlinks: ["README.md"], broken: ["docs/missing.md"] },
    { path: "src/a.ts", rank: 1, links: ["src/b.ts"], backlinks: ["docs/guide.md"], broken: [] },
    { path: "src/b.ts", rank: 2, links: [], backlinks: ["src/a.ts"], broken: [] },
  ],
};
function fakeClient({ tools = ["aikido_snapshot", "aikido_search", "aikido_graph"], graph } = {}) {
  const calls = [];
  return {
    calls,
    tools: async () => tools,
    async call(name, args) {
      calls.push({ name, args });
      if (name === "aikido_snapshot") return args.operation === "begin" ? { snapshotId: "s1", version: 7, documents: 4 } : { ok: true };
      if (name === "aikido_graph") {
        if (graph) return graph(args);
        return args.operation === "focus" ? { snapshotId: "s1", ...focus } : [{ path: "docs/guide.md", name: "guide.md" }];
      }
      throw new Error(`unexpected ${name}`);
    },
  };
}

test("graph focus runs on one snapshot with the agent-side limits and returns the code-graph/1 focus", async () => {
  const client = fakeClient();
  const value = await runGraph(client, { operation: "focus", path: "./docs/guide.md" });
  assert.deepEqual(client.calls.map(call => call.name), ["aikido_snapshot", "aikido_graph", "aikido_snapshot"]);
  assert.deepEqual(client.calls[1].args, { operation: "focus", snapshotId: "s1", path: "docs/guide.md", depth: 2, maxFiles: 50 });
  assert.equal(client.calls[2].args.operation, "end");
  assert.equal(value.status, "ok");
  assert.equal(value.focus, "docs/guide.md");
  assert.equal(value.truncated, true);
  assert.deepEqual(value.limits, { depth: 2, maxFiles: 50 });
  assert.deepEqual(value.nodes.map(node => [node.path, node.rank]),
    [["docs/guide.md", 0], ["README.md", -1], ["src/a.ts", 1], ["src/b.ts", 2]]);
  assert.deepEqual(value.nodes[0].broken, ["docs/missing.md"]);
  assert.deepEqual(value.snapshot, { version: 7, documents: 4 });
});

test("graph find accepts the bare searchResult array and a wrapped one", async () => {
  const value = await runGraph(fakeClient(), { operation: "find", query: " guide " });
  assert.deepEqual(value.entries, [{ path: "docs/guide.md", name: "guide.md" }]);
  assert.equal(value.query, "guide");
  const wrapped = await runGraph(fakeClient({ graph: () => ({ snapshotId: "s1", results: [{ path: "a/b.md" }] }) }),
    { operation: "find", query: "b", limit: 5 });
  assert.deepEqual(wrapped.entries, [{ path: "a/b.md", name: "b.md" }]);
});

test("an older Kimono without aikido_graph answers unavailable, listed or refused", async () => {
  const unlisted = fakeClient({ tools: ["aikido_snapshot", "aikido_search"] });
  assert.deepEqual(await runGraph(unlisted, { operation: "focus", path: "a.md" }), { status: "unavailable", operation: "focus" });
  assert.equal(unlisted.calls.length, 0);
  const refused = fakeClient({ graph: () => { throw new Error("MCP error -32602: Tool aikido_graph not found"); } });
  assert.deepEqual(await runGraph(refused, { operation: "find", query: "a" }), { status: "unavailable", operation: "find" });
  assert.equal(refused.calls.at(-1).args.operation, "end");
  const failing = fakeClient({ graph: () => { throw new Error("index not ready"); } });
  await assert.rejects(runGraph(failing, { operation: "find", query: "a" }), /index not ready/);
  assert.equal(failing.calls.at(-1).args.operation, "end");
});

test("graph requests are validated before any call", () => {
  for (const input of [undefined, { operation: "tree" }, { operation: "focus" }, { operation: "focus", path: "../x" },
    { operation: "focus", path: "a", depth: 3 }, { operation: "focus", path: "a", maxFiles: 51 },
    { operation: "find", query: "" }, { operation: "find", query: "a", limit: 0 }]) {
    assert.throws(() => parseGraphRequest(input), /graph/i, JSON.stringify(input));
  }
  assert.deepEqual(parseGraphRequest({ operation: "focus", path: "src\\a.ts", depth: 1, maxFiles: 10 }),
    { operation: "focus", path: "src/a.ts", depth: 1, maxFiles: 10 });
});

// Same cases as tatami-core src/kimono-graph.test.ts (shared request/response contract).
test("every panel operation is whitelisted and each argument bounded", () => {
  assert.deepEqual(parseGraphRequest({ operation: "impact", path: "src/a.ts", since: " HEAD~2 " }),
    { operation: "impact", path: "src/a.ts", depth: 2, maxFiles: 50, since: "HEAD~2" });
  assert.deepEqual(parseGraphRequest({ operation: "impact", path: "src/a.ts", depth: 1, maxFiles: 10, since: "" }),
    { operation: "impact", path: "src/a.ts", depth: 1, maxFiles: 10 });
  assert.deepEqual(parseGraphRequest({ operation: "broken" }), { operation: "broken", maxFiles: 50 });
  assert.deepEqual(parseGraphRequest({ operation: "orphans", path: "./docs/", maxFiles: 25 }), { operation: "orphans", path: "docs", maxFiles: 25 });
  assert.deepEqual(parseGraphRequest({ operation: "cycles", path: "" }), { operation: "cycles", maxFiles: 50 });
  assert.deepEqual(parseGraphRequest({ operation: "concept", query: " snapshot " }), { operation: "concept", query: "snapshot", depth: 1, maxFiles: 20 });
  for (const input of [{ operation: "tree" }, { operation: "links", path: "a" }, { operation: "impact" }, { operation: "impact", path: "a#b" },
    { operation: "impact", path: "a", since: "--output=x" }, { operation: "impact", path: "a", since: "main..dev" }, { operation: "impact", path: "a", since: "a b" },
    { operation: "impact", path: "a", since: "x".repeat(201) }, { operation: "impact", path: "a", since: 3 }, { operation: "impact", path: "a", depth: 3 },
    { operation: "broken", path: "../x" }, { operation: "orphans", path: 4 }, { operation: "cycles", maxFiles: 51 }, { operation: "cycles", maxFiles: 1.5 },
    { operation: "concept" }, { operation: "concept", query: "x".repeat(257) }, { operation: "concept", query: "a", depth: 3 }]) {
    assert.throws(() => parseGraphRequest(input), /graph/i, JSON.stringify(input));
  }
});

test("impact, broken, orphans, cycles and concept are shaped for the panel, concept with its glossary row", async () => {
  const answers = {
    impact: { target: "src/a.ts", since: "HEAD~1", revision: "abc", snapshotId: "s1",
      changes: { files: { added: [], removed: ["x.ts"], modified: ["src/a.ts"] }, symbols: { added: ["src/a.ts#f"], removed: [], modified: [] },
        edges: { added: [{ from: "src/b.ts", to: "src/a.ts", type: "imports" }], removed: [] }, truncated: false },
      nodes: [{ id: "src/c.ts", depth: 2, edge: "imports", to: ["src/b.ts", 7] }, { id: "src/b.ts#run", depth: 1, edge: "calls", weak: true }, { id: 4 }],
      tests: [{ path: "tests/a.test.ts", depth: 1 }], sure: 1, truncated: false, limits: { depth: 2, maxFiles: 50 } },
    broken: { root: "", nodes: [{ path: "docs/g.md", broken: ["docs/x.md"], excluded: [{ path: ".env", reason: "hidden" }, { path: "y", reason: "odd" }] }],
      excluded: [{ path: "docs/h.md", excluded: [{ path: "build/a.md", reason: "ignored" }] }], truncated: true },
    orphans: { root: "docs", nodes: ["docs/o.md", 3], total: 4, truncated: true, limits: { maxFiles: 1 } },
    cycles: { root: "", cycles: [{ size: 2, files: ["a.ts", "b.ts"], path: ["a.ts", "b.ts", "a.ts"] }], total: 1, truncated: false, limits: { maxFiles: 50 } },
    concept: { concepts: [{ id: "term:snapshot", term: "Snapshot", hops: 0, path: "docs/glossary.md", line: 5 },
      { id: "term:corpus", term: "Corpus", hops: 1, relation: "see_also", via: "term:snapshot", path: "docs/glossary.md", line: 6 }],
    symbols: [{ id: "src/s.ts#take", path: "src/s.ts", name: "take", kind: "function", range: { start: 2, end: 4 }, concept: "term:snapshot", match: "token", source: "doc", hops: 0, score: 0.24 }],
    files: [{ path: "src/s.ts", score: 0.24, symbols: ["src/s.ts#take"] }], truncated: false, policy: "hints" },
  };
  const client = fakeClient({ graph: args => answers[args.operation] });
  const base = client.call.bind(client);
  client.call = async (name, args) => name === "aikido_file"
    ? (client.calls.push({ name, args }), { passages: [{ path: "docs/glossary.md", startLine: 5, endLine: 5, content: "| Snapshot | capture | Immutable **view** |" }] })
    : base(name, args);
  const impact = await runGraph(client, { operation: "impact", path: "src/a.ts", since: "HEAD~1" });
  assert.deepEqual(client.calls[1].args, { operation: "impact", snapshotId: "s1", path: "src/a.ts", depth: 2, maxFiles: 50, since: "HEAD~1" });
  assert.deepEqual(impact.nodes.map(item => [item.path, item.symbol ?? "", item.depth, item.weak]), [["src/b.ts", "run", 1, true], ["src/c.ts", "", 2, false]]);
  assert.deepEqual(impact.nodes.map(item => item.to), [undefined, ["src/b.ts"]]);
  assert.deepEqual(impact.tests, [{ path: "tests/a.test.ts", depth: 1, weak: false }]);
  assert.deepEqual(impact.changes.edges.added, ["src/b.ts → src/a.ts (imports)"]);
  assert.equal(impact.revision, "abc");
  const broken = await runGraph(client, { operation: "broken" });
  assert.deepEqual(broken.nodes[0].excluded, [{ path: ".env", reason: "hidden" }, { path: "y", reason: "policy" }]);
  assert.deepEqual(broken.excluded, [{ path: "docs/h.md", excluded: [{ path: "build/a.md", reason: "ignored" }] }]);
  assert.equal(broken.truncated, true);
  const orphans = await runGraph(client, { operation: "orphans", path: "docs", maxFiles: 1 });
  assert.deepEqual([orphans.nodes, orphans.total, orphans.truncated], [["docs/o.md"], 4, true]);
  const cycles = await runGraph(client, { operation: "cycles" });
  assert.deepEqual(cycles.cycles, [{ size: 2, files: ["a.ts", "b.ts"], path: ["a.ts", "b.ts", "a.ts"] }]);
  client.calls.length = 0;
  const concept = await runGraph(client, { operation: "concept", query: "snapshot" });
  assert.deepEqual(client.calls.map(call => call.name), ["aikido_snapshot", "aikido_graph", "aikido_file", "aikido_snapshot"]);
  assert.deepEqual(client.calls[2].args.ranges, [{ path: "docs/glossary.md", startLine: 5, endLine: 5 }, { path: "docs/glossary.md", startLine: 6, endLine: 6 }]);
  assert.equal(concept.concepts[0].definition, "Snapshot · capture · Immutable view");
  assert.equal(concept.concepts[1].definition, undefined);
  assert.equal(concept.concepts[1].relation, "see_also");
  assert.deepEqual(concept.symbols[0].range, { start: 2, end: 4 });
  // A failed definition read never fails the concept.
  const failing = fakeClient({ graph: args => answers[args.operation] });
  const failingBase = failing.call.bind(failing);
  failing.call = async (name, args) => name === "aikido_file" ? Promise.reject(new Error("no")) : failingBase(name, args);
  assert.equal((await runGraph(failing, { operation: "concept", query: "snapshot" })).concepts.length, 2);
  await assert.rejects(runGraph(fakeClient({ graph: () => ({ nope: true }) }), { operation: "cycles" }), /Invalid Kimono cycles/);
});

test("graph: a focus outside the corpus keeps missing and at most 10 close names", () => {
  const { focusResult } = require("../graph.cjs");
  const suggestions = Array.from({ length: 12 }, (_, i) => ({ path: `docs/index-${i}.md`, name: `index-${i}.md` }));
  const value = focusResult({ focus: "index.html", nodes: [], truncated: false, limits: { depth: 2, maxFiles: 50 }, missing: true, suggestions });
  assert.equal(value.missing, true);
  assert.equal(value.suggestions.length, 10);
  assert.deepEqual(value.suggestions[0], { path: "docs/index-0.md", name: "index-0.md" });
  assert.equal(focusResult({ focus: "a.md", nodes: [], truncated: false, limits: { depth: 2, maxFiles: 50 } }).missing, undefined);
});
