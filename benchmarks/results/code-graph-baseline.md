# Code-graph benchmark — baseline

Kimono `a6f69f0` · Node v26.13.1 · darwin-arm64 · policy `auto-speed` · 3 runs per query (first = cold) · limit 10 · corpus: Kimono sources at `a6f69f0` (175 files, without benchmarks/)

Replay: `npx tsx scripts/bench-code-graph.mjs --models <KIMONO_MODELS_DIR> --label <lot> --erag-questions <questions.jsonl> --erag-corpus <corpus>` (see the script header).

## code

Startup 591 ms · lexical index 121 ms · semantic index 2442 ms

| Mode | N | Hit@1 | Hit@3 | Hit@10 | MRR | Recall@10 | Lines@10 | Median cold | Repeated | Median bytes | ≈ tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| text | 28 | 6/28 (21 %) | 10/28 (36 %) | 19/28 (68 %) | 0.341 | 0.661 | 10/24 | 23.2 ms | 0.25 ms | 642 | 162 |
| semantic | 28 | 0/28 (0 %) | 8/28 (29 %) | 15/28 (54 %) | 0.181 | 0.536 | 12/24 | 7.6 ms | 0.21 ms | 670 | 164 |
| hybrid | 28 | 2/28 (7 %) | 9/28 (32 %) | 19/28 (68 %) | 0.251 | 0.637 | 10/24 | 21.6 ms | 0.26 ms | 653 | 164 |

| Mode | Slice | N | Hit@1 | Hit@10 | MRR | Recall@10 |
|---|---|---:|---:|---:|---:|---:|
| text | code | 20 | 4 | 13 | 0.315 | 0.650 |
| text | lang:fr | 13 | 1 | 6 | 0.180 | 0.423 |
| text | lang:en | 15 | 5 | 13 | 0.481 | 0.867 |
| text | graph | 4 | 0 | 3 | 0.250 | 0.750 |
| text | concept | 4 | 2 | 3 | 0.563 | 0.625 |
| semantic | code | 20 | 0 | 14 | 0.228 | 0.700 |
| semantic | lang:fr | 13 | 0 | 5 | 0.066 | 0.385 |
| semantic | lang:en | 15 | 0 | 10 | 0.281 | 0.667 |
| semantic | graph | 4 | 0 | 0 | 0.000 | 0.000 |
| semantic | concept | 4 | 0 | 1 | 0.125 | 0.250 |
| hybrid | code | 20 | 2 | 13 | 0.262 | 0.650 |
| hybrid | lang:fr | 13 | 0 | 6 | 0.110 | 0.372 |
| hybrid | lang:en | 15 | 2 | 13 | 0.373 | 0.867 |
| hybrid | graph | 4 | 0 | 3 | 0.161 | 0.583 |
| hybrid | concept | 4 | 0 | 3 | 0.286 | 0.625 |

## enterprise-rag

Startup 20472 ms · lexical index 7641 ms · semantic index 15157 ms

| Mode | N | Hit@1 | Hit@3 | Hit@10 | MRR | Recall@10 | Lines@10 | Median cold | Repeated | Median bytes | ≈ tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| text | 29 | 0/29 (0 %) | 1/29 (3 %) | 1/29 (3 %) | 0.017 | 0.034 | n/a | 854.7 ms | 1.26 ms | 1546 | 380 |
| semantic | 29 | 0/29 (0 %) | 1/29 (3 %) | 4/29 (14 %) | 0.029 | 0.138 | n/a | 653.1 ms | 0.65 ms | 1604 | 397 |
| hybrid | 29 | 0/29 (0 %) | 1/29 (3 %) | 4/29 (14 %) | 0.024 | 0.138 | n/a | 846.5 ms | 0.37 ms | 1581 | 393 |

| Mode | Slice | N | Hit@1 | Hit@10 | MRR | Recall@10 |
|---|---|---:|---:|---:|---:|---:|
| text | semantic | 29 | 0 | 1 | 0.017 | 0.034 |
| semantic | semantic | 29 | 0 | 4 | 0.029 | 0.138 |
| hybrid | semantic | 29 | 0 | 4 | 0.024 | 0.138 |

EnterpriseRAG cases: {"written":29,"documentsInCorpus":13241,"perCategory":{"semantic":29},"skippedSource":96,"skippedNoTruth":0,"skippedMissing":0}

Hit@k: at least one expected file in the first k files. Recall@10: share of expected files in the first 10 (graph cases expect every caller).
Lines@10: the expected file is in the first 10 and one of its returned ranges overlaps the expected lines. Tokens ≈ bytes / 4.
Median cold: first call per query (query embedding and search); Repeated: median of later calls (search cache).
