# MCP retrieval reference

[Version française](retrieval.fr.md) · [Project README](../README.md)

Kimono retrieval is progressive: create a consistent snapshot, search for
locations, then explicitly read only the passages needed. No source text is
returned by the default compact search.

## Snapshot lifecycle

Start each multi-call task with `aikido_snapshot`:

```json
{"operation":"begin"}
```

Pass the returned `snapshotId` to every `aikido_search` and `aikido_file`
request. Finish with:

```json
{"operation":"end","snapshotId":"<snapshot-id>"}
```

A snapshot pins the corpus so searches and reads use the same captured files,
even when the source changes. Open a new snapshot to see edits. Snapshots expire
after 15 minutes without use (sliding, see below). Defaults allow 8 active snapshots; total and per-snapshot
byte budgets depend on the mode. `begin` can accept ROOT-relative `paths` to
capture only selected files or directories. The response reports effective
limits.

### Shared snapshots (scope)

By default (`KIMONO_SNAPSHOT_SCOPE=prompt`) one snapshot serves a whole prompt:

- `begin` returns your live snapshot (`reused: true`) when the corpus has not
  changed since it was captured, for the same user, `owner` and `paths`. Any
  change (your edit, another user's change, a published revision, a new staged
  overlay edit) gives a new capture, so "open a new snapshot to see edits" still
  holds. `fresh: true` always captures.
- An orchestrator passes its `snapshotId` to delegated agents: they then search
  the same corpus even if files change meanwhile.
- `end` releases (`retained: true`). A released snapshot closes by itself after
  `KIMONO_SNAPSHOT_IDLE_MS` (default 120 s) without use; one a holder never ended
  closes after `KIMONO_SNAPSHOT_HELD_IDLE_MS` (default the TTL); all close on
  server shutdown. A replaced snapshot stays readable for its holders until then.
- The lifetime slides with use, up to `KIMONO_SNAPSHOT_MAX_MS` (1 h). When the
  count or byte budget is reached, released snapshots are closed first (least
  recently used); a begin fails only if every snapshot is in use.
