# Changelog

## 0.14.2 - 2026-12-31

- File graph: `focus` and `tree` also show the files linked by a call alone. Centring on a COBOL program now shows the
  job that runs it, as `impact` already did.
- Impact: a copybook used by many programs no longer hides jobs behind the paragraphs of these programs. A file reached
  as a whole is listed once, and a short `maxFiles` goes to new files first. The job that runs a program is also found
  from a sub-program called in one of its paragraphs.
- Impact: beyond level 1, each node names in `to` the files it depends on. The map draws these arrows, in the VS Code
  extension and in Tatami: each job faces the program it runs, and these programs come first in
  their column. The list below names them too.
- File graph: large projects work again. The analysis of files with many symbols could exceed 4 MiB and made every graph
  call fail. The first graph of a workspace of 7,500 files takes 6 seconds instead of 131.
- File graph: an updated graph equals a new one. After an edit, calls to other files could disappear from the edited
  file, and a function or program added, moved or removed did not reach the files that call it. They are now read again.
- File graph: strings at the top level of Python, Go and Rust files are no longer taken for imports, which reported broken
  links that do not exist.
- Impact with `since`: a one-line edit no longer reports the calls of the file as new, and a removed function or program
  shows the files that still call it.
- Mainframe, IBM i and 4GL languages: a call to a program only reaches programs, never a paragraph, a screen, a database or
  a JavaScript function of the same name. When several files answer, each gets a `weak` link; beyond 8, the call stays
  unresolved.
- Mainframe, IBM i and 4GL languages: `PROGRAM-ID` with the name on the next line, JCL procedures called by their member
  name, copybooks chosen by library and extension, qualified calls and nested procedures are read. Text between quotes
  and `DEFINE PROGRAM` are no longer taken for calls.
- File graph: one file with a `#` in its name made the whole graph fail. It is now left out alone, `tree` lists it in
  `leftOut`, and search still reads it.
- File graph: a file on which the analyser crashes or runs out of time is left out alone, and the graph names it in
  `leftOut`. It used to make the whole graph fail. Definitions nested thousands of levels deep, which crashed the
  analyser, are read down to 2,000 levels.
- The native program ends when the server that started it is killed, instead of using a processor until its work is done
  (macOS and Linux).
- File graph: long files are read much faster. A 1 MB style sheet, Rust or Kotlin file takes under 3 seconds instead of 8
  or more.
- File graph: a function imported from outside the project, such as `open` of Node.js, is no longer shown as a sure call to
  a function of the project with the same name, whatever its language. Functions imported from another package of the same
  repository by its package name are now uncertain (`weak`). A Java import always gives the same file when several modules
  hold the class.
- File graph: `type` also keeps the symbols of files of that type, and `tree` and `focus` list uncertain links in
  `weakLinks` and `weakBacklinks`.
- `cycles` over calls no longer counts a file that only calls its own procedures.
- Impact: a node reached by a sure path and an uncertain one is sure, whatever their order.
- Work sessions: `write` and `checkpoint` no longer need `snapshotId` in a bound session.
- Work sessions: no write is lost between several sessions or several Kimono servers on one worktree, and a change
  replaces its file in one step.
- Work sessions: reading a file that an editor or Git changed gives its content on disk, instead of the captured one.
- Work sessions: a conflict no longer gives the `current` fingerprint, which let an agent overwrite a file without reading
  it again. An invalid path or content refuses the whole batch before the first write; a file that cannot be written comes
  back in `conflicts` with its `error`, and the others are written.
- Work sessions: `write` keeps the encoding of the file (Windows-1252, UTF-16, UTF-8 with BOM), refuses symbolic links,
  and Git internals and `.env` files under any spelling. Renamed files, a ROOT that is a subfolder of its repository, and
  nested repositories are shown as they are in the worktree. A label open on several worktrees asks for `snapshotId`.
- Work sessions: when ROOT is a subfolder of its repository, `workRoot` must be the same subfolder of the worktree; the
  refusal gives the right path.

## 0.14.1 - 2026-12-31

- Work sessions: `write` refuses to change or delete an existing file without `base`, instead of overwriting what
  another agent wrote; the file comes back in `conflicts` with an `error`. New files still need no `base`. Clients that
  wrote existing files without it must now send it.
- Work sessions: `aikido_file` `read`, `metadata` and `ranges` return the `sha256` to send as `base`, so an agent no
  longer needs a refused write to learn it. `aikido_root` lists the `checked-writes` capability.
- Work sessions: a changed worktree file that is not UTF-8 is decoded like any other one, instead of losing its accents.

## 0.14.0 - 2026-12-31

- Mainframe, midrange and 4GL languages are indexed as code: COBOL and its copybooks, JCL, PL/I, mainframe assembler,
  REXX, Easytrieve, CICS and IMS screens, IMS databases, Natural, RPG (fixed and free), IBM i CL and DDS, SAS,
  Informix 4GL, Progress 4GL, ABAP, PL/SQL, PowerBuilder, Visual Basic 6, FoxPro and Clipper. Passages follow programs,
  paragraphs, procedures and steps; the graph follows calls and included members across languages, for example from a
  JCL step to its COBOL program, then to a Natural one.
- Also indexed by default: `.ada`, `.c++`, `meson.build`, `SConstruct`, `LICENCE` and `COPYING`. Ada, assembler, Fortran,
  Groovy, Pascal, Tcl, Visual Basic and shader files now use the code model instead of the documents one: the next index
  update processes these files again, and only them.
- `corpus.extensions` accepts up to 1024 entries.
- With a single model for the whole corpus, an unchanged `.cob` or `.cbl` file keeps its former passages until it changes
  or the semantic index is rebuilt.

## 0.13.0 - 2026-12-29

- Docker: installed embedding models persist. The image prepares `/home/node/.cache/kimono-models` for its user, and
  Compose mounts a `kimono-models` volume there; `KIMONO_MODELS_VOLUME` selects a host directory instead. Until now the
  models lived in the container: recreating it lost them and semantic search failed, and a volume mounted there was not
  writable. Existing deployments: add the volume, then install the models once more. Paths and settings are unchanged.

