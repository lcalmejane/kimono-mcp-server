# Code-graph benchmark — final-rerank

Kimono `a9843f5` (modified working tree) · Node v26.13.1 · darwin-arm64 · policy `auto-speed` · 3 runs per query (first = cold) · limit 10 · reranker asked (pool 20) · warm-up search · corpus: Kimono sources at `a6f69f0` (175 files, without benchmarks/)

Replay: `npx tsx scripts/bench-code-graph.mjs --models <KIMONO_MODELS_DIR> --label <lot> --rerank --warmup --erag-questions <questions.jsonl> --erag-corpus <corpus>` (see the script header).

## code

Startup 550 ms · lexical index 115 ms · semantic index 2227 ms

| Mode | N | Hit@1 | Hit@3 | Hit@10 | MRR | Recall@10 | Lines@10 | Median cold | p95 cold | Repeated | Median bytes | ≈ tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| text | 28 | 9/28 (32 %) | 16/28 (57 %) | 22/28 (79 %) | 0.473 | 0.786 | 7/24 | 569.4 ms | 820.8 ms | 0.30 ms | 905 | 226 |
| semantic | 28 | 16/28 (57 %) | 18/28 (64 %) | 19/28 (68 %) | 0.616 | 0.661 | 12/24 | 760.4 ms | 809.3 ms | 0.30 ms | 937 | 232 |
| hybrid | 28 | 16/28 (57 %) | 22/28 (79 %) | 25/28 (89 %) | 0.682 | 0.869 | 11/24 | 772.0 ms | 818.4 ms | 0.34 ms | 924 | 230 |

| Mode | Reranker applied | Statuses | Median rerank | Expected file in pool |
|---|---:|---|---:|---:|
| text | 28/28 (100 %) | applied 28 | 538.0 ms | 25/28 (89 %) |
| semantic | 28/28 (100 %) | applied 28 | 748.0 ms | 25/28 (89 %) |
| hybrid | 28/28 (100 %) | applied 28 | 746.0 ms | 28/28 (100 %) |

| Mode | Slice | N | Hit@1 | Hit@10 | MRR | Recall@10 |
|---|---|---:|---:|---:|---:|---:|
| text | code | 20 | 4 | 15 | 0.370 | 0.750 |
| text | lang:fr | 13 | 4 | 7 | 0.365 | 0.538 |
| text | lang:en | 15 | 5 | 15 | 0.566 | 1.000 |
| text | graph | 4 | 3 | 4 | 0.875 | 1.000 |
| text | concept | 4 | 2 | 3 | 0.583 | 0.750 |
| semantic | code | 20 | 14 | 16 | 0.750 | 0.800 |
| semantic | lang:fr | 13 | 6 | 6 | 0.462 | 0.423 |
| semantic | lang:en | 15 | 10 | 13 | 0.750 | 0.867 |
| semantic | graph | 4 | 0 | 0 | 0.000 | 0.000 |
| semantic | concept | 4 | 2 | 3 | 0.563 | 0.625 |
| hybrid | code | 20 | 12 | 18 | 0.694 | 0.900 |
| hybrid | lang:fr | 13 | 7 | 10 | 0.594 | 0.756 |
| hybrid | lang:en | 15 | 9 | 15 | 0.758 | 0.967 |
| hybrid | graph | 4 | 2 | 4 | 0.675 | 0.833 |
| hybrid | concept | 4 | 2 | 3 | 0.625 | 0.750 |

## enterprise-rag

Startup 17418 ms · lexical index 6855 ms · semantic index 15474 ms

| Mode | N | Hit@1 | Hit@3 | Hit@10 | MRR | Recall@10 | Lines@10 | Median cold | p95 cold | Repeated | Median bytes | ≈ tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| text | 29 | 0/29 (0 %) | 1/29 (3 %) | 2/29 (7 %) | 0.026 | 0.069 | n/a | 1580.3 ms | 1686.2 ms | 0.31 ms | 1720 | 431 |
| semantic | 29 | 3/29 (10 %) | 3/29 (10 %) | 5/29 (17 %) | 0.112 | 0.172 | n/a | 1296.2 ms | 1362.4 ms | 0.29 ms | 1742 | 438 |
| hybrid | 29 | 2/29 (7 %) | 3/29 (10 %) | 4/29 (14 %) | 0.095 | 0.138 | n/a | 1755.4 ms | 1837.8 ms | 0.35 ms | 1743 | 435 |

| Mode | Reranker applied | Statuses | Median rerank | Expected file in pool |
|---|---:|---|---:|---:|
| text | 29/29 (100 %) | applied 29 | 924.0 ms | 2/29 (7 %) |
| semantic | 29/29 (100 %) | applied 29 | 948.0 ms | 5/29 (17 %) |
| hybrid | 29/29 (100 %) | applied 29 | 938.0 ms | 6/29 (21 %) |

| Mode | Slice | N | Hit@1 | Hit@10 | MRR | Recall@10 |
|---|---|---:|---:|---:|---:|---:|
| text | semantic | 29 | 0 | 2 | 0.026 | 0.069 |
| semantic | semantic | 29 | 3 | 5 | 0.112 | 0.172 |
| hybrid | semantic | 29 | 2 | 4 | 0.095 | 0.138 |

EnterpriseRAG cases: {"written":29,"documentsInCorpus":13241,"perCategory":{"semantic":29},"skippedSource":96,"skippedNoTruth":0,"skippedMissing":0}

Hit@k: at least one expected file in the first k files. Recall@10: share of expected files in the first 10 (graph cases expect every caller).
Lines@10: the expected file is in the first 10 and one of its returned ranges overlaps the expected lines. Tokens ≈ bytes / 4.
Median cold: first call per query (query embedding and search); p95 cold: 95th percentile of those; Repeated: median of later calls (search cache).
In pool: an expected file among the files of the reranker's pool, so the reranker could rank it first.
