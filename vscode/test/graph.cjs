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