- Behind a trusted proxy (`KIMONO_TRUST_GIT_PROFILE_HEADER=true`, e.g. Tatami: one
  instance per project for many users) the `x-kimono-principal` header names the
  user; snapshots are never shared across users. `owner` keeps its meaning (merge
  that user's staged overlay).

`session` keeps one snapshot for the server session; `call` restores one
snapshot per `begin`/`end` (each `end` closes at once).

### Optional snapshotId and bound sessions

`snapshotId` is optional in `aikido_search`, `aikido_file`, `aikido_structure`
and the general `aikido` tool. Kimono resolves it in this order:

1. the explicit `snapshotId`;
2. the work session named by the `x-kimono-work-session: <label>` header;
3. your live snapshot (prompt scope, opened implicitly when none exists, whatever
   `KIMONO_SNAPSHOT_SCOPE` says).

Every response names the `snapshotId` it used (the stable session id for a bound
session).

An orchestrator (the Tatami Core Agent) opens the work session of a task on the
server side, with `aikido_snapshot {"operation":"begin","session":"<taskId>","workRoot":"<worktree>"}`,
then gives each agent's MCP connection the `x-kimono-work-session: <taskId>`
header. Agents then call neither `begin` nor `end` and omit `snapshotId`, also to
`write` and `checkpoint` (outside a bound session, these two require it). The
header accepts `^[\w.:-]{1,128}$`; any other value gives HTTP 400. A label that is
not open gives a tool error, and so does a label open on several worktrees: give
the `snapshotId` of yours. When ROOT is a subfolder of its repository, `workRoot`
is the same subfolder of the worktree.

Over stdio, where a bridge cannot send HTTP headers, Kimono reads
`x-kimono-work-session` and `x-kimono-tools` from the `params._meta` of each
JSON-RPC request, under the same names and with the same rules (an invalid value
is an `InvalidParams` JSON-RPC error). Over HTTP the headers stay the source.

A work session belongs to the identity that opened it: the trusted principal
(`x-kimono-principal`), else the connection token. Another principal that joins
it (`begin` with the same `session`), names it in the header or uses its id gets
`403 Forbidden` (HTTP 403 when the header names a session that is already open).

`close` and `status` follow the same rule. `close` with the session id of
another identity gets `403 Forbidden`; `close` by label (`session`, optional
`workRoot`) closes only the caller's sessions and silently skips the others
(`closed: false`), so a cleanup at task end, failure or cancellation never fails
and never reveals another identity's label. `status` lists only the caller's
sessions and closures, plus `otherSessions`, a count without label or path. The
inactivity lease still closes every idle session.

A session read (`aikido_file` `read`, `metadata` and `ranges`) returns the
`sha256` of each file. `write` takes it back as `base`: if the file changed in
between, it is not written and comes back in `conflicts` with an `error`
(`current: null` when it was deleted); read it again before writing. Changing or
deleting an existing file without `base` is refused the same way. A new file
needs no `base`; `null` requires that it does not exist yet. Reads outside a
session carry no fingerprint.

- **What is read**: these reads compare the named files with the disk and take a
  new capture when an editor or Git changed one. Searches, the tree and the graph
  keep the capture until the next such read, write, conflict or `begin`.
- **Batches**: every path and content is checked before the first write; an
  invalid one refuses the whole batch. A file that cannot be written then comes
  back in `conflicts`, and the others are written.
- **Several writers**: one write at a time per worktree, across sessions and
  Kimono servers. A change replaces the file in one step and keeps its mode.
- **Symbolic links** inside the worktree are neither read nor written.
- **Encoding**: a Windows-1252, UTF-16 or UTF-8 with BOM file keeps its encoding.
  A text with a character that this encoding lacks is refused for that file.

`KIMONO_WORK_ROOT_TEMPLATE` (off by default) binds `workRoot` to the caller, as
a defense in depth for clients that reach Kimono without the Tatami relay. Set
it to an absolute path holding `{principal}` and optionally `{project}`, for
example `/workspaces/{principal}/.{project}.tasks`. Every `workRoot` (session or
work view) must then lie strictly under that folder, after the
`KIMONO_WORK_ROOTS` or Git worktree check: `{principal}` is the trusted
`x-kimono-principal` (required: a call without it gets 403), `{project}` the
folder name of ROOT. Both must be one path segment of `[A-Za-z0-9_.@:-]`, never
`.` or `..`; an invalid template stops the server at startup.

### Tool profiles

`KIMONO_TOOLS=agent|full` (default `full`) sets the listed tools; the
`x-kimono-tools` header can only restrict it (`agent` on a `full` server). The
`agent` profile lists `aikido_snapshot` (write, checkpoint and close of the
bound session), `aikido_search`, `aikido_structure`, `aikido_file` and
`aikido_graph`. Hidden tools stay callable, as with
`KIMONO_GENERAL_TOOL=false`.

### Call journal

Each tool call adds one JSON line to `KIMONO_CALL_LOG` (default
`$KIMONO_STATE_DIR/calls.jsonl`, else `calls.jsonl` in the Kimono cache
directory; `KIMONO_CALL_LOG=off` disables it). The file rotates at 10 MiB and
three files are kept (`calls.jsonl`, `.1`, `.2`). Fields: `ts`, `tool`,
`operation`, `mode`, `ms`, `bytes`, `ok`, `error` (`code`, `message` of 200
characters at most, call arguments and paths masked), `session` (label) and
`principal` (truncated SHA-256 fingerprint). The journal never holds a query, a
path read or any content.

`aikido_root` lists these features in `capabilities`: `work-session`,
`bound-session`, `tool-profiles`, `call-journal`, then `code-graph`
(`aikido_graph`), `pack` (`aikido_search pack`) and `graph-impact` (`impact`
with `tests` and `since`, `orphans`, `cycles`) and `checked-writes` (session
reads give `sha256`, writes of an existing file require `base`).

## Search

`aikido_search` supports `text`, `semantic`, `hybrid`, `literal`, `regex` and
existing-vector queries. `hybrid` combines lexical and semantic results.
`aikido` with `operation: "search"` also supports the search contract.

Use one query:

```json
{
  "snapshotId":"<snapshot-id>",
  "mode":"hybrid",
  "query":"snapshot configuration",
  "limit":5
}
```

Or batch independent queries:

```json
{
  "snapshotId":"<snapshot-id>",
  "mode":"text",
  "queries":["ignore rules","snapshot configuration","file size limits"],
  "limit":5,
  "maxBytes":16384
}
```

`queries` accepts 1–20 strings, each at most 8192 UTF-8 bytes. All queries in a
batch share the snapshot, mode, filters, result limit and response-byte budget.
The server runs them concurrently, at most `KIMONO_SEARCH_BATCH_CONCURRENCY`
(default 4) at once, and returns them in input order. With `mode: "semantic"`
or `"hybrid"`, the batch's query vectors are computed in one model call. A batch
response includes a `searches` entry for each returned query: an empty `results`
array means no match, while a query error is reported separately and does not
stop other queries.

Default `detail=compact` returns file paths, inclusive 1-based line ranges and
the snapshot ID:

```json
{
  "results":[
    {"path":"src/index.ts","ranges":[[24,31],[48,50]]}
  ],
  "snapshotId":"<snapshot-id>"
}
```

Compact results contain no source text. `detail=locations` adds search
diagnostics; `detail=excerpts` explicitly includes text for diagnostics.

Search responses default to 16 KiB of serialized JSON. The limit is
configurable from 2048 bytes to 256 KiB for a single query; batches require at
least 4096 bytes. Each query of a batch gets the same share of the budget (at
least 2048 bytes), so a large first result no longer crowds out the others. If
the results do not all fit, the batch returns the first ones in input order and
`nextQuery`, the zero-based index to resume with using the same snapshot and
options. If an individual search omits hits, its `truncated` flag applies to
that query; narrow the search or adjust its budget. A batch continuation does
not retrieve omitted hits from an already executed query.

### Ranking

`text`, `semantic` and `hybrid` searches share one deterministic ranking
(`src/scoring.ts`). No model is called beyond the embedding of the query.

1. **Lists.** The text branch is ordered by its text score (document-frequency
   weighted term coverage, exact phrase, title, heading, path, identifiers). The
   semantic branch is split back into one list per embedding profile (code
   files, other files) when the index has two, so a documentation passage no
   longer wins a tie on its file name.
2. **Fusion (D1).** Weighted reciprocal-rank fusion, `w / (60 + rank)` per list.
   A text line inside a semantic passage joins that passage. In `text` mode the
   text score is kept as the base instead.
3. **Structure (D0).** The base score is multiplied by:
   - the **file role** for the query target: a query that names identifiers or
     code words (`function`, `calls`, `implémentée`…) targets code, one that
     names documentation (`docs`, `readme`, `guide`…) targets documents, any
     other is open. Tests, generated files, barrels, configuration, documents
     and release files (`CHANGELOG`, notices, lock files) weigh less than source
     code, unless the query names them (`tests`, `changelog`…);
   - the **term location**: `1 + location`, where each query term counts for
     where it occurs — symbol name 1, signature 0.7, Markdown heading 0.6,
     docstring 0.5, body or prose 0.3, comment 0. A passage whose terms only
     appear in messages (string literals of several words, logs, UI labels)
     takes −0.3; a one-word literal such as `'SIGTERM'` counts as code;
   - for **usage queries** ("who calls X", "which modules depend on x.ts",
     "qui appelle X"), the identifier is also searched alone, a line that calls,
     imports or references it counts as a symbol name, and the passage or file
     that defines it is halved;
   - the **graph** centrality `1 + 0.1 × log(1 + backlinks) / log(33)`, when a
     code graph of the snapshot already provides backlink counts: once
     `aikido_graph` (or `expand=graph`, `pack`) has built a snapshot's graph,
     its searches use it until the snapshot closes; a search never builds one.
   Project vocabulary relations (`is_a`, `see_also`) are kept in the text score
   with `0.4 × weight` (0.5 at one hop, 0.25 at two) instead of being dropped.
4. **Diversity (D3).** One passage per symbol; the n-th passage of a file is
   divided by `1 + 0.5 n`.

The score decomposition (`scoreDetails`: text features, `fusion`, `role`,
`roleMultiplier`, `location`, `structure`, `ontology`, `usage`, `centrality`,
`documentMultiplier`) comes with `detail=locations`, for the best passage of
each file, and with `detail=excerpts`, for each passage. Only non-null fields
are given, rounded to three decimals; a neutral multiplier (1) is left out. The
`compact` form does not carry it. The search metadata gives the query target
and the ranking used.

The weights were calibrated once on the code-graph benchmark (28 FR/EN cases,
`benchmarks/results/code-graph-k5.md`) and stay fixed at run time. They are kept
few and round: the measured optimum moved by one or two cases between
neighbouring values.

The query vector is reused across snapshots (process-wide LRU keyed by model
and text, 256 entries). With two embedding profiles (`auto-speed` on a mixed
repository), each profile embeds the query once with its own model and searches
by vector; their lists are fused by rank alone, never broken on the file name.

### Optional reranker (D2)

A cross-encoder can reorder the head of the D0 ranking. It is **off by
default** and Kimono bundles no reranker model.

- **Model.** `bge-reranker-v2-m3` (policy `rerank`): the int8 ONNX export
  `onnx-community/bge-reranker-v2-m3-ONNX` at a pinned revision (571 MB, about
  1.5 GB of RAM while scoring), from
  [BAAI/bge-reranker-v2-m3](https://huggingface.co/BAAI/bge-reranker-v2-m3),
  licence Apache-2.0. You download it, under your responsibility, with
  `aikido_models install` (`model: "rerank"` or `"bge-reranker-v2-m3"`,
  `confirmed: true`); the files are checked against pinned sizes and SHA-256.
  Rerankers are not embedding models: they never appear in the embedding
  policies. `aikido_models status` lists them under `rerankers`, with
  licence, model card, download size and installed state.
- **Turning it on.** `"rerank": true` on one `aikido_search` (`text`,
  `semantic` or `hybrid` with a `query`; refused with `literal`, `regex` or a
  `vector`), or `KIMONO_SEMANTIC_RERANK=true` for every such search of the
  server (`false` or unset: off). The search option wins over the variable,
  both ways.
- **Guards.** Only the first 20 D0 passages are scored
  (`KIMONO_SEMANTIC_RERANK_CANDIDATES`, 1-20); each passage is its path and
  excerpt cut to 128 tokens (`KIMONO_SEMANTIC_RERANK_TOKENS`, 16-256), the
  query to 64; the whole step has a 2500 ms budget
  (`KIMONO_SEMANTIC_RERANK_BUDGET_MS`). The scoring runs in
  `kimono-semantic --rerank` on CPU (`KIMONO_SEMANTIC_RERANK_DEVICE=coreml`
  or `cuda` to try another provider), one persistent process per model, loaded
  at the first search.
- **Order.** The pool is ordered by `1 / (10 + D0 rank) + 1 / (10 +
  cross-encoder rank)`, ties in D0 order, then diversity (D3) is applied again.
  The cross-encoder alone reordered code worse than D0. With
  `detail=locations`, `scoreDetails` gives `rerank` (cross-encoder score, 0-1),
  `rerankRank`, `d0` and `d0Rank`.
- **What the response says.** At every detail level, `rerank` gives
  `status` (`applied`, `model-missing`, `timeout`, `busy`, `error`,
  `skipped`), `model`, `ms`, and either `candidates` and `firstFromRank` (D0
  rank of the passage now first) or `order: "D0"` with a `reason`. It is
  absent when the reranker was not asked for.
- **Never a failure.** Model not installed, process error or budget exceeded:
  the D0 order is returned unchanged and `rerank` says why
  (`reason: "install: aikido_models install …"`, `budget 2500 ms exceeded`…).
  The first search after start also loads the model and usually exceeds the
  budget.
- **Cache.** Snapshot searches are cached per reranker setting (on or off,
  model, guards). A degraded result (timeout, missing model, busy, error) is
  never cached: the next identical search tries the reranker again.
- **Measured value.** On the code-graph benchmark (`benchmarks/results/code-graph-k9.md`)
  it brings no real gain at rank 1 on code: hit@1 10 → 9 (text), 17 → 16
  (semantic), 15 → 16 (hybrid) of 28, English losing 1 to 3 cases per mode.
  French and prose gain: hybrid French hit@1 4 → 7, EnterpriseRAG semantic
  1 → 3 of 29. Cost: +550 to 750 ms median per search on CPU (p95 0.8 s on
  code, 1.9 s on long documents), about 1.5 GB of RAM. Turn it on for French or
  prose corpora, not for code. Replay with `scripts/bench-code-graph.mjs
  --rerank --warmup`: it adds the p95 latency and whether an expected file was
  in the reranked pool. The reranker needs ONNX Runtime: set `ORT_DYLIB_PATH`
  as for the benchmark command in `docs/benchmark-database.md`.

## Read selected passages

Combine ranges from relevant search results into one `aikido_file` call:

```json
{
  "operation":"ranges",
  "snapshotId":"<snapshot-id>",
  "contextLines":1,
  "ranges":[
    {"path":"src/index.ts","startLine":24,"endLine":31},
    {"path":"src/config.ts","startLine":90,"endLine":95}
  ],
  "maxBytes":16384
}
```

Ranges are inclusive and 1-based. Up to 50 ranges can be requested across
files; overlaps and adjacent ranges within a file are merged. `contextLines`
accepts 0–20 lines and defaults to 0. Results include the exact `remaining`
ranges if the byte budget truncates the response. Unknown or unreadable paths
are reported in `errors`.

Other read operations include:

```json
{"operation":"metadata","snapshotId":"<snapshot-id>","path":"src/index.ts"}
{"operation":"outline","snapshotId":"<snapshot-id>","path":"docs/guide.md"}
{"operation":"read","snapshotId":"<snapshot-id>","path":"docs/guide.md","section":"Configuration"}
{"operation":"read","snapshotId":"<snapshot-id>","path":"src/index.ts","startLine":24,"endLine":31}
```

Line numbers are 1-based. `outline` returns Markdown headings and their ranges.
Section reads include subsections up to the next heading at the same or a
higher level. Full-file reads are explicit; they are not used as an automatic
search fallback. Follow `nextLine` and `remaining` fields when a read is
truncated.

## Code graph

`aikido_graph` answers from the code graph of a snapshot: one graph per
snapshot (explicit `snapshotId`, else the bound session, else your live
snapshot), built from the native `analyze` command (symbols, imports, links and
calls) and kept up to date by `aikido_index update`. Kimono exclusions apply:
hidden, secret and ignored files are never nodes, links or backlinks.

| Operation | Input | Answer |
|---|---|---|
| `tree` | `path` (folder, default ROOT), `depth`, `maxFiles` | tatami-views `graphResult` + `snapshotId` |
| `focus` | `path` (pivot file), `depth`, `maxFiles` (caps 2/50) | tatami-views `focusResult` + `snapshotId` |
| `find` | `query`, `limit` (or `maxFiles`, default 20) | tatami-views `searchResult`: a bare `[{path,name}]` array |
| `links` | `path`: file, `dir/` or `file#Symbol` | `{path, edges, truncated}`: typed outgoing edges |
| `backlinks` | `path` | `{path, edges, truncated}`: typed incoming edges (a file includes its symbols) |
| `broken` | `path` (folder) | `{root, nodes, excluded?, truncated}`: files with broken references; `excluded` lists files whose only unresolved links point to excluded targets |
| `impact` | `path`, `depth`, `maxFiles`; `since` | `{target, nodes:[{id,depth,edge,weak?,to?}], tests:[{path,depth,weak?}], sure, truncated, limits}`: who depends on it, and the test files reached |
| `orphans` | `path` (folder), `type`, `maxFiles` | `{root, nodes, total, truncated, limits}`: document files nothing references, entry points excepted |
| `cycles` | `path` (folder), `edge` (default `imports`), `maxFiles` | `{root, cycles:[{size,files,path}], total, truncated, limits}`: dependency cycles between files |
| `concept` | `query` (glossary term) | concepts, ranked symbols and files that implement it |
| `vocabulary` | `query` (filter on the name and aliases), `maxFiles` (100 a page), `offset` | `{concepts:[{id,term,aliases,definition,parents,seeAlso,path,line}], total, offset, next?, sources}`: the project vocabulary, page by page, without building the code graph |

In `tree` and `focus`, a sure call to another file counts as a link: the job of a
COBOL program appears next to it, although nothing is imported between them. In
`impact`, `to` gives, beyond level 1, the files of the level before that the node
depends on. A file reached as a whole is listed once, without its own symbols; the
callers of a program depend on its paragraphs too; and when `maxFiles` is short,
new files come before further symbols of the same file.

Limits are capped at depth 2 and 100 files (`focus`: 50); larger values are
capped, not refused. `type` keeps nodes of an ontology type and its subtypes
(`code`, `documents`, `function`, `class`…); `edge` keeps edge types (`imports`,
`includes`, `links_to`, `contains`, `defines`, `calls`, `mentions`). Every typed
edge carries its `confidence` (`explicit`, `import`, `local`, `name`); a `name`
edge (a call matched by name only, a mention) always carries `weak: true` and is
never counted as sure: `impact` flags the nodes reached through one with `weak`
and counts the others in `sure`. In `tree` and `focus`, `weakLinks` and
`weakBacklinks` list the links of a node that no sure edge makes, mentions apart.
Concept answers are hints from name matching, not proof.

Mainframe, IBM i and 4GL languages name programs and members without a path. When
several files answer, each gets a `weak` link; beyond 8 files of the same name the
call stays unresolved, as in the other languages. A file whose name holds a `#` is
out of the graph, because symbol ids use that mark: `tree` lists it in `leftOut`,
and search still reads it. A file on which the analyser crashes or runs out of time
is listed there too: it stays in the graph without its symbols and links, and is read
again when it changes or when the graph is built anew. `focus`, `links`, `backlinks`
and `impact` give `leftOut` when their target is such a file.

A name imported from a module that is not in the project gives no sure call. When a
single symbol of the project bears that name, the call is `weak`: this is the case of
functions imported from another package of the repository by its package name.

Broken and excluded targets: `broken` keeps only targets that are really absent.
An unresolved explicit link whose target exists on disk but stays out of the
corpus moves to an optional `excluded` list on the node (`tree`, `focus`,
`broken`), as `{path, reason}`: `ignored` (.gitignore, `.git/info/exclude`),
`policy` (secrets, temporary files, config `exclude`/`include`, excluded
directories such as `node_modules/`), `hidden` (a `.` segment) or `snapshot`
(exists and visible, but outside the snapshot, e.g. narrowed by `paths`).
`hidden` and path-rule `policy` targets are never looked up on disk. The others
are checked on the snapshot's source tree (the work view's worktree, else ROOT):
symlinks are resolved and a path that leaves ROOT is never said to exist, so a
symlink escaping ROOT stays broken; a link written with `..` past ROOT is in
neither list. Answers are cached per snapshot. `excluded` is set only when not
empty, so the tatami-views forms are unchanged otherwise.

`impact` with `since` (an earlier `snapshotId` still open or cached, or a git
revision: branch, tag, commit, `HEAD~n`) reports what changed and its impact:
`changes` lists added, removed and modified files and symbols (`path#Name`) and
added and removed edges, each list capped by `maxFiles` (`changes.truncated`).
With a revision, the repository holding `path` (default ROOT) is compared blob
by blob with the snapshot contents, earlier versions are analysed again and
`revision` gives the commit; `path` also narrows the differential. A modified
symbol seeds the impact as sure, a modified file as weak (importers that may not
use the change); users of removed files and symbols come from the references
that no longer resolve. `tests` lists the test files reached, sure ones first:
what to run after the change. Without `KIMONO_WATCH`, the shared graph follows
`aikido_index update`; with `KIMONO_WATCH=true`, changed files of ROOT advance it
as they are saved. The watcher starts with the server (stdio or HTTP) and stops
at its shutdown. A snapshot's graph is released when the snapshot closes.

`orphans` skips entry points by convention (tests, `index.*`, `main.*`, `cli.*`,
README and CHANGELOG, configs, `scripts/`, `bin/`, examples, benchmarks,
fixtures). `cycles` follows sure edges only; each cycle gives its files and one
concrete loop.

## One-call context: `pack`

`aikido_search` with `pack: true` and one `query` returns, within `maxBytes`
(default 16384), what an agent otherwise gathers with a search, an outline and
one or two ranges reads:

```json
{"query":"helper","via":"symbol","items":[{"path":"src/b.ts","lines":[1,3],
 "symbol":"helper","kind":"function","signature":"function helper(x: number)",
 "calledBy":[{"id":"src/a.ts#run"},{"id":"src/d.ts#loose","weak":true}],
 "text":"export function helper(x: number) {\n  return x;\n}"}],
 "others":[{"path":"docs/b.md","ranges":[[4,4]]}],
 "neighbors":{"src/b.ts":{"backlinks":["docs/index.md","src/a.ts"]}},
 "more":[{"path":"src/big.ts","startLine":122,"endLine":303}],
 "truncated":false,"snapshotId":"…"}
```

- `via`: `symbol` (the query is `path#Name` or an identifier naming indexed
  symbols), `file` (a file path: its top-level symbols) or `search` (a question,
  searched in `mode`, default `text`, with the usual filters).
- `items` (default 6, `limit`): one hit per file first, then second hits. A hit
  gets its enclosing symbol when it has at most 30 lines, otherwise a window
  around it (`symbolLines` gives the symbol). `calls` and `calledBy` list up to 8
  symbols; name-only edges are `weak`. `textLines` is set when only part of
  `lines` fits.
- `others`: the further hits, ranked, without text; `neighbors`: direct links
  and backlinks of the item files; `more`: ranges that did not fit, ready for
  one `aikido_file` ranges call.
- Budget order: neighbours, call lists, `others`, then trailing items are shed
  before any text; texts are cut by halves. `pack` refuses `queries`, `vector`,
  `detail`, `contextLines`, `snap` and `expand`.

## Filters and corpus boundaries

Search filters apply before result limits. `pathPrefix` selects a relative file
or directory subtree; it is not a glob. AI-KIDO `scope=memory` selects its
knowledge area, while `scope=code` selects the complement. `kind`, `type` and
extension filters restrict eligible documents; `type` takes a type of the
`ontology/1` registry and includes its subtypes. `aikido` list operations support
filters and pagination; follow `nextOffset`.

Root and nested `.gitignore` rules and built-in exclusions apply to discovery,
snapshots, search and reads. No path outside ROOT is accepted. Hidden
credentials, dependency/build/cache directories and symlinks are excluded.
Review the [local RAG guide](local-rag.md) for corpus policy and file limits.

## Client guidance

Clients should check MCP `isError`, parse the JSON result, preserve
`snapshotId`, `truncated`, `nextQuery`, `nextLine` and `remaining`, and retrieve
full text only for selected passages. Batch independent queries and reads to
reduce tool round trips. The observed Copilot input and elapsed-time results
are listed in the [current benchmark](../benchmarks/results/current.md).

### Snapshot search cache

Each immutable snapshot owns a memory-only search cache, bounded to 128 entries
and 8 MiB of serialized keys/results with least-recently-used eviction.
Identical in-flight searches share one computation. Keys include query/vector,
mode, model, filters, limit and enrichment; raw results are reused across response
formats and output byte budgets. Errors, not-ready and partial results are not
retained. When capacity is occupied by pending work, additional distinct requests
run uncached rather than evicting that work. This is not a concurrency pool.
Ending or disposing an expired snapshot clears the cache after active calls
finish; no additional per-result TTL or disk storage is used.
