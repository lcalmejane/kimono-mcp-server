# Code-graph benchmark — k5

Kimono `cf3bf62` · Node v26.13.1 · darwin-arm64 · policy `auto-speed` · 3 runs per query (first = cold) · limit 10 · corpus: Kimono sources at `a6f69f0` (175 files, without benchmarks/)

Replay: `npx tsx scripts/bench-code-graph.mjs --models <KIMONO_MODELS_DIR> --label <lot> --erag-questions <questions.jsonl> --erag-corpus <corpus>` (see the script header).

## code

Startup 535 ms · lexical index 112 ms · semantic index 2205 ms

| Mode | N | Hit@1 | Hit@3 | Hit@10 | MRR | Recall@10 | Lines@10 | Median cold | Repeated | Median bytes | ≈ tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| text | 28 | 10/28 (36 %) | 20/28 (71 %) | 22/28 (79 %) | 0.528 | 0.786 | 8/24 | 21.3 ms | 0.26 ms | 723 | 175 |
| semantic | 28 | 17/28 (61 %) | 18/28 (64 %) | 20/28 (71 %) | 0.638 | 0.696 | 15/24 | 10.3 ms | 0.19 ms | 754 | 187 |
| hybrid | 28 | 15/28 (54 %) | 22/28 (79 %) | 23/28 (82 %) | 0.646 | 0.821 | 12/24 | 24.7 ms | 0.28 ms | 753 | 186 |

| Mode | Slice | N | Hit@1 | Hit@10 | MRR | Recall@10 |
|---|---|---:|---:|---:|---:|---:|
| text | code | 20 | 5 | 15 | 0.439 | 0.750 |
| text | lang:fr | 13 | 4 | 7 | 0.355 | 0.538 |
| text | lang:en | 15 | 6 | 15 | 0.678 | 1.000 |
| text | graph | 4 | 2 | 4 | 0.750 | 1.000 |
| text | concept | 4 | 3 | 3 | 0.750 | 0.750 |
| semantic | code | 20 | 14 | 17 | 0.743 | 0.850 |
| semantic | lang:fr | 13 | 5 | 7 | 0.432 | 0.500 |
| semantic | lang:en | 15 | 12 | 13 | 0.817 | 0.867 |
| semantic | graph | 4 | 0 | 0 | 0.000 | 0.000 |
| semantic | concept | 4 | 3 | 3 | 0.750 | 0.625 |
| hybrid | code | 20 | 11 | 16 | 0.658 | 0.800 |
| hybrid | lang:fr | 13 | 4 | 8 | 0.417 | 0.615 |
| hybrid | lang:en | 15 | 11 | 15 | 0.844 | 1.000 |
| hybrid | graph | 4 | 1 | 4 | 0.479 | 1.000 |
| hybrid | concept | 4 | 3 | 3 | 0.750 | 0.750 |

## enterprise-rag

Startup 17618 ms · lexical index 7273 ms · semantic index 13405 ms

| Mode | N | Hit@1 | Hit@3 | Hit@10 | MRR | Recall@10 | Lines@10 | Median cold | Repeated | Median bytes | ≈ tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| text | 29 | 0/29 (0 %) | 1/29 (3 %) | 1/29 (3 %) | 0.017 | 0.034 | n/a | 691.0 ms | 0.33 ms | 1563 | 391 |
| semantic | 29 | 1/29 (3 %) | 3/29 (10 %) | 4/29 (14 %) | 0.072 | 0.138 | n/a | 355.8 ms | 0.29 ms | 1606 | 402 |
| hybrid | 29 | 1/29 (3 %) | 3/29 (10 %) | 5/29 (17 %) | 0.074 | 0.172 | n/a | 850.7 ms | 0.40 ms | 1587 | 398 |

| Mode | Slice | N | Hit@1 | Hit@10 | MRR | Recall@10 |
|---|---|---:|---:|---:|---:|---:|
| text | semantic | 29 | 0 | 1 | 0.017 | 0.034 |
| semantic | semantic | 29 | 1 | 4 | 0.072 | 0.138 |
| hybrid | semantic | 29 | 1 | 5 | 0.074 | 0.172 |

