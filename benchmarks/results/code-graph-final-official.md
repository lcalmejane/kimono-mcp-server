# Code-graph benchmark — final

Kimono `a9843f5` (modified working tree) · Node v26.13.1 · darwin-arm64 · policy `auto-speed` · 3 runs per query (first = cold) · limit 10 · warm-up search · corpus: Kimono sources at `a6f69f0` (175 files, without benchmarks/)

Replay: `npx tsx scripts/bench-code-graph.mjs --models <KIMONO_MODELS_DIR> --label <lot> --warmup --erag-questions <questions.jsonl> --erag-corpus <corpus>` (see the script header).

## code

Startup 602 ms · lexical index 110 ms · semantic index 2836 ms

| Mode | N | Hit@1 | Hit@3 | Hit@10 | MRR | Recall@10 | Lines@10 | Median cold | p95 cold | Repeated | Median bytes | ≈ tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| text | 28 | 10/28 (36 %) | 20/28 (71 %) | 22/28 (79 %) | 0.528 | 0.786 | 8/24 | 20.9 ms | 42.2 ms | 0.27 ms | 723 | 175 |
| semantic | 28 | 17/28 (61 %) | 18/28 (64 %) | 20/28 (71 %) | 0.638 | 0.696 | 15/24 | 11.5 ms | 12.6 ms | 0.20 ms | 754 | 187 |
| hybrid | 28 | 15/28 (54 %) | 22/28 (79 %) | 23/28 (82 %) | 0.646 | 0.821 | 12/24 | 24.2 ms | 44.7 ms | 0.27 ms | 753 | 186 |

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

Startup 17188 ms · lexical index 6813 ms · semantic index 15460 ms

| Mode | N | Hit@1 | Hit@3 | Hit@10 | MRR | Recall@10 | Lines@10 | Median cold | p95 cold | Repeated | Median bytes | ≈ tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| text | 29 | 0/29 (0 %) | 1/29 (3 %) | 1/29 (3 %) | 0.017 | 0.034 | n/a | 674.4 ms | 706.4 ms | 0.31 ms | 1563 | 391 |
| semantic | 29 | 1/29 (3 %) | 3/29 (10 %) | 4/29 (14 %) | 0.072 | 0.138 | n/a | 348.3 ms | 357.7 ms | 0.27 ms | 1606 | 402 |
| hybrid | 29 | 1/29 (3 %) | 3/29 (10 %) | 5/29 (17 %) | 0.074 | 0.172 | n/a | 839.0 ms | 992.3 ms | 0.34 ms | 1587 | 398 |

| Mode | Slice | N | Hit@1 | Hit@10 | MRR | Recall@10 |
|---|---|---:|---:|---:|---:|---:|
| text | semantic | 29 | 0 | 1 | 0.017 | 0.034 |
| semantic | semantic | 29 | 1 | 4 | 0.072 | 0.138 |
| hybrid | semantic | 29 | 1 | 5 | 0.074 | 0.172 |

EnterpriseRAG cases: {"written":29,"documentsInCorpus":13241,"perCategory":{"semantic":29},"skippedSource":96,"skippedNoTruth":0,"skippedMissing":0}

Hit@k: at least one expected file in the first k files. Recall@10: share of expected files in the first 10 (graph cases expect every caller).
Lines@10: the expected file is in the first 10 and one of its returned ranges overlaps the expected lines. Tokens ≈ bytes / 4.
Median cold: first call per query (query embedding and search); p95 cold: 95th percentile of those; Repeated: median of later calls (search cache).