## 0.12.1 - 2026-12-29

- Semantic index: an index built with uncommitted edits is validated again once they are committed. Until now every
  later update stayed `concurrent-change`: the status said "ready" while semantic search always answered "preparing".
  An index already in that state is repaired at the next start, search or "Update index".
- Semantic index: files changed during a build are reported as such and checked again automatically, instead of
  showing an index as ready when it cannot be searched.
- Stdio server: it ends when the host closes its pipe. Servers no longer outlive the editor or agent that started them.

## 0.12.0 - 2026-12-22

- `aikido_graph` `vocabulary`: the project vocabulary (glossary concepts with their aliases, definition, `is_a` parents
  and `see_also`), page by page with `maxFiles` and `offset`, filtered by `query`. A companion or a router can load
  the project's concepts once instead of asking `concept` term by term.
- Docker image: ownership label of the official MCP Registry (`io.github.lcalmejane/kimono-mcp-server`), so that the
  registry entry can offer the image for installation.

## 0.11.2 - 2026-12-21

- VS Code extension: the `.mcp.json` entries it writes or completes now name its models folder and the embedding
  policy. A server started by an agent finds the models already downloaded and searches by meaning, not text only.
- Search: a passage holding an unclosed string with many escapes, or a long run of spaces, no longer freezes the
  server while results are ranked (two patterns of the scoring took exponential and cubic time).

## 0.11.1 - 2026-12-17

- VS Code extension: knowledge collaboration with a remote Kimono (compare, pull, "Kimono: Publish knowledge
  changes") applies the server's rule, now published by `aikido_collaboration` `guidance` as `corpus` (corpus
  extensions without Office/PDF originals, filenames, `maxFileBytes`, `spec/` exclusion). The extension carries the
  same files as the server, skips oversized, binary and non-UTF-8 files as the index does, and no longer applies the
  2,000-file, 256 KiB per file, 8 MiB and 512 KiB caps. A large publication goes out in several requests: conflicts
  and their choices first, then batches built on the revision the previous one published, stopped without
  overwriting by a concurrent publication. Servers 0.10 and earlier keep their former rule.

## 0.11.0 - 2026-12-17

- Collaboration, per-user overlays and remote sync carry the same files as the index: every UTF-8 text file the
  corpus config accepts (RAG list included), except sensitive paths and Office/PDF originals, instead of the fixed
  AI-KIDO extension list. Collaboration is available in RAG mode; remote Git sync stays AI-KIDO-only.
- Removed the collaboration-wide caps (2,000 files, 256 KiB per file, 8 MiB in total, 512 KiB publish request):
  the corpus `maxFiles`, `maxCorpusBytes` and `maxFileBytes` apply. Manifests reuse cached hashes, contents are read
  one file at a time, and a publication writes only the changed files to ROOT.

## 0.10.0 - 2026-12-11

