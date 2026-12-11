# Code-graph benchmark — k9

Kimono `c69a37b` · Node v26.13.1 · darwin-arm64 · policy `auto-speed` · 3 runs per query (first = cold) · limit 10 · corpus: Kimono sources at `a6f69f0` (175 files, without benchmarks/)

Replay: `npx tsx scripts/bench-code-graph.mjs --models <KIMONO_MODELS_DIR> --label <lot> --erag-questions <questions.jsonl> --erag-corpus <corpus>` (see the script header).

## K9 — optional reranker (bge-reranker-v2-m3, int8, CPU)

Off = D0 as shipped (K5b). Cross-encoder = the pool ordered by the reranker alone (first implementation, rejected). Fused = shipped order, `1/(10 + D0 rank) + 1/(10 + cross-encoder rank)` over the first 20 D0 passages, passages of 128 tokens, budget 2500 ms, then diversity again. Pool@20 = the expected file is in the first 20 D0 results (the reranker cannot do better than this). Latency: first call per query through MCP stdio, after one warm-up search (the model load, about 0.8 s, is not counted); no search exceeded the budget.

| Suite | Mode | Variant | Hit@1 | Hit@10 | MRR | Pool@20 | Median | p95 |
|---|---|---|---:|---:|---:|---:|---:|---:|
| code | text | off | 10/28 | 22 | 0.528 | 25 | 23 ms | 74 ms |
| code | text | crossEncoder | 9/28 | 21 | 0.424 |  | 567 ms | 808 ms |
| code | text | fused | 9/28 | 22 | 0.473 |  | 566 ms | 813 ms |
| code | semantic | off | 17/28 | 20 | 0.638 | 25 | 12 ms | 14 ms |
| code | semantic | crossEncoder | 10/28 | 18 | 0.469 |  | 750 ms | 792 ms |
| code | semantic | fused | 16/28 | 19 | 0.616 |  | 752 ms | 792 ms |
| code | hybrid | off | 15/28 | 23 | 0.646 | 28 | 25 ms | 44 ms |
| code | hybrid | crossEncoder | 11/28 | 24 | 0.526 |  | 763 ms | 812 ms |
| code | hybrid | fused | 16/28 | 25 | 0.682 |  | 763 ms | 811 ms |
| enterprise-rag | text | off | 0/29 | 1 | 0.017 | 2 | 692 ms | 802 ms |
| enterprise-rag | text | crossEncoder | 1/29 | 2 | 0.046 |  | 1595 ms | 1716 ms |
| enterprise-rag | text | fused | 0/29 | 2 | 0.026 |  | 1609 ms | 1704 ms |
| enterprise-rag | semantic | off | 1/29 | 4 | 0.072 | 5 | 339 ms | 380 ms |
| enterprise-rag | semantic | crossEncoder | 1/29 | 4 | 0.059 |  | 1283 ms | 1384 ms |
| enterprise-rag | semantic | fused | 3/29 | 5 | 0.112 |  | 1273 ms | 1356 ms |
| enterprise-rag | hybrid | off | 1/29 | 5 | 0.074 | 6 | 843 ms | 986 ms |
| enterprise-rag | hybrid | crossEncoder | 1/29 | 4 | 0.064 |  | 1757 ms | 1849 ms |
| enterprise-rag | hybrid | fused | 2/29 | 4 | 0.095 |  | 1786 ms | 1892 ms |

| Mode | Lang | N | Hit@1 off → cross-encoder → fused | MRR off → fused | Pool@20 |
|---|---|---:|---|---|---:|
| text | en | 15 | 6 → 4 → 5 | 0.678 → 0.566 | 15 |
| text | fr | 13 | 4 → 5 → 4 | 0.355 → 0.365 | 10 |
| semantic | en | 15 | 12 → 7 → 10 | 0.817 → 0.750 | 14 |
| semantic | fr | 13 | 5 → 3 → 6 | 0.432 → 0.462 | 11 |
| hybrid | en | 15 | 11 → 6 → 9 | 0.844 → 0.758 | 15 |
| hybrid | fr | 13 | 4 → 5 → 7 | 0.417 → 0.594 | 13 |

