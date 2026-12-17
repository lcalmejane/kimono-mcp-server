"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  collaborationBaseKey, corpusRule, decodeToolResult, manifestHash, publishInBatches, scanReplica, validKnowledgePath,
} = require("../collaboration.cjs");

test("replica file paths reject traversal, symlinks targets, secrets and private specs", () => {
  for (const path of ["../README.md", "/etc/passwd", ".aikido/../README.md", ".git/config",
    ".aikido/spec/private.md", "credentials/token.txt", ".env", "keys/server.pem", "a\\b.md", "web/index.html"]) {
    assert.equal(validKnowledgePath(path), false, path);
  }
  for (const path of ["README.md", ".aikido/index.md", ".aikido/gen/README.md"]) {
    assert.equal(validKnowledgePath(path), true, path);
  }
});

test("replica baseline is scoped to both canonical workspace and remote target", () => {
  assert.notEqual(collaborationBaseKey("/workspace/a", "https://mcp.example"), collaborationBaseKey("/workspace/b", "https://mcp.example"));
  assert.notEqual(collaborationBaseKey("/workspace/a", "https://mcp.example"), collaborationBaseKey("/workspace/a", "https://other.example"));
  assert.match(manifestHash(Buffer.from("fixture")), /^[a-f0-9]{64}$/);
});

test("standalone manifest scanner respects file/path eligibility and bounded content", async t => {
  const fs = require("node:fs/promises"), path = require("node:path");
  const root = await fs.mkdtemp(path.join(__dirname, "../.local-runtime-replica-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  require("node:child_process").execFileSync("git", ["init", "--quiet", root]);
  await fs.writeFile(path.join(root, "README.md"), "# Knowledge\n");
  await fs.writeFile(path.join(root, ".gitignore"), "generated/\n");
  await fs.mkdir(path.join(root, "generated"));
  await fs.writeFile(path.join(root, "generated/large.cjs"), "x".repeat(256 * 1024 + 1));
  const result = await scanReplica(root);
  assert.ok(result.manifest["README.md"]);
  assert.ok(Object.keys(result.manifest).every(file => validKnowledgePath(file)));
  assert.equal(Object.keys(result.manifest).some(path => path.startsWith(".git/")), false);
  assert.equal(Object.hasOwn(result.manifest, "generated/large.cjs"), false);
  await fs.writeFile(path.join(root, "large.md"), "x".repeat(256 * 1024 + 1));
  const legacy = await scanReplica(root);
  assert.equal(Object.hasOwn(legacy.manifest, "large.md"), false);
  assert.deepEqual(legacy.skipped, ["large.md"]);
});

test("the server's corpus rule decides the files, with no global caps", async t => {
  const fs = require("node:fs/promises"), path = require("node:path");
  const rule = corpusRule({ corpus: { mode: "rag", extensions: [".md", ".html"], filenames: ["Dockerfile"], maxFileBytes: 4 * 1024 * 1024, excludesSpec: false } });
  assert.equal(validKnowledgePath("web/index.html", rule), true);
  assert.equal(validKnowledgePath("spec/notes.md", rule), true);
  assert.equal(validKnowledgePath("Dockerfile", rule), true);
  assert.equal(validKnowledgePath("tool.py", rule), false);
  assert.equal(validKnowledgePath("config/.env.local", rule), false);
  assert.equal(validKnowledgePath("deploy/terraform.tfstate", rule), false);
  assert.equal(validKnowledgePath("node_modules/a.md", rule), false);
  assert.equal(validKnowledgePath("any/file.bin", null), true);
  assert.equal(corpusRule({}).maxFileBytes, 256 * 1024);
  assert.throws(() => corpusRule({ corpus: { extensions: ".md" } }), /corpus rule/);
  const root = await fs.mkdtemp(path.join(__dirname, "../.local-runtime-replica-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  require("node:child_process").execFileSync("git", ["init", "--quiet", root]);
  for (let index = 0; index < 2100; index++) await fs.writeFile(path.join(root, `page-${index}.html`), `<p>${index}</p>`);
  await fs.writeFile(path.join(root, "big.md"), "x".repeat(3 * 1024 * 1024));
  await fs.writeFile(path.join(root, "binary.md"), Buffer.from([0x61, 0, 0x62]));
  await fs.writeFile(path.join(root, "latin1.md"), Buffer.from([0xe9]));
  const result = await scanReplica(root, rule);
  assert.equal(Object.keys(result.manifest).length, 2101);
  assert.ok(result.manifest["big.md"]);
  assert.deepEqual(result.skipped.sort(), ["binary.md", "latin1.md"]);
});

test("a large publication goes out in batches, conflicts first, each on the revision the previous one published", async () => {
  const hash = text => manifestHash(Buffer.from(text));
  const rule = corpusRule({ corpus: { mode: "aikido", extensions: [".md"], filenames: [], maxFileBytes: 2 * 1024 * 1024, excludesSpec: true } });
  const big = "y".repeat(300 * 1024);
  const changes = [
    { path: "a.md", content: big }, { path: "b.md", content: big }, { path: "c.md", content: null },
    { path: "conflict.md", content: "mine" },
  ];
  const localManifest = { "a.md": hash(big), "b.md": hash(big), "conflict.md": hash("mine"), "keep.md": hash("keep") };
  const localRecords = new Map([
    ["a.md", { path: "a.md", baseHash: null, localHash: hash(big) }],
    ["b.md", { path: "b.md", baseHash: hash("old b"), localHash: hash(big) }],
    ["c.md", { path: "c.md", baseHash: hash("c"), localHash: null }],
    ["conflict.md", { path: "conflict.md", baseHash: hash("base"), localHash: hash("mine") }],
  ]);
  const snapshotValue = { rule, localManifest, sharedVersion: "s0", baseVersion: "b0",
    conflicts: [{ path: "conflict.md", baseHash: hash("base"), localHash: hash("mine"), sharedHash: hash("theirs") }] };
  const calls = [], saved = [];
  let version = 0;
  const shared = { "b.md": hash("old b"), "c.md": hash("c"), "conflict.md": hash("mine"), "keep.md": hash("keep"), "other.md": hash("other") };
  const kimono = { async call(_tool, input) {
    calls.push(input);
    const value = input.operation === "status"
      ? { sharedVersion: `s${version}`, requestedRevision: { version: input.sharedVersion, manifest: shared } }
      : { published: true, sharedVersion: `s${++version}` };
    return JSON.stringify({ content: [{ type: "text", text: JSON.stringify(value) }] });
  } };
  const requests = await publishInBatches(kimono, snapshotValue, localRecords, changes, { "conflict.md": "local" }, async v => saved.push(v));
  const publishes = calls.filter(call => call.operation === "publish");
  assert.equal(requests, publishes.length);
  assert.ok(requests >= 2);
  assert.equal(publishes[0].changes[0].path, "conflict.md");
  assert.deepEqual(publishes[0].resolutions, { "conflict.md": "local" });
  assert.equal(publishes[0].baseVersion, "b0");
  const firstPaths = new Set(publishes[0].changes.map(change => change.path));
  for (const [file, record] of localRecords) {
    if (firstPaths.has(file)) continue;
    assert.equal(publishes[0].localManifest[file] ?? null, record.baseHash, file);
  }
  for (const [index, publish] of publishes.entries()) {
    assert.ok(Buffer.byteLength(JSON.stringify(publish)) < 1024 * 1024);
    if (index === 0) continue;
    assert.equal(publish.baseVersion, `s${index}`);
    assert.equal(publish.expectedSharedVersion, `s${index}`);
    assert.equal(publish.localManifest["other.md"], hash("other"));
  }
  assert.deepEqual(new Set(publishes.flatMap(publish => publish.changes.map(change => change.path))), new Set(changes.map(change => change.path)));
  assert.deepEqual(saved, publishes.map((_, index) => `s${index + 1}`));
});

test("MCP tool responses are decoded without trusting error or non-JSON content", () => {
  const encoded = JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ sharedVersion: "v1" }) }] });
  assert.deepEqual(decodeToolResult(encoded), { sharedVersion: "v1" });
  assert.deepEqual(decodeToolResult(JSON.stringify({ content: [{ type: "text", text: "Index updated." }] }), false),
    { message: "Index updated." });
  assert.throws(() => decodeToolResult(JSON.stringify({ isError: true, content: [] })), /tool error/);
  assert.throws(() => decodeToolResult(JSON.stringify({ content: [{ type: "text", text: "not json" }] })), /invalid JSON/);
});