- Node.js 26 (Docker images `node:26-trixie-slim`, CI, `engines >=26`, `@types/node` 26). `ignore` 7.0.17, Vitest 5.1.2.
- Rust: 24 Tree-sitter grammars updated (among them `tree-sitter-postgres` 19.0.0, `tree-sitter-objectscript` 2.0.3, `tree-sitter-t32` 10.0.0, `tree-sitter-c-sharp` 0.24.0, `tree-sitter-erlang` 0.23.0; licences unchanged), `sysinfo` 0.40.5, `sha2` 0.11.3, `safetensors` 0.8.0, `memmap2` 0.9.12. `ort` (2.0.0-rc.15 published), `ndarray` 0.17 and `tokenizers` 0.23 stay on the versions `embsearch-core` 0.3.4 requires.
- Bound sessions (K0b): `x-kimono-work-session` header (or `params._meta` over stdio), optional `snapshotId` (explicit, bound session, else live snapshot; every response names it), sessions owned by their opener (403 for another principal), tool profiles (`KIMONO_TOOLS=agent|full`, `x-kimono-tools`), call journal without queries, paths or content (`KIMONO_CALL_LOG`), and `capabilities` in `aikido_root`.
- Code graph (`code-graph/1`, contract and fixtures shared with tatami-views, link rules embedded): one native Tree-sitter analysis produces passages, symbols and references; file and symbol graph per snapshot with incremental update and an optional watcher (`KIMONO_WATCH`, started and stopped with the server). Calls between symbols come from Tree-sitter with a confidence (`import`, `local`, `name`; `name` edges are weak), no LSP.
- `aikido_graph`: `tree`, `focus`, `find`, `links`, `backlinks`, `broken`, `impact` (with reached `tests` and `since` a snapshot or Git revision), `concept`, `orphans` and `cycles` audits, bounded by node and byte budgets. `aikido_file outline` lists the symbols of a code file; `aikido_search` gains `snap: "symbol"`, `expand: "graph"` and the `pack` option (symbols, signatures, ranges and neighbours in one call). Capabilities announced in `aikido_root`: `code-graph`, `pack`, `graph-impact`.
- `aikido_graph` excluded targets: a link whose target exists on disk but stays out of the corpus (.gitignore, `.git/info/exclude`, corpus policy, hidden path, outside a narrowed snapshot) is no longer reported broken; it moves to an optional `excluded` list (`{path, reason}`) on `tree`, `focus` and `broken` nodes, and `broken` gains a top-level `excluded` list of files whose only unresolved links are excluded. Existence is checked on the source tree, symlinks resolved, never outside ROOT, cached per snapshot. Additive `code-graph/1` change (`excludedTarget`).
- **Focus outside the corpus**: `aikido_graph focus` on a folder centres on its home page (`index.md`, `index.html`); on a path absent from the corpus it answers `missing: true` with up to 10 files of a close name (same name, then same stem) instead of an empty sub-graph. The Kimono panel says so and lists them.
- Ontology (`ontology/1`): one type registry for structure, `kind` and the search `type` filter; glossary concepts become nodes with `is_a` and `see_also` (optional *Parent* and *See also* columns) and `mentions` edges to code. Markdown under `workflows/` is typed `workflow`.
- Index `kimono-semantic-v3`: passages follow symbols and embed a context header (path, enclosing symbols or headings). **A reindex is required.**
- Ranking (D0): file role per query target, term location (symbol name > signature > docstring > body > comment), usage queries, ontology hops, graph centrality, weighted reciprocal-rank fusion per embedding profile and diversity (one passage per symbol). Ties are no longer broken by file name. Code benchmark MRR: text 0.341 → 0.528, semantic 0.181 → 0.638, hybrid 0.251 → 0.646. The score breakdown is shown with `detail: "locations"` or `"excerpts"`. Query vectors are cached per model, with one or two embedding profiles.
- Optional reranker: `bge-reranker-v2-m3` (Apache-2.0, int8 ONNX, about 571 MB) offered for download through `aikido_models install` with `confirmed`, never bundled; off by default (`KIMONO_SEMANTIC_RERANK`), first 20 candidates, 128 tokens, 2.5 s budget, D0 order kept on any failure, final order fused with D0. It helps French queries and prose and is not recommended for code (latency about 0.8 s on CPU). Asked per search with `rerank: true` (also passed on by `pack`) or by the variable; the response carries a `rerank` field (applied or not, reason, time), a degraded result is never cached, and `aikido_models status` lists the rerankers with licence, card, size and installed state.
- Sessions: `close` and `status` limited to the caller's sessions (`otherSessions` counts the rest); optional `KIMONO_WORK_ROOT_TEMPLATE` ties a `workRoot` to the caller's folder (`{principal}`, `{project}`).
- VS Code: `kimono.tools` (default `agent`), `kimono.watch` (default on) and a graph section in the panel.
- Management panel (VS Code and Tatami Core, same shared view): the search test offers the graph options `expand` (neighbours per result), `snap` (enclosing symbol), `pack` (one-call context shown readably: symbols, signatures, callers and callees, neighbours, further hits, leftover ranges) and the reranker (disabled with a hint when its model is missing); the file graph runs every panel operation (Focus, Find, Impact with reached tests and optional `since`, Broken links with excluded targets and reasons, Orphans, Cycles, Concept with its glossary row), with a plain SVG map of the focused neighbourhood and of an impact, nodes clickable to refocus. Requests are whitelisted and bounded on both hosts.
- Graph fixes before release: a scoped package import in code (`@scope/name/sub.js`) is a bare specifier, weak and never reported broken (link rule `explicit`); in the panel focus, a reciprocal file is listed among both incoming and outgoing files, so the lists match the counts.
- Licence: the graph engine and link rules ported from tatami-views are republished under MIT (see `THIRD_PARTY_NOTICES.md`).
- Concurrency for several agents on one server: the native worker serves a query lane (`KIMONO_SEMANTIC_QUERY_CONCURRENCY`, default 4, with `KIMONO_SEMANTIC_QUERY_SESSIONS` model sessions, default 2) beside a one-at-a-time maintenance lane, so searches, stats and embeddings no longer wait behind index updates or code analysis; the queue bound is configurable (`KIMONO_SEMANTIC_QUEUE_LIMIT`, default 64 per lane, was 8) and cancelling one request no longer restarts the worker. `aikido_search` batches run concurrently (`KIMONO_SEARCH_BATCH_CONCURRENCY`, default 4) with a fair share of `maxBytes` per query and their query vectors computed in one model call; all `fgr` processes share one pool (`KIMONO_GREP_CONCURRENCY`, default CPU count) and literal searches of a fresh index run together; `expand: "graph"` fetches neighbours concurrently (`KIMONO_EXPAND_CONCURRENCY`, default 8). The loaded model and its memory are kept for the life of the worker.

## 0.9.19 - 2026-12-09

- Work session lease: every operation renews a session; it closes after 30 minutes idle (`KIMONO_SESSION_IDLE_MS`), on explicit `close`, when its last holder ends it, or when its worktree is gone. Uncommitted files are listed in a closed-session journal, never committed. `status` lists open sessions and recent closures.

## 0.9.18 - 2026-12-05

- Shared work sessions: the sub-agents of one task share a session id over the task worktree (`aikido_snapshot` with `session` and `workRoot`). `write` is serialized per worktree with optional per-file SHA-256 `base` checks (conflicts are returned, nothing overwritten); `checkpoint` commits one finished step locally, never pushed. Test: 4 agents × 10 edits, about 155 ms through the session versus about 4.5 s with one Git worktree per agent and merges (Apple M4 Max).

## 0.9.17 - 2026-12-05

- Work view: `begin` with `workRoot` gives a read-only snapshot of a task worktree that reuses the ROOT index and rereads only the differing files. Allowed: a Git worktree of the same repository or a folder under `KIMONO_WORK_ROOTS`. Default live snapshot limit 32 (configurable up to 256).

## 0.9.16 - 2026-12-01

- AI-KIDO 1.6.0: the Memory Bank folder is `.aikido/` (constant `AIKIDO_DIR`); entry point `.aikido/index.md` or `index.md`. A project, local or remote, that still has only `prompts/index.md` is refused with a migration message instead of being indexed.

## 0.9.15 - 2026-11-24

- Tests: the packaged VSIX test asks `aikido_models status` with `detail: true`, as the panels do since 0.9.14 (0.9.14 was tagged but never released).

## 0.9.14 - 2026-11-23

- MCP: compact responses by default, full detail on option. `aikido_git infos` summarizes document fingerprints by `basisFingerprint` and `documentCount` and bounds dirty lists to 20 entries with their total (`detail: true` returns everything). `aikido_root status` omits the corpus configuration and skipped files, and `aikido_models status` lists only the required models, unless `detail: true` is set; the VS Code and Tatami panels ask for the full catalogue.
- MCP: `aikido_file` reads and ranges, and the general `aikido` read, return only the `snapshotId`; `version` and `provenance` come with `aikido_snapshot begin`, and the document header with `operation=metadata`.
- MCP: `KIMONO_GENERAL_TOOL=false` hides the general `aikido` tool from the tool list (about 3 KB of schema) for clients that use the specialized tools; calls to it stay accepted.

