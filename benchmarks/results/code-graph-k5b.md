# Code-graph benchmark — k5b

Kimono `2a7c128` · Node v26.13.1 · darwin-arm64 · policy `auto-speed` · 3 runs per query (first = cold) · limit 10 · corpus: Kimono sources at `a6f69f0` (175 files, without benchmarks/)

Replay: `npx tsx scripts/bench-code-graph.mjs --models <KIMONO_MODELS_DIR> --label <lot>` (see the script header).

## code

Startup 536 ms · lexical index 111 ms · semantic index 3016 ms

| Mode | N | Hit@1 | Hit@3 | Hit@10 | MRR | Recall@10 | Lines@10 | Median cold | Repeated | Median bytes | ≈ tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| semantic | 28 | 17/28 (61 %) | 18/28 (64 %) | 20/28 (71 %) | 0.638 | 0.696 | 15/24 | 12.8 ms | 0.24 ms | 754 | 187 |
| hybrid | 28 | 15/28 (54 %) | 22/28 (79 %) | 23/28 (82 %) | 0.646 | 0.821 | 12/24 | 25.2 ms | 0.30 ms | 753 | 186 |

| Mode | Slice | N | Hit@1 | Hit@10 | MRR | Recall@10 |
|---|---|---:|---:|---:|---:|---:|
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

Hit@k: at least one expected file in the first k files. Recall@10: share of expected files in the first 10 (graph cases expect every caller).
Lines@10: the expected file is in the first 10 and one of its returned ranges overlaps the expected lines. Tokens ≈ bytes / 4.
Median cold: first call per query (query embedding and search); Repeated: median of later calls (search cache).
