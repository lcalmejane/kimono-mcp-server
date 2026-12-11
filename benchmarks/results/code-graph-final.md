# Code-graph benchmark — final

Final wave of the code-graph plan (§7.6). Kimono `a9843f5` (branch `cg/KF`, every lot merged), policy `auto-speed`, 3 runs per query (first = cold, the one timed), limit 10, warm-up search per mode, M-series Mac, CPU. Raw runs beside this file: `code-graph-final-official`, `code-graph-final-rerank`, `code-graph-glossary-full`, `code-graph-glossary-full-noenrich`, `code-graph-glossary-flat`.

Replay:

```sh
export KIMONO_SEMANTIC_BIN=$PWD/semantic/target/release/kimono-semantic ORT_DYLIB_PATH=<libonnxruntime.dylib>
npx tsx scripts/bench-code-graph.mjs --label final --warmup --models <models> --erag-questions <questions.jsonl> --erag-corpus <erag-corpus> --erag-modes text,semantic,hybrid
npx tsx scripts/bench-code-graph.mjs --label final-rerank --warmup --rerank --models <models> --erag-questions <questions.jsonl> --erag-corpus <erag-corpus> --erag-modes text,semantic,hybrid
npx tsx scripts/bench-code-graph.mjs --label glossary-full --warmup --models <models> --cases benchmarks/glossary-cases.json
npx tsx scripts/bench-code-graph.mjs --label glossary-full-noenrich --warmup --no-enrich --models <models> --cases benchmarks/glossary-cases.json
npx tsx scripts/bench-code-graph.mjs --label glossary-flat --warmup --models <models> --cases benchmarks/glossary-cases.json --corpus-dirs benchmarks/corpora/glossary/code,benchmarks/corpora/glossary/glossary-flat
```

EnterpriseRAG corpus: the `github` and `confluence` slices of the public EnterpriseRAG-Bench v1.0.0 release (13 241 documents, as in K0), downloaded and extracted outside the repository; never committed.

## Code corpus (28 FR/EN cases, Kimono sources at a6f69f0) — K0 → final

| Mode · run | Hit@1 | Hit@3 | Hit@10 | MRR | Median cold | p95 cold |
|---|---:|---:|---:|---:|---:|---:|
| text · K0 | 6/28 | 10 | 19 | 0.341 | 23 ms | 82 ms |
| text · K5 | 10/28 | 20 | 22 | 0.528 | 21 ms | 72 ms |
| text · K9 (off) | 10/28 | 20 | 22 | 0.528 | 25 ms | 81 ms |
| text · final | 10/28 | 20 | 22 | 0.528 | 21 ms | 42 ms |
| semantic · K0 | 0/28 | 8 | 15 | 0.181 | 8 ms | 9 ms |
| semantic · K5 | 17/28 | 18 | 20 | 0.638 | 10 ms | 12 ms |
| semantic · K9 (off) | 17/28 | 18 | 20 | 0.638 | 13 ms | 16 ms |
| semantic · final | 17/28 | 18 | 20 | 0.638 | 12 ms | 13 ms |
| hybrid · K0 | 2/28 | 9 | 19 | 0.251 | 22 ms | 44 ms |
| hybrid · K5 | 15/28 | 22 | 23 | 0.646 | 25 ms | 44 ms |
| hybrid · K9 (off) | 15/28 | 22 | 23 | 0.646 | 25 ms | 47 ms |
| hybrid · final | 15/28 | 22 | 23 | 0.646 | 24 ms | 45 ms |

### Slices (final against K0): Hit@1 · Hit@10 · MRR

| Mode | Slice | N | K0 | final |
|---|---|---:|---|---|
| text | lang:fr | 13 | 1 · 6 · 0.180 | 4 · 7 · 0.355 |
| text | lang:en | 15 | 5 · 13 · 0.481 | 6 · 15 · 0.678 |
| text | code | 20 | 4 · 13 · 0.315 | 5 · 15 · 0.439 |
| text | graph | 4 | 0 · 3 · 0.250 | 2 · 4 · 0.750 |
| text | concept | 4 | 2 · 3 · 0.563 | 3 · 3 · 0.750 |
| semantic | lang:fr | 13 | 0 · 5 · 0.066 | 5 · 7 · 0.432 |
| semantic | lang:en | 15 | 0 · 10 · 0.281 | 12 · 13 · 0.817 |
| semantic | code | 20 | 0 · 14 · 0.228 | 14 · 17 · 0.743 |
| semantic | graph | 4 | 0 · 0 · 0.000 | 0 · 0 · 0.000 |
| semantic | concept | 4 | 0 · 1 · 0.125 | 3 · 3 · 0.750 |
| hybrid | lang:fr | 13 | 0 · 6 · 0.110 | 4 · 8 · 0.417 |
| hybrid | lang:en | 15 | 2 · 13 · 0.373 | 11 · 15 · 0.844 |
| hybrid | code | 20 | 2 · 13 · 0.262 | 11 · 16 · 0.658 |
| hybrid | graph | 4 | 0 · 3 · 0.161 | 1 · 4 · 0.479 |
| hybrid | concept | 4 | 0 · 3 · 0.286 | 3 · 3 · 0.750 |