## 0.9.13 - 2026-11-18

- CI: reuse successful same-commit main validation and Linux package artifacts for version tags; cache verified native bundles, Rust workspaces/tools and Docker layers, and share tested Linux engines with container builds.
- CI: build and smoke-test multi-architecture containers on native runners before publishing; serialize Marketplace retries after transient upload failures.
- Build hygiene: move test-only Tree-sitter grammars to dev-dependencies without reducing grammar coverage; update vulnerable Hono runtime dependencies and approve only reviewed npm lifecycle scripts.

## 0.9.12 - 2026-11-18

- VS Code: the extension failed to activate on every platform since 0.9.10 because `collaboration.cjs` was missing from the VSIX (no Kimono view data provider, MCP launcher left pointing at the previous version). The file is now packaged; a unit test checks that every local module the extension loads is listed in the manifest, and the VSIX integration test loads the extension from the archive.

## 0.9.11 - 2026-11-18

- ONNX Runtime 1.32.0 (from 1.31.0; `darwin-x64` stays on 1.23.2, the last release with a macOS Intel library), now taken from Microsoft's official NuGet package `Microsoft.ML.OnnxRuntime`: the GitHub release archives (`github.com/microsoft/onnxruntime`) are no longer reachable, which broke the Docker image and native bundle builds of 0.9.10. One package per version, SHA-256 pinned in `semantic/versions.json` (`onnxPackages`); native libraries and licences extracted by a pure Node reader (`scripts/onnxruntime-package.mjs`, no unzip/tar/PowerShell).
- Dependency check (`Check latest search dependencies`): ONNX Runtime versions read from NuGet; the `ort` Rust binding is now tracked too (upgrade required only when the latest `embsearch-core` allows it — `ort` 2.0.0-rc.15 is published but `embsearch-core` 0.3.4 still pins 2.0.0-rc.10).
- Docker image on Debian 13 (`node:24-trixie-slim`, `rust:1-trixie`).
- Dependencies: `@modelcontextprotocol/sdk` 1.32.2, `fast-xml-parser` 5.12.1, `ignore` 7.0.16, TypeScript 7.0.2, Vitest 5.1.0, `@vscode/vsce` 4.1.1, `@types/yauzl` 3.4.0 (`@types/node` stays on 24, the Node.js LTS used at runtime).

## 0.9.10 - 2026-11-17

- VS Code: integration API (version 1) returned by the extension: `connection(root?)` gives consumers the Kimono chosen here, remote and shared (URL plus bearer header, bound to its endpoint) or embedded (complete stdio launch: command, arguments, working directory and isolated environment); `undefined` when disabled or in an untrusted workspace. `onDidChange` follows configuration changes. Tatami Agent and the Tatami Core Agent extension consume Kimono through it instead of embedding their own.
- VS Code: knowledge collaboration moved here from Tatami Agent: **Compare shared knowledge**, **Pull shared knowledge**, **Publish knowledge changes** and **Reindex local knowledge**, against a remote Kimono replica or a Tatami Core project. Kimono pairs with Tatami Core by itself (**Connect to Tatami Core** / **Disconnect from Tatami Core**: extension pairing, project-scoped token, verified account).
- VS Code: `KIMONO_DEFAULT_MODE` (`embedded`, `remote` or `disabled`) sets a host default mode used only when no `kimono.mode` is chosen (Tatami IDE image: `disabled`).

## 0.9.9 - 2026-11-11

- Snapshots: one snapshot per prompt by default (`KIMONO_SNAPSHOT_SCOPE=prompt`; VS Code `kimono.snapshotScope`). `begin` reuses the caller's live snapshot for the same user, `owner` and paths only while the corpus (and that owner's overlay) is unchanged (`reused: true`), so a new begin still sees every edit; `fresh: true` always captures. `end` releases (`retained: true`); a released snapshot closes once idle (`KIMONO_SNAPSHOT_IDLE_MS`, 120 s), one never ended after `KIMONO_SNAPSHOT_HELD_IDLE_MS`, all at shutdown; a replaced snapshot stays readable for its holders. Lifetime slides with use up to `KIMONO_SNAPSHOT_MAX_MS` (1 h). At the count or byte limit, released snapshots are evicted first. Behind a trusted proxy the `x-kimono-principal` header names the user (Tatami: one instance per project, per-user snapshots); `owner` keeps its overlay meaning. `session` keeps one per server session; `call` restores one per begin/end. Use cases to preserve: docs/retrieval.md.
- Corpus accounting: every file Git keeps is indexed (excluded directories, temporary files and env templates as metadata only; files tracked despite .gitignore with content); `.git/info/exclude` is honoured; status reports indexed / Git files per repository with the reason for anything outside. Snapshots reuse the semantic index by per-document basis when the corpus fingerprint is unknown (dirty tree).
- Embedding: `custom` policy picks one catalogue model for code files and one for documents (`aikido_models configure` with `custom: {code, documents}`; VS Code `kimono.embeddingCodeModel` / `kimono.embeddingDocumentsModel`; panel pickers in VS Code and Tatami). `auto-speed` is the default everywhere.
- Embedding catalogue: Jina v2 base code, BGE-M3, Nomic Embed Text v1.5, mxbai-embed-large v1, multilingual E5 large and all-MiniLM-L6-v2 (int8 ONNX, pinned revision, size and SHA-256). Opt-in real test: `KIMONO_TEST_MODEL_DOWNLOADS=1`.
- Engine: downloaded ONNX models get only the inputs their graph declares (XLM-R models have no `token_type_ids`); the bundled E5 keeps its original path.
- Indexing: a new embedding policy stops the running index operation instead of refusing; server shutdown cancels indexing cleanly (locks released, previous generation kept).
- Tree-sitter 0.27.2 (from 0.25.10). All 24 official grammars plus 169 compatible third-party grammars (174 more languages, one crate per C symbol, licences checked). Official grammars keep hand-written definition rules; third-party ones use a generic rule. JSON is split on top-level keys, JSDoc `@typedef`/`@callback`/`@interface` blocks are boundaries. GPL/LGPL grammars (`jq`, `toon`, `caddy`, `fsm`) are excluded from the MIT binary. Generated from `scripts/tree-sitter-grammars.json` by `scripts/generate-grammars.mjs`.
- Status reports indexed files per repository.