test("Kimono pairs with Tatami Core by itself: project-scoped token, verified account, same-origin approval page", async () => {
  const { pairWithTatami } = require("../collaboration.cjs");
  const calls = [];
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
  let polls = 0;
  const fetcher = async (url, init) => {
    calls.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
    const route = new URL(url).pathname;
    if (route === "/extension-auth/pairings") return reply(201, { pairingId: "p1", pairingUrl: "https://tatami.example/extension-auth/approve?p=p1", expiresAt: Date.now() + 60_000 });
    if (route === "/extension-auth/pairings/poll") return reply(200, ++polls < 2 ? { status: "pending" } : { status: "approved", accessToken: "tok", projectId: "kb", expiresAt: Date.now() + 3_600_000 });
    if (route === "/api/me") { assert.equal(init.headers.Authorization, "Bearer tok"); return reply(200, { user: { id: "u1", name: "Ana" } }); }
    return reply(404, {});
  };
  const opened = [];
  const savedFetch = global.fetch; global.fetch = fetcher;
  try {
    const connection = await pairWithTatami("https://tatami.example", { openExternal: async url => opened.push(url), fetcher, intervalMs: 1 });
    assert.deepEqual({ origin: connection.origin, token: connection.token, projectId: connection.projectId, userName: connection.userName },
      { origin: "https://tatami.example", token: "tok", projectId: "kb", userName: "Ana" });
    assert.deepEqual(opened, ["https://tatami.example/extension-auth/approve?p=p1"]);
    assert.deepEqual(calls, ["POST /extension-auth/pairings", "POST /extension-auth/pairings/poll", "POST /extension-auth/pairings/poll", "GET /api/me"]);
    await assert.rejects(() => pairWithTatami("http://tatami.example", { openExternal: async () => {}, fetcher }), /HTTPS/);
    const foreign = async (url, init) => new URL(url).pathname === "/extension-auth/pairings"
      ? reply(201, { pairingId: "p", pairingUrl: "https://evil.example/x" }) : fetcher(url, init);
    await assert.rejects(() => pairWithTatami("https://tatami.example", { openExternal: async () => {}, fetcher: foreign }), /Unexpected/);
  } finally { global.fetch = savedFetch; }
});