## EnterpriseRAG, category « semantic » (29 questions) — K0 → final

| Mode · run | Hit@1 | Hit@3 | Hit@10 | MRR | Median cold | p95 cold |
|---|---:|---:|---:|---:|---:|---:|
| text · K0 | 0/29 | 1 | 1 | 0.017 | 855 ms | 1354 ms |
| text · K5 | 0/29 | 1 | 1 | 0.017 | 691 ms | 774 ms |
| text · final | 0/29 | 1 | 1 | 0.017 | 674 ms | 706 ms |
| semantic · K0 | 0/29 | 1 | 4 | 0.029 | 653 ms | 2285 ms |
| semantic · K5 | 1/29 | 3 | 4 | 0.072 | 356 ms | 434 ms |
| semantic · final | 1/29 | 3 | 4 | 0.072 | 348 ms | 358 ms |
| hybrid · K0 | 0/29 | 1 | 4 | 0.024 | 847 ms | 937 ms |
| hybrid · K5 | 1/29 | 3 | 5 | 0.074 | 851 ms | 995 ms |
| hybrid · final | 1/29 | 3 | 5 | 0.074 | 839 ms | 992 ms |

## Reranker (`--rerank`, bge-reranker-v2-m3 int8, CPU, fused with D0) — final against K9

| Suite · mode | off (final) | rerank K9 | rerank final | Pool@20 final | Applied |
|---|---|---|---|---:|---:|
| code · text | 10 · 22 · 0.528 · 21 ms | 9 · 22 · 0.473 · 572 ms | 9 · 22 · 0.473 · 569 ms (p95 821 ms) | 25/28 | 28/28 |
| code · semantic | 17 · 20 · 0.638 · 12 ms | 16 · 19 · 0.616 · 753 ms | 16 · 19 · 0.616 · 760 ms (p95 809 ms) | 25/28 | 28/28 |
| code · hybrid | 15 · 23 · 0.646 · 24 ms | 16 · 25 · 0.682 · 778 ms | 16 · 25 · 0.682 · 772 ms (p95 818 ms) | 28/28 | 28/28 |
| enterprise-rag · text | 0 · 1 · 0.017 · 674 ms | 0 · 2 · 0.026 · 1604 ms | 0 · 2 · 0.026 · 1580 ms (p95 1686 ms) | 2/29 | 29/29 |
| enterprise-rag · semantic | 1 · 4 · 0.072 · 348 ms | 3 · 5 · 0.112 · 1276 ms | 3 · 5 · 0.112 · 1296 ms (p95 1362 ms) | 5/29 | 29/29 |
| enterprise-rag · hybrid | 1 · 5 · 0.074 · 839 ms | 2 · 4 · 0.095 · 1754 ms | 2 · 4 · 0.095 · 1755 ms (p95 1838 ms) | 6/29 | 29/29 |

Cells: Hit@1 · Hit@10 · MRR · median cold latency.

## Glossary cases (10 FR/EN, bench-only corpus `benchmarks/corpora/glossary/`)

The query names a concept by a glossary term or alias that the code never uses. *alias* (6): the concept itself is implemented. *relation* (4): only a concept one `is_a` (Parent) or `see_also` (See also) hop away is implemented. Variants: glossary with Parent / See also columns and enrichment on; same glossary with `enrich: false`; glossary without the relation columns, enrichment on.

| Mode | Slice | enrich off | enrich on, no relations | enrich on, with is_a / see_also |
|---|---|---|---|---|
| text | all | 2/10 · 3 · 0.233 | 1/10 · 6 · 0.325 | 1/10 · 9 · 0.475 |
| text | alias | 1/6 · 2 · 0.222 | 1/6 · 5 · 0.458 | 1/6 · 5 · 0.458 |
| text | relation | 1/4 · 1 · 0.250 | 0/4 · 1 · 0.125 | 0/4 · 4 · 0.500 |
| text | lang:fr | 0/5 · 0 · 0.000 | 0/5 · 3 · 0.250 | 0/5 · 5 · 0.450 |
| text | lang:en | 2/5 · 3 · 0.467 | 1/5 · 3 · 0.400 | 1/5 · 4 · 0.500 |
| semantic | all | 5/10 · 9 · 0.612 | 8/10 · 10 · 0.900 | 8/10 · 10 · 0.900 |
| semantic | alias | 3/6 · 5 · 0.617 | 6/6 · 6 · 1.000 | 6/6 · 6 · 1.000 |
| semantic | relation | 2/4 · 4 · 0.604 | 2/4 · 4 · 0.750 | 2/4 · 4 · 0.750 |
| semantic | lang:fr | 0/5 · 4 · 0.223 | 4/5 · 5 · 0.900 | 4/5 · 5 · 0.900 |
| semantic | lang:en | 5/5 · 5 · 1.000 | 4/5 · 5 · 0.900 | 4/5 · 5 · 0.900 |
| hybrid | all | 4/10 · 9 · 0.534 | 6/10 · 10 · 0.767 | 8/10 · 10 · 0.883 |
| hybrid | alias | 2/6 · 5 · 0.500 | 4/6 · 6 · 0.806 | 4/6 · 6 · 0.806 |
| hybrid | relation | 2/4 · 4 · 0.586 | 2/4 · 4 · 0.708 | 4/4 · 4 · 1.000 |
| hybrid | lang:fr | 0/5 · 4 · 0.169 | 2/5 · 5 · 0.633 | 4/5 · 5 · 0.867 |
| hybrid | lang:en | 4/5 · 5 · 0.900 | 4/5 · 5 · 0.900 | 4/5 · 5 · 0.900 |

