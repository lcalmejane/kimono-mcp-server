# Code-graph benchmark — glossary-flat

Kimono `687273c` (modified working tree) · Node v26.13.1 · darwin-arm64 · policy `auto-speed` · 3 runs per query (first = cold) · limit 10 · warm-up search · corpus: `benchmarks/corpora/glossary/code + benchmarks/corpora/glossary/glossary-flat` (13 files)

Replay: `npx tsx scripts/bench-code-graph.mjs --models <KIMONO_MODELS_DIR> --label <lot> --warmup --corpus-dirs benchmarks/corpora/glossary/code,benchmarks/corpora/glossary/glossary-flat --cases benchmarks/glossary-cases.json` (see the script header).

## code

Startup 265 ms · lexical index 27 ms · semantic index 868 ms

| Mode | N | Hit@1 | Hit@3 | Hit@10 | MRR | Recall@10 | Lines@10 | Median cold | p95 cold | Repeated | Median bytes | ≈ tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| text | 10 | 1/10 (10 %) | 5/10 (50 %) | 6/10 (60 %) | 0.325 | 0.550 | n/a | 11.8 ms | 14.1 ms | 0.23 ms | 175 | 45 |
| semantic | 10 | 8/10 (80 %) | 10/10 (100 %) | 10/10 (100 %) | 0.900 | 1.000 | n/a | 4.8 ms | 5.5 ms | 0.33 ms | 654 | 162 |
| hybrid | 10 | 6/10 (60 %) | 10/10 (100 %) | 10/10 (100 %) | 0.767 | 1.000 | n/a | 13.6 ms | 14.8 ms | 0.28 ms | 641 | 155 |

| Mode | Slice | N | Hit@1 | Hit@10 | MRR | Recall@10 |
|---|---|---:|---:|---:|---:|---:|
| text | alias | 6 | 1 | 5 | 0.458 | 0.833 |
| text | lang:fr | 5 | 0 | 3 | 0.250 | 0.600 |
| text | lang:en | 5 | 1 | 3 | 0.400 | 0.500 |
| text | relation | 4 | 0 | 1 | 0.125 | 0.125 |
| semantic | alias | 6 | 6 | 6 | 1.000 | 1.000 |
| semantic | lang:fr | 5 | 4 | 5 | 0.900 | 1.000 |
| semantic | lang:en | 5 | 4 | 5 | 0.900 | 1.000 |
| semantic | relation | 4 | 2 | 4 | 0.750 | 1.000 |
| hybrid | alias | 6 | 4 | 6 | 0.806 | 1.000 |
| hybrid | lang:fr | 5 | 2 | 5 | 0.633 | 1.000 |
| hybrid | lang:en | 5 | 4 | 5 | 0.900 | 1.000 |
| hybrid | relation | 4 | 2 | 4 | 0.708 | 1.000 |

Hit@k: at least one expected file in the first k files. Recall@10: share of expected files in the first 10 (graph cases expect every caller).
Lines@10: the expected file is in the first 10 and one of its returned ranges overlaps the expected lines. Tokens ≈ bytes / 4.
Median cold: first call per query (query embedding and search); p95 cold: 95th percentile of those; Repeated: median of later calls (search cache).
