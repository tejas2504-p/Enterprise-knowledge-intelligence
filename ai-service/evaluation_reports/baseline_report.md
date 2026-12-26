# RAG Evaluation Report (`eval_132309571b`)

- **Timestamp (UTC)**: `2026-12-26T19:50:34.287130+00:00`
- **Dataset**: `enterprise_rag_benchmark_v1` v`1.0.0` (`sha256: 7b69e5d79092...`)
- **Counts**: 22 documents | 14 questions (11 answerable, 3 unanswerable)
- **Evaluation Mode**: `offline`
- **Embedding Model**: `offline-topic-lexical-64d` (`offline_deterministic`, dim=64)
- **Generation Model**: `offline-extractive-synthesizer-v1` (`offline_extractive`)
- **Reranker Model**: `cross-encoder/ms-marco-MiniLM-L-6-v2` (`local_lexical`)
- **Judge / Evaluator**: `deterministic-nli-judge-v1`
- **External API Calls Used**: 0 / 100 (external allowed=False, approved=False, private external=False)

## Strategy Comparison Summary

| Metric | Vector-Only Retrieval | Hybrid Retrieval (Dense + BM25 RRF) | Hybrid Retrieval + Reranking |
|---|---:|---:|---:|
| Retrieval Relevance (MRR@k) | 0.8182 | 0.9545 | 0.9545 |
| NDCG@k | 0.8658 | 0.9664 | 0.9664 |
| Hit@1 | 0.6364 | 0.9091 | 0.9091 |
| Hit@k | 1.0000 | 1.0000 | 1.0000 |
| Context Precision | 0.8182 | 0.9545 | 0.9545 |
| Context Recall | 1.0000 | 1.0000 | 1.0000 |
| Answer Faithfulness | 1.0000 | 1.0000 | 1.0000 |
| Answer Relevance | 0.9349 | 0.9349 | 0.9349 |
| Citation Accuracy (F1) | 0.8182 | 0.9091 | 0.9091 |
| Fabricated Citations | 0 | 0 | 0 |
| Insufficient-Evidence Accuracy | 1.0000 | 1.0000 | 1.0000 |
| Unanswerable Refusal Rate | 1.0000 | 1.0000 | 1.0000 |
| False Refusal Rate | 0.0000 | 0.0000 | 0.0000 |
| Retrieval Latency Mean (ms) | 1.46 | 2.88 | 3.86 |
| Retrieval Latency p95 (ms) | 5.90 | 4.35 | 6.07 |
| Generation Latency Mean (ms) | 0.15 | 0.16 | 0.10 |
| Total Latency Mean (ms) | 1.61 | 3.04 | 3.97 |

## Measured Strategy Deltas

| Comparison | MRR Delta | Hit@1 Delta | Ctx Prec Delta | Ctx Rec Delta | Faithfulness Delta | Answer Rel Delta | Citation Acc Delta | Insuff-Evid Delta | Ret Lat Delta (ms) | Gen Lat Delta (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `hybrid` vs `vector_only` | +0.1363 | +0.2727 | +0.1363 | +0.0000 | +0.0000 | +0.0000 | +0.0909 | +0.0000 | +1.42 | +0.01 |
| `hybrid_rerank` vs `hybrid` | +0.0000 | +0.0000 | +0.0000 | +0.0000 | +0.0000 | +0.0000 | +0.0000 | +0.0000 | +0.98 | -0.06 |
| `hybrid_rerank` vs `vector_only` | +0.1363 | +0.2727 | +0.1363 | +0.0000 | +0.0000 | +0.0000 | +0.0909 | +0.0000 | +2.40 | -0.05 |

## Ragas Adapter Status

- **vector_only**: installed=False, executed=False, blocked_privacy=False — Optional 'ragas' package is not installed; scored with built-in Ragas-aligned + custom evaluators.
- **hybrid**: installed=False, executed=False, blocked_privacy=False — Optional 'ragas' package is not installed; scored with built-in Ragas-aligned + custom evaluators.
- **hybrid_rerank**: installed=False, executed=False, blocked_privacy=False — Optional 'ragas' package is not installed; scored with built-in Ragas-aligned + custom evaluators.

## Per-Query Breakdown (`hybrid_rerank` or latest)

| ID | Category | Answerable | Retrieved Docs | Cited Docs | MRR | Ctx Prec | Ctx Rec | Faithfulness | Ans Rel | Citation Acc | Insuff OK | Ret (ms) | Gen (ms) |
|---|---|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Q01 | exact_identifier | Yes | sec_err5042, sre_canary, sec_overview | sec_err5042 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | PASS | 3.21 | 0.11 |
| Q02 | policy | Yes | sec_tls_rot, comp_overview, sre_canary | sec_tls_rot | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | PASS | 3.80 | 0.10 |
| Q03 | distractor_disambiguation | Yes | sre_legacy_notes, sre_p1_sla, sre_handoff | sre_legacy_notes | 0.50 | 0.50 | 1.00 | 1.00 | 0.15 | 0.00 | PASS | 3.44 | 0.11 |
| Q04 | distractor_disambiguation | Yes | sre_canary, sre_overview, sre_legacy_notes | sre_canary | 1.00 | 1.00 | 1.00 | 1.00 | 0.98 | 1.00 | PASS | 3.00 | 0.11 |
| Q05 | distractor_disambiguation | Yes | hr_parental, hr_overview, hr_remote | hr_parental | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | PASS | 3.09 | 0.10 |
| Q06 | policy | Yes | hr_remote, hr_pto, comp_gdpr | hr_remote | 1.00 | 1.00 | 1.00 | 1.00 | 0.98 | 1.00 | PASS | 3.14 | 0.11 |
| Q07 | policy | Yes | fin_travel, cld_qdrant, fin_overview | fin_travel | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | PASS | 4.88 | 0.16 |
| Q08 | policy | Yes | fin_receipt, hr_pto, fin_travel | fin_receipt | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | PASS | 5.43 | 0.19 |
| Q09 | policy | Yes | comp_gdpr, fin_receipt, comp_retention | comp_gdpr | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | PASS | 5.39 | 0.15 |
| Q10 | semantic | Yes | cld_mongo_enc, cld_qdrant, sec_err5042 | cld_mongo_enc | 1.00 | 1.00 | 1.00 | 1.00 | 0.97 | 1.00 | PASS | 3.35 | 0.11 |
| Q11 | multi_part | Yes | comp_retention, cld_qdrant, cld_overview | comp_retention, cld_qdrant | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | PASS | 3.40 | 0.14 |
| Q12 | insufficient_evidence | No | hr_pto, fin_receipt, sec_overview | - | 0.00 | 0.00 | 1.00 | 1.00 | 1.00 | 1.00 | PASS | 3.36 | 0.08 |
| Q13 | insufficient_evidence | No | - | - | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | PASS | 2.49 | 0.00 |
| Q14 | insufficient_evidence | No | - | - | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | PASS | 6.07 | 0.00 |