## 0.9.8 - 2026-11-11

- VS Code: version-free launcher. Each activation writes `<globalStorage>/bin/kimono-mcp` (`kimono-mcp.cmd` on Windows) pointing at the running extension, so agent hosts (Claude Code `.mcp.json`, etc.) keep working across updates.
- VS Code: existing Kimono entries of the workspace `.mcp.json` (versioned extension paths or the launcher) are migrated to the launcher on activation, install and update included; other servers are never touched. Setting `kimono.syncMcpJson` (default on).
- VS Code: nested Git repositories under the ROOT (up to 3 levels, hidden folders and `node_modules` skipped; clones and submodules) are declared automatically, after `kimono.repositories`. Setting `kimono.discoverRepositories` (default on).
- VS Code: **Autoconfig** command and panel button: saves the discovered repositories into `kimono.repositories` and writes or updates `.mcp.json`.

## 0.9.7 - 2026-11-09

- Projects with several Git repositories: declare them in `repositories` (`path`, optional `name`, `gitUrl`, `branch`) in the corpus config or the project policy, beside `gitUrl`. A declared nested repository is indexed even when the parent `.gitignore` ignores it, under its own ignore rules only (independent sub-repositories such as `tatami-agent/` inside `tatami-core/`). Paths are ROOT-relative, unique, without traversal or globs; URLs are credential-free.
- `aikido_search` accepts `repository` (declared name or path; `root` is ROOT minus its declared repositories).
- `aikido_git infos` returns `repositories`: HEAD, branch, upstream and status of each declared repository; a missing one is reported `available:false`.
- The index basis folds each declared repository's HEAD and status in, so a commit or edit inside it invalidates reuse like a change in ROOT.
- `KIMONO_REPOSITORIES` (JSON array) adds host-provided declarations to the config file's list.
- VS Code: new per-folder setting `kimono.repositories`, passed to the embedded server; the management panel edits the paths per folder and its search test gains a repository selector. `kimono.configFile` now mentions `repositories`.
- Remote `sync` still clones ROOT only.

## 0.9.6 - 2026-11-07

