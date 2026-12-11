# Code graph benchmark — K7 (`pack`): calls and bytes per task

Lot K7-KM of plan-kimono-code-graph. Same frozen corpus as K0 (Kimono's sources at `a6f69f0`, 175 files), text
mode, native `analyze` for the graph and the symbols. Raw rows: [`code-graph-k7.json`](code-graph-k7.json).

Each task is played by a scripted agent until the expected code is in hand (the expected line range received as
text; for graph tasks, every expected file named):

- **K0 protocol** (tools of K0): `aikido_search` compact (limit 10), then `aikido_file` ranges (±10 lines) of the
  hit ranges of the files 1-3, then 4-6, then 7-10, one call per group, until done.
- **pack**: `aikido_search pack=true` (default `maxBytes` 16384), then, while needed, `aikido_file` ranges (±10
  lines) on `more`, then on the `others` hits of the files 1-3, 4-6, 7-10, one call per group.

Bytes are the JSON text returned by the tools. Replay: `KIMONO_SEMANTIC_BIN=<kimono-semantic> npx tsx
scripts/bench-pack.mjs [--ids a,b] [--pack-bytes N] --out <file>`.

## Six representative tasks (4 code, 1 graph, 1 concept)

| Task | Calls K0 | Bytes K0 | Done K0 | Calls pack | Bytes pack | Done pack |
|---|---|---|---|---|---|---|
| query-terms-en | 3 | 14030 | no | 4 | 26658 | no |
| bearer-auth-en | 4 | 14596 | no | 4 | 24650 | no |
| shutdown-signals-en | 2 | 5019 | yes | 1 | 8420 | yes |
| checkpoint-commit-en | 3 | 10795 | no | 3 | 23419 | yes |
| callers-principal-fr | 1 | 690 | yes | 1 | 7235 | yes |
| concept-overlay-en | 4 | 18123 | no | 4 | 27495 | no |
| **Total** | **17** | **63 253** | **2/6** | **17** | **117 877** | **3/6** |

## All 28 tasks

| Task | Category | Calls K0 | Bytes K0 | Done K0 | Calls pack | Bytes pack | Done pack |
|---|---|---|---|---|---|---|---|
| session-expiry-fr | code | 3 | 13359 | no | 4 | 32758 | no |
| fgr-launch-fr | code | 4 | 13687 | no | 4 | 21647 | no |
| rrf-fusion-en | code | 2 | 10668 | yes | 1 | 9403 | yes |
| query-terms-en | code | 3 | 14030 | no | 4 | 26658 | no |
| bearer-auth-en | code | 4 | 14596 | no | 4 | 24650 | no |
| model-checksum-fr | code | 3 | 15348 | no | 4 | 32194 | no |
| sensitive-path-en | code | 4 | 15523 | no | 4 | 26280 | no |
| pdftotext-fr | code | 3 | 10392 | yes | 1 | 11038 | yes |
| shutdown-signals-en | code | 2 | 5019 | yes | 1 | 8420 | yes |
| worktree-authorize-fr | code | 2 | 7499 | yes | 1 | 7591 | yes |
| checkpoint-commit-en | code | 3 | 10795 | no | 3 | 23419 | yes |
| principal-header-en | code | 2 | 7362 | yes | 1 | 9680 | yes |
| semantic-worker-fr | code | 3 | 10693 | no | 4 | 32069 | no |
| chunk-definitions-en | code | 4 | 12684 | no | 3 | 21251 | yes |
| available-memory-fr | code | 4 | 16967 | yes | 3 | 28802 | yes |
| fastest-device-en | code | 3 | 10946 | yes | 1 | 10477 | yes |
| git-url-fr | code | 3 | 13934 | no | 4 | 28164 | no |
| search-cache-en | code | 4 | 14776 | yes | 3 | 18727 | yes |
| glossary-aliases-fr | code | 3 | 12296 | no | 4 | 32996 | no |
| sync-mode-en | code | 2 | 7951 | yes | 2 | 18464 | yes |
| callers-runprocess-fr | graph | 1 | 706 | yes | 1 | 7573 | yes |
| dependents-snapshots-en | graph | 4 | 15238 | no | 1 | 9423 | yes |
| callers-principal-fr | graph | 1 | 690 | yes | 1 | 7235 | yes |
| callers-planned-search-en | graph | 1 | 614 | yes | 1 | 7440 | yes |
| concept-work-session-fr | concept | 3 | 11708 | no | 2 | 21538 | yes |
| concept-overlay-en | concept | 4 | 18123 | no | 4 | 27495 | no |
| concept-hybrid-fr | concept | 3 | 13649 | no | 4 | 31470 | no |
| concept-vocabulary-en | concept | 2 | 7249 | yes | 1 | 8757 | yes |
| **Total** | | **80** | **306 502** | **13/28** | **71** | **545 619** | **17/28** |

| Subset | K0 calls | K0 bytes | pack calls | pack bytes |
|---|---|---|---|---|
| 13 tasks solved by both | 29 | 100 839 | 18 | 153 607 |
| pack alone, no follow-up (28 tasks) | — | — | 28 | 242 943 (11/28 solved) |
| pack with `maxBytes` 8192 (28 tasks, with follow-ups) | 80 | 306 502 | 83 | 554 833 (17/28 solved) |

## Reading

- **Calls**: on the tasks both protocols solve, pack needs 18 calls instead of 29 (−38 %). 11 of the 28 tasks are
  solved by the pack call alone; the K0 protocol needs 2 to 4 calls for the same code tasks. Each call saved is a
  model request saved for the agent (Core Agent, K0: about 61 600 tokens of context per request).
- **Success**: 17/28 against 13/28: pack gives the whole enclosing symbol (up to 30 lines) where K0 gives ±10 lines
  around a hit, and it names callers, callees and neighbours (graph tasks such as `dependents-snapshots-en`).
- **Bytes**: pack returns more text per task (+52 % on the tasks both solve; about 8.7 KB per pack call against
  0.6-1 KB for a compact search). The tool output is small next to the context re-sent with each request, so the
  saving in requests outweighs it; an agent that only wants locations keeps using compact search.
- **Not changed by pack**: ranking. The 11 tasks no protocol solves have their expected file outside the first 10
  text hits (French queries, docs and CHANGELOG ranked first); that is K5's work (D0 scoring), and pack inherits it.
- A smaller pack budget (8 KB) cuts symbols and adds follow-up calls: it costs more calls and as many bytes.