**Verdict: keep the option, off by default, not recommended for code.** On the code cases the reranker does not bring a
real gain at rank 1: fused, hit@1 goes 10 → 9 (text), 17 → 16 (semantic), 15 → 16 (hybrid), and English loses 1 to 3
cases in every mode. French gains (hybrid 4 → 7, MRR 0.417 → 0.594), and so does prose: EnterpriseRAG semantic hit@1
1 → 3, MRR 0.072 → 0.112, hybrid 1 → 2. There the ceiling is the pool, not the order: the expected document is in the
first 20 D0 results for only 2 to 6 of 29 questions. The cross-encoder alone (first implementation) lost 4 to 7 cases at
rank 1 on code and was replaced by the rank fusion. Cost: +550 to 750 ms median per search on CPU (p95 0.81 s on code,
1.9 s on EnterpriseRAG hybrid), inside the 2.5 s budget; about 1.5 GB of RAM. CoreML did not finish compiling the int8
graph within minutes and is not usable for it.

Replay with the reranker: install it (`aikido_models install model=rerank confirmed=true` with `KIMONO_MODELS_DIR` set to
the benchmark models directory), then `KIMONO_SEMANTIC_RERANK=true npx tsx scripts/bench-code-graph.mjs --models
<KIMONO_MODELS_DIR> --label k9-rerank --erag-questions <questions.jsonl> --erag-corpus <corpus> --erag-modes text,semantic,hybrid`.
The tables after this section are the run without the reranker (D0, identical to K5b), then the official run with it.

## Without the reranker (D0)

### code

Startup 1148 ms · lexical index 114 ms · semantic index 6207 ms

| Mode | N | Hit@1 | Hit@3 | Hit@10 | MRR | Recall@10 | Lines@10 | Median cold | Repeated | Median bytes | ≈ tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| text | 28 | 10/28 (36 %) | 20/28 (71 %) | 22/28 (79 %) | 0.528 | 0.786 | 8/24 | 24.6 ms | 0.31 ms | 723 | 175 |
| semantic | 28 | 17/28 (61 %) | 18/28 (64 %) | 20/28 (71 %) | 0.638 | 0.696 | 15/24 | 13.3 ms | 0.27 ms | 754 | 187 |
| hybrid | 28 | 15/28 (54 %) | 22/28 (79 %) | 23/28 (82 %) | 0.646 | 0.821 | 12/24 | 25.3 ms | 0.31 ms | 753 | 186 |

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

### enterprise-rag

Startup 19313 ms · lexical index 7168 ms · semantic index 12926 ms

| Mode | N | Hit@1 | Hit@3 | Hit@10 | MRR | Recall@10 | Lines@10 | Median cold | Repeated | Median bytes | ≈ tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| text | 29 | 0/29 (0 %) | 1/29 (3 %) | 1/29 (3 %) | 0.017 | 0.034 | n/a | 696.2 ms | 0.30 ms | 1563 | 391 |
| semantic | 29 | 1/29 (3 %) | 3/29 (10 %) | 4/29 (14 %) | 0.072 | 0.138 | n/a | 339.1 ms | 0.26 ms | 1606 | 402 |
| hybrid | 29 | 1/29 (3 %) | 3/29 (10 %) | 5/29 (17 %) | 0.074 | 0.172 | n/a | 850.7 ms | 0.33 ms | 1587 | 398 |

| Mode | Slice | N | Hit@1 | Hit@10 | MRR | Recall@10 |
|---|---|---:|---:|---:|---:|---:|
| text | semantic | 29 | 0 | 1 | 0.017 | 0.034 |
| semantic | semantic | 29 | 1 | 4 | 0.072 | 0.138 |
| hybrid | semantic | 29 | 1 | 5 | 0.074 | 0.172 |