EnterpriseRAG cases: {"written":29,"documentsInCorpus":13241,"perCategory":{"semantic":29},"skippedSource":96,"skippedNoTruth":0,"skippedMissing":0}

Hit@k: at least one expected file in the first k files. Recall@10: share of expected files in the first 10 (graph cases expect every caller).
Lines@10: the expected file is in the first 10 and one of its returned ranges overlaps the expected lines. Tokens ≈ bytes / 4.
Median cold: first call per query (query embedding and search); Repeated: median of later calls (search cache).

## K5 against K0 and k2

D0 structural scoring, per-profile weighted RRF and diversity (`src/scoring.ts`). Cells: Hit@1 · MRR. The k2 column is
the same benchmark replayed on this branch's base (K2 + K4, `60ed049`, one run), which matches the journal's k2
figures (semantic 0.218, hybrid 0.296). Last column: K5 Hit@10.

| Suite | Mode | Slice | K0 | k2 | K5 | K5 Hit@10 |
|---|---|---|---|---|---|---|
| code | text | all | 6/28 · 0.341 | 6/28 · 0.341 | 10/28 · 0.528 | 22/28 |
| code | text | code | 4/20 · 0.315 | 4/20 · 0.315 | 5/20 · 0.439 | 15/20 |
| code | text | graph | 0/4 · 0.250 | 0/4 · 0.250 | 2/4 · 0.750 | 4/4 |
| code | text | concept | 2/4 · 0.563 | 2/4 · 0.563 | 3/4 · 0.750 | 3/4 |
| code | text | lang:fr | 1/13 · 0.180 | 1/13 · 0.180 | 4/13 · 0.355 | 7/13 |
| code | text | lang:en | 5/15 · 0.481 | 5/15 · 0.481 | 6/15 · 0.678 | 15/15 |
| code | semantic | all | 0/28 · 0.181 | 1/28 · 0.218 | 17/28 · 0.638 | 20/28 |
| code | semantic | code | 0/20 · 0.228 | 1/20 · 0.263 | 14/20 · 0.743 | 17/20 |
| code | semantic | graph | 0/4 · 0.000 | 0/4 · 0.000 | 0/4 · 0.000 | 0/4 |
| code | semantic | concept | 0/4 · 0.125 | 0/4 · 0.208 | 3/4 · 0.750 | 3/4 |
| code | semantic | lang:fr | 0/13 · 0.066 | 0/13 · 0.079 | 5/13 · 0.432 | 7/13 |
| code | semantic | lang:en | 0/15 · 0.281 | 1/15 · 0.337 | 12/15 · 0.817 | 13/15 |
| code | hybrid | all | 2/28 · 0.251 | 3/28 · 0.296 | 15/28 · 0.646 | 23/28 |
| code | hybrid | code | 2/20 · 0.262 | 3/20 · 0.322 | 11/20 · 0.658 | 16/20 |
| code | hybrid | graph | 0/4 · 0.161 | 0/4 · 0.175 | 1/4 · 0.479 | 4/4 |
| code | hybrid | concept | 0/4 · 0.286 | 0/4 · 0.286 | 3/4 · 0.750 | 3/4 |
| code | hybrid | lang:fr | 0/13 · 0.110 | 1/13 · 0.152 | 4/13 · 0.417 | 8/13 |
| code | hybrid | lang:en | 2/15 · 0.373 | 2/15 · 0.421 | 11/15 · 0.844 | 15/15 |
| code | text | latency (median cold) | 23.2 ms | 22.4 ms | 21.3 ms | |
| code | semantic | latency (median cold) | 7.6 ms | 6.9 ms | 10.3 ms | |
| code | hybrid | latency (median cold) | 21.6 ms | 21.7 ms | 24.7 ms | |
| enterprise-rag | text | all | 0/29 · 0.017 | n/a | 0/29 · 0.017 | 1/29 |
| enterprise-rag | semantic | all | 0/29 · 0.029 | n/a | 1/29 · 0.072 | 4/29 |
| enterprise-rag | hybrid | all | 0/29 · 0.024 | n/a | 1/29 · 0.074 | 5/29 |
| enterprise-rag | text | latency (median cold) | 854.7 ms | n/a | 691 ms | |
| enterprise-rag | semantic | latency (median cold) | 653.1 ms | n/a | 355.8 ms | |
| enterprise-rag | hybrid | latency (median cold) | 846.5 ms | n/a | 850.7 ms | |

