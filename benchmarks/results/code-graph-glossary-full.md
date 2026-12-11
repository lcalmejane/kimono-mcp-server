# Code-graph benchmark — glossary-full

Kimono `687273c` (modified working tree) · Node v26.13.1 · darwin-arm64 · policy `auto-speed` · 3 runs per query (first = cold) · limit 10 · warm-up search · corpus: `benchmarks/corpora/glossary/code + benchmarks/corpora/glossary/glossary-full` (13 files)

Replay: `npx tsx scripts/bench-code-graph.mjs --models <KIMONO_MODELS_DIR> --label <lot> --warmup --cases benchmarks/glossary-cases.json` (see the script header).

## code

Startup 288 ms · lexical index 27 ms · semantic index 944 ms

| Mode | N | Hit@1 | Hit@3 | Hit@10 | MRR | Recall@10 | Lines@10 | Median cold | p95 cold | Repeated | Median bytes | ≈ tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| text | 10 | 1/10 (10 %) | 8/10 (80 %) | 9/10 (90 %) | 0.475 | 0.850 | n/a | 13.3 ms | 16.0 ms | 0.23 ms | 225 | 57 |
| semantic | 10 | 8/10 (80 %) | 10/10 (100 %) | 10/10 (100 %) | 0.900 | 1.000 | n/a | 5.0 ms | 5.4 ms | 0.25 ms | 647 | 161 |
| hybrid | 10 | 8/10 (80 %) | 10/10 (100 %) | 10/10 (100 %) | 0.883 | 1.000 | n/a | 15.2 ms | 17.4 ms | 0.33 ms | 602 | 151 |

| Mode | Slice | N | Hit@1 | Hit@10 | MRR | Recall@10 |
|---|---|---:|---:|---:|---:|---:|
| text | alias | 6 | 1 | 5 | 0.458 | 0.833 |
| text | lang:fr | 5 | 0 | 5 | 0.450 | 1.000 |
| text | lang:en | 5 | 1 | 4 | 0.500 | 0.700 |
| text | relation | 4 | 0 | 4 | 0.500 | 0.875 |
| semantic | alias | 6 | 6 | 6 | 1.000 | 1.000 |
| semantic | lang:fr | 5 | 4 | 5 | 0.900 | 1.000 |
| semantic | lang:en | 5 | 4 | 5 | 0.900 | 1.000 |
| semantic | relation | 4 | 2 | 4 | 0.750 | 1.000 |
| hybrid | alias | 6 | 4 | 6 | 0.806 | 1.000 |
| hybrid | lang:fr | 5 | 4 | 5 | 0.867 | 1.000 |
| hybrid | lang:en | 5 | 4 | 5 | 0.900 | 1.000 |
| hybrid | relation | 4 | 4 | 4 | 1.000 | 1.000 |

Hit@k: at least one expected file in the first k files. Recall@10: share of expected files in the first 10 (graph cases expect every caller).
Lines@10: the expected file is in the first 10 and one of its returned ranges overlaps the expected lines. Tokens ≈ bytes / 4.
Median cold: first call per query (query embedding and search); p95 cold: 95th percentile of those; Repeated: median of later calls (search cache).