- New read-only tool `aikido_structure`: compact file tree of the caller's snapshot (staged overlay included), under the Kimono ignore rules, with a type and an `idx` (indexed or not) flag per file. It scopes to a `path`, limits `depth`, filters by `type`/`idx`, and answers `{unchanged:true}` when `since` matches the current `v`. Types come from a built-in table covering everything Kimono indexes plus common non-indexed files, overridable with `KIMONO_TYPES_FILE` (glob rules, optional `head` regex on the first 2 KB to tell apart documents sharing an extension).
- Index many more languages and project files in RAG mode: .NET (`.cs`, `.fs`, `.vb`, `.csproj`, `.fsproj`, `.sln`, `.props`, `.targets`, `.razor`, `.cshtml`, `.xaml`, `.resx`, `nuget.config`, `global.json`), Go (`.go`, `go.mod`, `go.sum`, `go.work`, templates), JVM (Kotlin, Groovy, Gradle, `pom.xml`), Swift, Dart, Zig, Haskell, OCaml, Elixir, PowerShell, Bicep, Thrift, Bazel and other common build files. Extensionless build files (`Dockerfile`, `Makefile`, `Podfile`, `gradlew`…) are matched by name.
- Skip generated output of those ecosystems: `.vs`, `.nuget`, `TestResults`, `Pods`, `DerivedData`, `.dart_tool`, `.stack-work`, `_build`, `.angular`, `.svelte-kit` and similar. `bin` and `obj` are excluded only beside a `.csproj`/`.fsproj`/`.vbproj`, so ordinary `bin/` source folders (for example Go `cmd` helpers) stay indexed.
- Treat more files as secrets and never index them: `*.snk`, `*.jks`, `*.keystore`, `*.p8`, `*.publishsettings`, `*.tfstate`, `*.csproj.user`, `*.pubxml.user`, `secrets.json`, `.pgpass`, `.dockercfg`, `.git-credentials`. `.npmrc` stays excluded from the file list because it can hold tokens.
- Docker images now include [RTK](https://github.com/rtk-ai/rtk) v1.1.0 (Apache-2.0), built from source (`--no-default-features`, no telemetry endpoint) so shells opened in the container produce condensed output. `RTK_TELEMETRY_DISABLED=1` is set as a precaution.
- Management panel (`vscode/management/kimono-view.css`): outside a VS Code webview the colours now follow the AI-KIDO UI kit tokens (`--aw-*`) before the legacy Tatami variables, so the panel takes the light, dark and gold themes of Tatami Core and Tatami Agent. Card radius uses `--aw-radius-md`; action groups use a 12 px gap. In a webview the `--vscode-*` theme variables still win.

## 0.9.5 - 2026-11-01

- Add the `darwin-x64` (macOS Intel) VSIX and native bundle. No Intel package was published before, so VS Code on an Intel Mac reported the extension as impossible to install. It is built on the `macos-15-intel` runner and published with the other four targets.
- ONNX Runtime stopped publishing `osx-x86_64` archives after 1.23.2, so this target pins 1.23.2 (SHA-256 `d10359e1…`, requires macOS 13.4 or later) through a per-target `onnxRuntime` field in `semantic/versions.json`. The other targets keep 1.31.0. The CI embedding smoke test (384 dimensions) on an Intel runner is the gate for this pairing with `ort` 2.0.0-rc.10; it has not been run yet.

## 0.9.4 - 2026-11-01

- Speed up literal search on large corpora. An unfiltered query now makes one `fgr` call per index instead of one call per 12,000-byte batch of `--include` globs (275 calls, about 10 s, on 13,241 documents); scope is enforced on the result.
- When `fgr` truncated its output and discarded out-of-scope files, the query falls back to the exact scoped batches, so results are unchanged. Batches now run four at a time (`KIMONO_FGR_CONCURRENCY`, 1-16) and are folded in order.
- Build the darwin-arm64 bundle and VSIX on `macos-15` (`macos-14` is retired on 2026-11-02).

## 0.9.3 - 2026-10-31

- Fix the packaged VSIX smoke test: the generic stdio session now pins the bundled `e5` model, because the new `auto-speed` default needs a confirmed model download and logged a semantic preparation failure. No runtime change; 0.9.2 shipped only the container image.

## 0.9.2 - 2026-10-31

- Add `benchmarks/enterprise-rag-docs.json`, a with/without-Kimono harness campaign
  over 13,241 public enterprise documents (GitHub pull requests and Confluence
  pages from EnterpriseRAG-Bench, used as corpus content only) with three research
  tasks written for this project. The dry run and the MCP warm-up are validated;
  no measurement exists yet because the Copilot plan hit its additional usage limit
  (`402 additional_spend_limit_reached`). See `docs/harness-benchmark.md`.
- Let `scripts/bench-embedding.mjs` run on large corpora: `--workers N` bounds the
  semantic workers (the per-core default was killed by the Docker VM memory
  limit), `--modes` selects text, semantic and/or hybrid, and the search snapshot
  is renewed before its 15-minute expiry so a long lexical pass no longer breaks
  the following modes. Failed rows now keep the end of the error message.
- Add `scripts/enterprise-rag-cases.mjs` and `scripts/enterprise-rag-report.mjs` to
  run the public EnterpriseRAG-Bench questions against Kimono and report hit rate
  and MRR per question category (see `docs/harness-benchmark.md`).
- Add a benchmark database: JSON records validated by
  `benchmarks/db/record.schema.json`, an `index.json` with per-client/model
  medians, and `npm run bench:db` to import a `bench-harness` run or a
  `bench-embedding` result, validate (schema, consistent percentages, no local
  paths or secrets) and rebuild the index. Add a configuration template and an
  adapter skeleton so any LLM client can be benchmarked with and without Kimono
  (see `docs/benchmark-database.md`). Existing Gemini reports are imported as
  records.
- Add automatic per-user delta synchronization to `aikido_collaboration`:
  `mode` detects `same-root` (verified embedded stdio on this exact ROOT) versus
  `replica`; `stage`, `overlay`, `sync` and `discard` keep a persistent
  per-user overlay with `pending`, `integrated` and `conflict` statuses,
  explicit conflict resolution (no last-write-wins) and concurrent-user
  serialization. `sync` reindexes the published paths and never undoes a
  publication when indexing fails.
- Let `aikido_snapshot` `begin` take an `owner` to capture the shared ROOT merged
  with that user's overlay, leaving other users and plain snapshots unchanged.
- Keep the exposed tool catalog under its byte budget by condensing schema
  descriptions.
- Publish the embedding mode in the semantic index status: the active policy,
  whether it is Mixed (documents + code) and, per profile, its model, state
  (`pending`, `running`, `done`, `error`) and own counters. The two profiles of
  a Mixed rebuild no longer share one progress bar, so the second profile's
  progress is no longer frozen by the first one's.
- Publish model downloads (`downloads`: bytes, total, file, state) in
  `aikido_index status` and `aikido_models status`, and keep finished or failed
  ones visible for one minute. `aikido_models install` now starts the pinned
  download and returns after at most 750 ms (`installing: true`) instead of
  blocking until the end, so a 500 MB model no longer outlives the RPC timeout.
  The shared panels show the mode, each profile and a download progress bar and
  keep their fast refresh while a download runs.
- Add `aikido_index` `cancel` and `reset`. `cancel` stops the running semantic
  indexing (the status keeps reporting it until the worker has really stopped);
  `reset` deletes the whole semantic index while keeping sources, snapshots, the
  lexical index and the embedding policy, so the next update rebuilds it. Both
  answer immediately and take no `background` flag. The Kimono extension, Tatami
  Agent and Tatami Core panels expose them as **Stop** and **Delete the index**;
  deletion asks for confirmation.
- Use `auto-speed` as the default embedding policy when none is configured.

## 0.9.0 - 2026-10-29

- Keep the native embedding worker and model session warm across operations,
  publish worker lifecycle and measured cache/runtime diagnostics, and surface
  model, warm-index, CPU-budget and memory-estimate details in the shared
  management panels.
- Reuse verified document fingerprints and fresh semantic indexes during
  incremental maintenance; correct stale fingerprint reuse when Git state is
  unavailable.
- Bound semantic candidate selection and request queuing, improve code-oriented
  query signals and syntax-aware chunking, and preserve explicit error behavior.
- Keep the experimental code embedding profile disabled by default.
- Preserve the independent immutable snapshot lifecycle and snapshot search
  behavior.

## 0.8.0 - 2026-10-28

- Cache raw search results per immutable snapshot in bounded memory (128 entries,
  8 MiB), sharing identical in-flight computations across response formats.
  Discard failures/partial results and clear cached results on snapshot disposal.

- Auto-size CPU model workers and embedding batches using configurable
  per-process CPU/RAM planning budgets (80% by default), respecting visible
  container limits. Expose budgets and memory estimates in runtime status,
  retain explicit overrides and wire the settings through IDE/Compose hosts.

- Report the package name and version through `aikido_root` status and
  authenticated HTTP status/readiness responses. Use the same package metadata
  for MCP initialization instead of the stale hard-coded server version.

## 0.7.1 - 2026-10-28

- Fix the packaged VSIX integration test for quiet production diagnostics: MCP
  sessions prove readiness, stderr must not contain startup messages and stays
  bounded; retry Windows cleanup of briefly locked executables. Version 0.7.0
  was tagged but not released because this check failed.

## 0.7.0 - 2026-10-28

- Default to error-only stderr diagnostics with no internal trace files; keep
  optional debug output and native diagnostics bounded per operation. Preserve
  live status without appending history. Rotate standalone Compose logs at
  2 x 5 MB and document disabling retention or using an external syslog stream.
- Bound embedding result memory with backpressure and insert each embedded batch
  directly into the in-memory index, without any temporary vector file; stream model hashes and state serialization, and avoid cloning retained chunks.
- Balance short and long embedding batches instead of placing all expensive
  batches at the end; expose each batch's duration in progress and status.
- Default to one ONNX model session to avoid automatic model duplication.
  Explicit CPU worker/thread/batch settings remain supported.
- Benchmark CPU and available CUDA/CoreML providers at first model use and reuse
  the fastest measured provider for the server session. Expose timings and
  provider selection in responses and shared management panels; explicit
  unavailable providers fail. Add the standalone `kimono.semanticDevice` setting.
- Stream native progress with bounded diagnostic retention instead of buffering
  every progress event until process exit.

## 0.6.6 - 2026-10-25

- Indexing no longer fails on non-UTF-8 documents: text is decoded as UTF-8,
  UTF-16 (BOM) or Windows-1252.
- RAG extracts Excel `.xlsx` worksheet rows with A1 addresses, Word `.docx`
  paragraphs, PowerPoint `.pptx` slide text and tables in presentation order
  with slide numbers, and PDF text through local Poppler. Docker includes `pdftotext`;
  native and embedded hosts can install it separately.
- Unsupported, binary, oversized and unreadable files remain searchable by
  filename, ROOT-relative path, extension, size and modification time. Explicit
  `metadata-only` records, stderr diagnostics and corpus counters distinguish
  unavailable contents. Ignore, include/exclude and safety rules still apply.
- Snapshots preserve extracted text and metadata without rewriting originals;
  AI-KIDO text publication and remote sync exclude derived/binary documents.
- The semantic helper skips only the passages whose embedding fails instead of
  failing the whole update (`skippedChunks` in its response/status). Its index
  basis remains partial when passages are skipped; systemic model failures
  still fail explicitly.

## 0.6.5 - 2026-10-25

- Clarify installation paths for Marketplace-compatible IDEs, Docker and
  native MCP stdio clients in English and French user documentation.
- Document the published GHCR image, version tags and its use as a remote HTTP
  MCP server for GitHub Copilot cloud agent.
- Refresh user-facing RAG, AI-KIDO and measured benchmark descriptions.

## 0.6.4 - 2026-10-25

- Set the VS Code Marketplace display name to `Kimono RAG MCP by AI-KIDO`
  after the Marketplace reported `Kimono MCP` was already taken. The extension
  slug remains `kimono-rag-mcp`.

## 0.6.3 - 2026-10-25

- Rename the VS Code extension slug to `kimono-rag-mcp` after Marketplace
  rejected the previous slug as already existing; the publisher remains
  `ai-kido`. This changes the VS Code extension ID to
  `ai-kido.kimono-rag-mcp`. Reinstall the new extension ID alongside existing
  settings as needed; VS Code treats publisher/name changes as a separate
  extension identity.

## 0.6.2 - 2026-10-25

- VS Code: Kimono Activity Bar view (same kimono icon as Tatami), a management
  panel (settings, per-folder ROOT, remote token, MCP shortcuts, search test
  across modes with recall/precision) and a text status-bar entry. Marketplace
  icon follows the Tatami/AI-KIDO style (dark ensō, blue→teal gradient).
- Live semantic indexing status: files, estimated tokens and chunks
  indexed/total, rate and ETA, published atomically to `KIMONO_STATUS_FILE`
  (default `<cache>/semantic-status.json`) and shared by every process on the
  same ROOT. The panel search test requests `detail=compact`, parses `ranges`
  and displays the exact MCP payload separately from its comparison report.
  No automatic file/excerpt reads, in either RAG or AI-KIDO mode.
  The Activity Bar icon opens the central panel directly, without an intermediate
  navigation tree. Index locks record their owner; another live indexer is awaited
  (`waiting`) instead of failing, and a dead same-host owner is reclaimed.
- One bilingual (automatic FR/EN) management panel shared by the standalone
  extension, Tatami Agent and the Tatami Core web UI: common view
  (`kimono-view.js`), status formatter (`status-format.js`) and stylesheet,
  in a fixed canonical layout. Products fill only their integration sections.
- Anchor native lexical include filters to ROOT so basename matches cannot
  escape a query batch (for example root and nested `README.md` files).
- HTTP readiness accepts standard RAG folders without AI-KIDO entry points;
  authenticated status exposes the active corpus mode.
- Prepare embedded MCP definitions during discovery, not only in the optional
  resolver. Agent hosts that launch the discovered command directly now receive
  the verified bundled engine paths, isolated cache/environment and configured
  corpus mode. Keep remote tokens late-bound in the resolver. Packaged integration
  tests launch both AI-KIDO and RAG without calling the resolver first.

## 0.6.1 - 2026-10-25

- Use `ai-kido.kimono-mcp` as the VSIX identity and future Marketplace namespace,
  rather than a personal publisher. Marketplace availability/access must still
  be verified before submission. Settings lookup uses the installed extension ID.
- Supersedes the unpublished 0.6.0 tag: its distribution/container workflows
  were cancelled before release publication when the publisher choice changed.

## 0.6.0 - 2026-10-25 (unpublished)

- Smaller exposed retrieval definitions (22.5% fewer serialized bytes across
  snapshot/search/file, including batching). `aikido_search` and its `aikido`
  alias accept 1–20 ordered `queries`, sharing filters/mode, one snapshot and
  a total response budget; per-query errors/statuses and `nextQuery` remain
  explicit. Combine hits into the existing 1–50 merged `aikido_file ranges`
  batch. Updated initialization/client guidance and regression tests; no new
  end-to-end model-token savings claimed.
- Search now defaults to minimal `detail=compact`: paths and inclusive line-range
  pairs, no excerpts/scores/repeated provenance. `locations` and `excerpts` remain
  explicit diagnostics; failures/truncation stay visible. Snapshot line counts
  are reused across searches. Added fixed Gemini 3.8 Flash benchmark config.
- Replayable paired harness benchmark with frozen corpus hashes, Copilot CLI
  adapter, configurable external-adapter protocol, real usage telemetry,
  persisted evidence and quality gates, tool/MCP isolation audits, shared CLI
  download caching, disk preflight and timeout-aware paired metrics.
  The current batched-runtime pilot supersedes previous development campaigns;
  old reports and private campaign evidence removed at the owner's request.
- Generic local RAG is now the default, without AI-KIDO entry-point requirements;
  explicitly select `aikido` to retain AI-KIDO discovery, private specs and
  collaboration (migration required for 0.5.x AI-KIDO clients).
- Root/nested gitignore exclusions apply to both modes and all retrieval/index
  paths; dependency/build exclusions remain enforced without ignore files.
- Broad source-language/extensionless-file coverage, validated host-only corpus
  configuration, include/exclude globs, per-root/policy cache isolation and
  explicit scan counts and bounded large-corpus budgets.
- Scoped immutable research snapshots, configurable TTL/count/byte budgets,
  streaming semantic requests, per-document fingerprinting, disk-staged lexical
  updates and bounded native query argument batches for large repositories.
- RAG is read-only for project files; collaboration publication and remote Git
  retarget/sync remain AI-KIDO-only. Generic sources are evidence, not personas.
- VS Code corpus settings and portable stdio launcher for other MCP clients;
  local RAG guide with Copilot, Claude Code, Codex and Antigravity configuration,
  token-frugal retrieval instructions and privacy/measurement limitations.
- VSIX publisher identity is now `lcalmejane.kimono-mcp`, preparing the owner's
  Marketplace namespace. Replace the older `tatami.kimono-mcp` VSIX manually
  and re-enter remote credentials; GitHub publication does not publish Marketplace.
- Separate reusable CLI commands from the executable entry point so bundling
  cannot start the MCP twice; package provenance flags uncommitted sources.

## 0.5.0 - 2026-10-25

- Standalone Kimono MCP VS Code extension, with native MCP registration, trusted
  local multi-root workspaces, optional remote HTTP and endpoint-scoped bearer
  tokens in SecretStorage. Independent of Tatami Core and Agent.
- GitHub CI packages platform VSIX files with Node.js, MCP server, lexical and
  semantic engines/model; verifies packaged MCP/native behavior before publishing
  tagged releases with provenance and checksums. Bilingual integration guide.

## 0.3.0 - 2026-10-17

- Genuine paths-scoped index updates for a file, file list or directory subtree, including missing targets as deletions. Only selected source bodies are read and literal batch shards index only selected changes; semantic synchronization retains untouched vectors without re-embedding.
- `aikido_index` adds `mode=all`, independent per-engine added/modified/deleted JSON reports, scoped cold caches, explicit validation and unchanged global automatic search freshness. CLI accepts `--mode all --paths '["prompts/concepts"]'`.
- Actual fast-grep/ONNX regression tests cover targeting, deletion (including empty files), directory boundaries, exclusions, symlinks, independent baselines and automatic full refresh.

## 0.2.0 - 2026-10-17

- Progressive JSON retrieval aligned with AI-KIDO structure V3.1: deterministic SHA-256 path IDs, file/header/type/check metadata, paginated filtered discovery and MCP resource/prompt catalogues.
- Source-grounded search ranges with bounded context/excerpts, deduplicated document headers, UTF-8 JSON budgets and explicit truncation. Scope/path/type/extension filters precede literal/regex and semantic/vector top-k limits.
- Read-only `aikido_file` metadata, Markdown outline and line/section/full reads, with continuation. Legacy complete reads and activation stay available.
- Nested gitignore rules, cache/environment exclusions and prompts-directory ROOT private-spec handling; bilingual harness migration guide and actual-engine/MCP budget regression tests.

## 0.1.1 - 2026-10-16

- Dynamic per-instance SSH/HTTPS Git profiles from a private mounted file: rotation without restart, scoped remote validation, strict SSH host keys, commit identity, temporary credential cleanup and sanitized failures. Applies to initialization and project Git tools; official-origin protections remain.

## 0.1.0 - 2026-10-16

- Concise English/French usage guides for standalone deployments, platform integration and concurrent agents/humans sharing a knowledge base, with explicit coordination and authorization limits.
- Per-instance integration contract: authenticated readiness/status HTTP probes, non-blocking semantic index progress polling and graceful SIGTERM/SIGINT draining with a 30-second deadline; Compose init and stop grace period.
- `aikido_embed` introspection (`operation=info`) exposes the active model identifier, preprocessing and actual SHA-256 hashes of weights/tokenizer/spec without inference or index changes.
- Semantic vector input through `aikido_search` and `aikido` search, with required model identity, dimension/finite/non-zero validation, kind filters and fresh incremental indexing; no query re-embedding.
- `aikido_embed` MCP tool returns local query/document embeddings with model metadata and numeric vectors, without requiring ROOT initialization or changing indexes.
- Local multilingual semantic search with embsearch-core 0.3.4, E5 int8 embeddings and ONNX Runtime 1.31.0, exposed through `aikido_search` and `aikido` (`mode=semantic`).
- Persistent incremental vector index, semantic maintenance via `aikido_index` / CLI, bounded cosine-ranked results and existing private-document exclusions.
- Checksummed/pinned model and runtime assets in Docker (Linux arm64/x64), real ONNX MCP integration tests, weekly latest-version checks.
- Configurable standard/custom Git installation with full history and MCP initialization of a configured ROOT.
- Scoped, opt-in project Git/file tools with protection for the standard AI-KIDO origin.
- Real fast-grep 0.5.0 searches and persistent index maintenance, including hidden capabilities and live file changes.
- Rust, Cargo, Git and OpenSSH in Docker; writable project mode and a separate cache volume.
- Workflow discovery, explicit client execution handoff, expanded integration tests and CI.

- Initial AI-KIDO knowledge discovery and MCP server scaffold.
- Added stdio and authenticated Streamable HTTP transports, dynamic resources/prompts, CLI installer, and Docker Compose deployment.