### What moved

- **Semantic profiles were fused by a tie broken on the file name.** With two embedding profiles (code, documents),
  `combineProfiles` gives the n-th passage of each profile the same reciprocal rank; the sort then put `CHANGELOG.md`,
  `README*` and `docs/` before `src/`. K5 splits the semantic result back into its two lists and re-fuses them by rank
  with weights. This alone explains most of the semantic gain (0.218 → 0.5 in the first measurement).
- **File role:** tests, generated files, barrels, configuration, release files and documents weigh less than source
  code (more for a code query), unless the query names them.
- **Term location:** a symbol name or signature carrying the query terms lifts a passage; a passage whose terms only
  appear in multi-word string literals (UI labels, messages) is pushed down; a one-word literal (`'SIGTERM'`) is code.
- **Usage queries** ("who calls X"): the identifier is searched alone too, call and import lines count as a name, the
  definition is halved. Graph slice, text: 0.250 → 0.750; hybrid: 0.161 → 0.479. Semantic cannot answer these (0/4).

### Weights retained (fixed at run time)

| Weight | Value | Why |
|---|---|---|
| RRF `k` | 60 | Classic value; 20 and 40 were no better once D0 multiplies the fused score |
| List weights | text 1, semantic profiles 1; documents profile 0.5 for a code query, code profile 0.5 for a docs query | Neutral except where the query target says otherwise; 0.25 to 1 changed at most one case |
| Role, code query | source 1, docs 0.6, test 0.7, generated 0.7, config 0.7, barrel 0.8, release/lock 0.4 | 0.4–0.6 for docs on a plateau; 0.8 and 1 lose 1–3 cases |
| Role, open query | source 1, docs 0.7, test 0.7, generated 0.75, config 0.8, barrel 0.85, release/lock 0.5 | 0.5 for docs measured better on text (+3 hit@1) but was not kept: open queries also target the Memory Bank |
| Location | name 1, signature 0.7, heading 0.6, docstring 0.5, body/prose 0.3, comment 0, message −0.3; multiplier `1 + 1 × location` | 2 measured slightly better (+0.02–0.05) but on 1–2 cases; 0 loses 3–7 cases |
| Usage definer | 0.5 | 0.3 and 0.5 equal; 1 loses 1–2 cases |
| Ontology | 0.4 × hop weight (0.5 / 0.25) | Not measurable here (no glossary in the corpus, as in K6) |
| Graph centrality | 1 + 0.1 × log(1 + backlinks) / log(33) | Hook only (`setBacklinkLookup`): no graph is built for a search |
| Diversity | file decay 0.5, one passage per symbol | 0.2 to 1 equal on this benchmark |

The query target uses a short FR/EN cue list; replacing every code target by the open target costs 0.025 hybrid MRR,
so the gain does not rest on that list.

### FR / EN

French stays well below English (hybrid MRR 0.417 against 0.844; semantic 0.432 against 0.817). The code profile model
embeds English code; French queries reach code mostly through identifiers and the documents profile. A single
multilingual model on the same cases (`--policy multilingual-fast`, semantic only) reached hit@1 15/28, hit@10 25,
MRR 0.645: better recall in French, at the cost of the code profile's precision in English.

### Latency

Median cold latency stays in the same order: text 21 ms (K0 23), hybrid 25 ms (22), semantic 10 ms (8). The semantic
branch now asks for 40 candidates instead of 11, and D0 parses each passage line once (≈ 2 ms per query).

### Reranker condition (§5.2)

The condition is met: after D0 a gap remains at rank 1, mainly in French (hybrid hit@1 4/13 against 11/15 in English)
and on prose (EnterpriseRAG hybrid hit@1 1/29, MRR 0.074). K9 should run, with two cautions: on EnterpriseRAG the
limit is recall (hit@10 5/29), which a reranker of the first 20 passages cannot fix alone, so K9 must report the share
of questions whose answer is in the reranked pool; and the code gap is cross-lingual (FR query, EN code), the case a
multilingual cross-encoder (`bge-reranker-v2-m3`) is meant for.
