# Code-graph benchmark — glossary-full-noenrich

Kimono `687273c` (modified working tree) · Node v26.13.1 · darwin-arm64 · policy `auto-speed` · 3 runs per query (first = cold) · limit 10 · warm-up search · enrich off · corpus: `benchmarks/corpora/glossary/code + benchmarks/corpora/glossary/glossary-full` (13 files)

Replay: `npx tsx scripts/bench-code-graph.mjs --models <KIMONO_MODELS_DIR> --label <lot> --warmup --no-enrich --cases benchmarks/glossary-cases.json` (see the script header).

## code

Startup 267 ms · lexical index 28 ms · semantic index 887 ms

| Mode | N | Hit@1 | Hit@3 | Hit@10 | MRR | Recall@10 | Lines@10 | Median cold | p95 cold | Repeated | Median bytes | ≈ tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| text | 10 | 2/10 (20 %) | 3/10 (30 %) | 3/10 (30 %) | 0.233 | 0.250 | n/a | 12.2 ms | 13.2 ms | 0.25 ms | 116 | 34 |
| semantic | 10 | 5/10 (50 %) | 6/10 (60 %) | 9/10 (90 %) | 0.612 | 0.900 | n/a | 4.7 ms | 5.3 ms | 0.22 ms | 644 | 155 |
| hybrid | 10 | 4/10 (40 %) | 6/10 (60 %) | 9/10 (90 %) | 0.534 | 0.900 | n/a | 13.3 ms | 13.9 ms | 0.29 ms | 637 | 153 |

| Mode | Slice | N | Hit@1 | Hit@10 | MRR | Recall@10 |
|---|---|---:|---:|---:|---:|---:|
| text | alias | 6 | 1 | 2 | 0.222 | 0.333 |
| text | lang:fr | 5 | 0 | 0 | 0.000 | 0.000 |
| text | lang:en | 5 | 2 | 3 | 0.467 | 0.500 |
| text | relation | 4 | 1 | 1 | 0.250 | 0.125 |
| semantic | alias | 6 | 3 | 5 | 0.617 | 0.833 |
| semantic | lang:fr | 5 | 0 | 4 | 0.223 | 0.800 |
| semantic | lang:en | 5 | 5 | 5 | 1.000 | 1.000 |
| semantic | relation | 4 | 2 | 4 | 0.604 | 1.000 |
| hybrid | alias | 6 | 2 | 5 | 0.500 | 0.833 |
| hybrid | lang:fr | 5 | 0 | 4 | 0.169 | 0.800 |
| hybrid | lang:en | 5 | 4 | 5 | 0.900 | 1.000 |
| hybrid | relation | 4 | 2 | 4 | 0.586 | 1.000 |

Hit@k: at least one expected file in the first k files. Recall@10: share of expected files in the first 10 (graph cases expect every caller).
Lines@10: the expected file is in the first 10 and one of its returned ranges overlaps the expected lines. Tokens ≈ bytes / 4.
Median cold: first call per query (query embedding and search); p95 cold: 95th percentile of those; Repeated: median of later calls (search cache).