EnterpriseRAG cases: {"written":29,"documentsInCorpus":13241,"perCategory":{"semantic":29},"skippedSource":96,"skippedNoTruth":0,"skippedMissing":0}

Hit@k: at least one expected file in the first k files. Recall@10: share of expected files in the first 10 (graph cases expect every caller).
Lines@10: the expected file is in the first 10 and one of its returned ranges overlaps the expected lines. Tokens ≈ bytes / 4.
Median cold: first call per query (query embedding and search); Repeated: median of later calls (search cache).

## With the reranker (`KIMONO_SEMANTIC_RERANK=true`, official command)

Kimono `c69a37b` plus the rank fusion committed as `d0b4ced` (modified working tree at run time) · Node v26.13.1 · darwin-arm64 · policy `auto-speed` · 3 runs per query (first = cold) · limit 10 · corpus: Kimono sources at `a6f69f0` (175 files, without benchmarks/)

### code (reranker on)

Startup 527 ms · lexical index 107 ms · semantic index 2119 ms

| Mode | N | Hit@1 | Hit@3 | Hit@10 | MRR | Recall@10 | Lines@10 | Median cold | Repeated | Median bytes | ≈ tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| text | 28 | 9/28 (32 %) | 16/28 (57 %) | 22/28 (79 %) | 0.473 | 0.786 | 7/24 | 572.2 ms | 0.29 ms | 762 | 191 |
| semantic | 28 | 16/28 (57 %) | 18/28 (64 %) | 19/28 (68 %) | 0.616 | 0.661 | 12/24 | 753.0 ms | 0.30 ms | 794 | 196 |
| hybrid | 28 | 16/28 (57 %) | 22/28 (79 %) | 25/28 (89 %) | 0.682 | 0.869 | 11/24 | 778.2 ms | 0.33 ms | 781 | 195 |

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

### enterprise-rag (reranker on)

Startup 18162 ms · lexical index 7138 ms · semantic index 15297 ms

| Mode | N | Hit@1 | Hit@3 | Hit@10 | MRR | Recall@10 | Lines@10 | Median cold | Repeated | Median bytes | ≈ tokens |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| text | 29 | 0/29 (0 %) | 1/29 (3 %) | 2/29 (7 %) | 0.026 | 0.069 | n/a | 1604.3 ms | 0.31 ms | 1577 | 395 |
| semantic | 29 | 3/29 (10 %) | 3/29 (10 %) | 5/29 (17 %) | 0.112 | 0.172 | n/a | 1276.3 ms | 0.29 ms | 1599 | 402 |
| hybrid | 29 | 2/29 (7 %) | 3/29 (10 %) | 4/29 (14 %) | 0.095 | 0.138 | n/a | 1753.9 ms | 0.36 ms | 1600 | 399 |

| Mode | Slice | N | Hit@1 | Hit@10 | MRR | Recall@10 |
|---|---|---:|---:|---:|---:|---:|
| text | semantic | 29 | 0 | 2 | 0.026 | 0.069 |
| semantic | semantic | 29 | 3 | 5 | 0.112 | 0.172 |
| hybrid | semantic | 29 | 2 | 4 | 0.095 | 0.138 |

EnterpriseRAG cases: {"written":29,"documentsInCorpus":13241,"perCategory":{"semantic":29},"skippedSource":96,"skippedNoTruth":0,"skippedMissing":0}

Hit@k: at least one expected file in the first k files. Recall@10: share of expected files in the first 10 (graph cases expect every caller).
Lines@10: the expected file is in the first 10 and one of its returned ranges overlaps the expected lines. Tokens ≈ bytes / 4.
Median cold: first call per query (query embedding and search); Repeated: median of later calls (search cache).