Cells: Hit@1 · Hit@10 · MRR. Latency (median cold, full glossary, enrich on): text 13 ms, semantic 5 ms, hybrid 15 ms; enrich off: text 12 ms, semantic 5 ms, hybrid 13 ms.

Glossary file ranked first (it holds the query term literally), and Hit@1 when that rank is skipped:

- enrich off: text 8 (Hit@1 without it 2/10), semantic 0 (Hit@1 without it 5/10), hybrid 6 (Hit@1 without it 5/10)
- enrich on, no relations: text 9 (Hit@1 without it 5/10), semantic 0 (Hit@1 without it 8/10), hybrid 3 (Hit@1 without it 8/10)
- enrich on, with is_a / see_also: text 9 (Hit@1 without it 8/10), semantic 0 (Hit@1 without it 8/10), hybrid 1 (Hit@1 without it 9/10)

## Verdict by objective of the plan (§3)

| Objective | Verdict | Evidence |
|---|---|---|
| Rank 1 and MRR up | **Met** | Code corpus, K0 → final: hybrid Hit@1 2 → 15/28, MRR 0.251 → 0.646; semantic 0 → 17/28, 0.181 → 0.638; text 6 → 10/28, 0.341 → 0.528. Hit@10 hybrid 19 → 23. French still behind English (hybrid MRR 0.417 against 0.844, K0 0.110 against 0.373). The final branch reproduces K5/K5b case by case: no later lot moved the default ranking. |
| Rank 10, EnterpriseRAG « semantic » up | **Not met** | Hit@10 semantic 4/29 → 4/29, hybrid 4 → 5/29 (14 % → 17 %); MRR up (0.029 → 0.072) but the expected document is in the first 20 for only 5 to 6 questions out of 29: a recall limit of the embedding model and of the chunking, which neither D0 nor the reranker can fix. |
| Search latency without reranker of the same order | **Met** | Median cold, code: text 23 → 21 ms, semantic 8 → 12 ms, hybrid 22 → 24 ms; p95 at or under K0 (K0 had no warm-up). EnterpriseRAG semantic 653 → 348 ms. |
| Ontology (glossary expansion, is_a / see_also) | **Measured for the first time, positive** | 10 glossary cases: hybrid Hit@1 4 → 8/10, MRR 0.534 → 0.883 (enrich off → on with relations). Aliases alone: semantic alias slice 3/6 → 6/6, French hybrid 0/5 → 4/5. Relations alone (flat → full glossary): hybrid relation slice 2/4 → 4/4, MRR 0.708 → 1.000; text Hit@10 relation 1 → 4/4. Semantic mode does not use the relations (same scores flat and full). Latency cost under 2 ms. Caveat: a small bench-only corpus written for these cases (13 files), indicative only. |
| Reranker (D2, optional) | **K9 confirmed, keep off by default** | Same figures as K9 on the final branch: code hybrid Hit@1 15 → 16, MRR 0.646 → 0.682, Hit@10 23 → 25; text and semantic go down (MRR 0.528 → 0.473, 0.638 → 0.616). EnterpriseRAG semantic Hit@1 1 → 3, MRR 0.072 → 0.112. Cost: median 0.57 to 0.77 s on code, 1.3 to 1.8 s on EnterpriseRAG (CPU). Applied on every query, no fallback. |

## Gaps and follow-ups

- **Glossary as a distractor in text mode**: the glossary holds the query term literally, so it comes first in 8 to 9 of the 10 glossary cases in text mode, and the code file second. Hybrid mostly recovers (1 glossary-first with relations). A D0 rule that demotes vocabulary files when the query targets code would turn text Hit@1 from 1 into 8/10 on these cases.
- **Graph slice in semantic mode**: 0/4 at Hit@10, as in K0 (callers are not semantically close to the question); `aikido_graph` remains the tool for those questions.
- **French queries**: the gap with English halved but remains; on a corpus with a bilingual glossary the gap closes (hybrid FR 4/5 against EN 4/5).
- **EnterpriseRAG recall**: next lever is the embedding model or chunking, not ranking.
- **Real Core Agent usage** (requests per task, tokens per request): not part of this bench; it needs the real task of the milestone (§7.6, point 7).
