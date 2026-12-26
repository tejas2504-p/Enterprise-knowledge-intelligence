# RAG Evaluation Framework Guide

This module measures retrieval quality, grounding reliability, citation fidelity, refusal accuracy, and latency across the Enterprise Knowledge Intelligence RAG pipeline instead of assuming generated answers are correct.

## Evaluated Dimensions

| # | Dimension | Implementation | Description |
|---|---|---|---|
| 1 | **Retrieval Relevance** | Custom IR (`metrics.py`) | `MRR@k`, `NDCG@k`, `Hit@1`, and `Hit@k` against labeled relevant document IDs and evidence passages. |
| 2 | **Context Precision** | Custom + Ragas-aligned | Rank-weighted Average Precision (`AP@k`) penalizing distracting chunks ranked ahead of relevant evidence. |
| 3 | **Context Recall** | Custom + Ragas-aligned | Coverage of labeled `expected_evidence_passages` and `relevant_document_ids` in retrieved contexts. |
| 4 | **Answer Faithfulness** | Ragas / LLM Judge / Deterministic NLI | Verifies every factual claim (and numeric code/unit) in the answer is supported strictly by retrieved evidence. |
| 5 | **Answer Relevance** | Ragas / LLM Judge / Custom | Measures answer alignment with the question & expected answer; penalizes false refusals and ungrounded answers. |
| 6 | **Citation Accuracy** | Custom Verification | F1 over returned citations verifying `document_id`, `filename`, `page_number`, excerpt terms, and zero fabricated citations. |
| 7 | **Insufficient-Evidence Handling** | Custom Verification | Evaluates refusal accuracy on unanswerable queries (`insufficient_evidence=True`, 0 citations) and `false_refusal_rate`. |
| 8 | **Retrieval Latency** | Instrumented Timer | Wall-clock ms covering query understanding, embedding, Qdrant dense/sparse search, and cross-encoder reranking (`mean`, `p50`, `p95`, `min`, `max`). |
| 9 | **Generation Latency** | Instrumented Timer | Wall-clock ms spent specifically inside LLM answer generation (`0.0 ms` when skipped cleanly on empty retrieval). |

## Comparative Retrieval Strategies

Every benchmark run compares three pipeline modes side-by-side over the identical corpus and queries:
1. `vector_only`: Dense cosine similarity search (`enable_hybrid_search=False, enable_reranking=False`).
2. `hybrid`: Dense Cosine + BM25 IDF Sparse weighted RRF (`enable_hybrid_search=True, enable_reranking=False`).
3. `hybrid_rerank`: Hybrid RRF candidate pool + `CrossEncoderRerankerService` (`enable_hybrid_search=True, enable_reranking=True`).

## Privacy, Cost & Model Controls

Configured in [`app/core/config.py`](app/core/config.py) / [`.env.example`](.env.example):
- **Zero-Cost Default (`EVAL_MODE=offline`)**: Uses `OfflineEvaluationEmbedder` + `OfflineEvidenceGroundedGenerator` + local `:memory:` Qdrant with `0` paid API calls.
- **Mocked Test Mode (`EVAL_MODE=mock`)**: Supports mocked embedding, generation, judge, and Ragas runners for CI pytest suites.
- **Cost Caps**: `EVAL_MAX_SAMPLES` caps questions evaluated; `EVAL_MAX_API_CALLS` aborts gracefully if embedding/generation/judge/Ragas API calls reach the budget.
- **Privacy Boundaries Against External Services**:
  - Live `gemini_judge` and external `ragas` runs require **both** `EVAL_ALLOW_EXTERNAL=true` and `EVAL_EXTERNAL_APPROVED=true` (`--allow-external --external-approved`).
  - Datasets containing any `visibility="private" | "restricted"` or `contains_private_data=True` documents are strictly blocked from external evaluation unless `EVAL_ALLOW_PRIVATE_EXTERNAL=true` is explicitly authorized.
- Every JSON and Markdown report records exact `eval_mode`, embedding/generation/reranker/judge models, Ragas status, API call usage, dataset SHA-256 checksum, and configuration flags.

## Running the CLI Evaluator

Run from `ai-service/`:

```powershell
# 1. Zero-cost offline baseline evaluation (default synthetic benchmark)
..\.venv\Scripts\python.exe scripts\run_evaluation.py --mode offline --output-json evaluation_reports\baseline_report.json --output-md evaluation_reports\baseline_report.md

# 2. Module invocation syntax
..\.venv\Scripts\python.exe -m app.evaluation --mode offline --top-k 3 --max-samples 14

# 3. Custom JSON evaluation dataset (non-private)
..\.venv\Scripts\python.exe scripts\run_evaluation.py --dataset path\to\dataset.json --mode offline

# 4. Live Gemini evaluation with strict budget cap and explicit consent (requires GEMINI_API_KEY)
..\.venv\Scripts\python.exe scripts\run_evaluation.py --mode gemini_judge --allow-external --external-approved --max-samples 10 --max-api-calls 40
```

## Measured Baseline Results (`enterprise_rag_benchmark_v1`, Executed Offline)

Executed via:
```powershell
..\.venv\Scripts\python.exe -m app.evaluation --mode offline --output-json evaluation_reports/baseline_report.json --output-md evaluation_reports/baseline_report.md
```

- **Run ID**: `eval_4b719821bc` (2026-12-26T19:52:24Z)
- **Dataset**: `enterprise_rag_benchmark_v1` v`1.0.0` (`sha256: 7b69e5d79092...`, 22 synthetic documents | 14 labeled questions: 11 answerable, 3 unanswerable)
- **Models**: Embedding=`offline-topic-lexical-64d`, Generator=`offline-extractive-synthesizer-v1`, Reranker=`cross-encoder/ms-marco-MiniLM-L-6-v2` (`local_lexical` fallback since `sentence_transformers` is not installed), Judge=`deterministic-nli-judge-v1`, Ragas=`not installed` (scored via custom + Ragas-aligned evaluators; external API calls=`0`)

| Metric | Vector-Only Retrieval | Hybrid Retrieval (Dense + BM25 RRF) | Hybrid Retrieval + Reranking (`local_lexical`) |
|---|---:|---:|---:|
| Retrieval Relevance (MRR@3) | 0.8182 | 0.9545 | 0.9545 |
| NDCG@3 | 0.8658 | 0.9664 | 0.9664 |
| Hit@1 | 0.6364 | 0.9091 | 0.9091 |
| Hit@3 | 1.0000 | 1.0000 | 1.0000 |
| Context Precision | 0.8182 | 0.9545 | 0.9545 |
| Context Recall | 1.0000 | 1.0000 | 1.0000 |
| Answer Faithfulness | 1.0000 | 1.0000 | 1.0000 |
| Answer Relevance | 0.9349 | 0.9349 | 0.9349 |
| Citation Accuracy (F1) | 0.8182 | 0.9091 | 0.9091 |
| Fabricated Citations | 0 | 0 | 0 |
| Insufficient-Evidence Accuracy | 1.0000 | 1.0000 | 1.0000 |
| Unanswerable Refusal Rate | 1.0000 | 1.0000 | 1.0000 |
| False Refusal Rate | 0.0000 | 0.0000 | 0.0000 |
| Retrieval Latency Mean (ms) | 1.27 | 2.80 | 4.43 |
| Retrieval Latency p95 (ms) | 4.35 | 4.20 | 6.34 |
| Generation Latency Mean (ms) | 0.14 | 0.17 | 0.12 |

### Observed Findings & Current Limitations
- **Hybrid RRF vs Vector-Only**: Adding BM25 sparse search + RRF improved `MRR@3` by **+0.1363** (`0.8182 -> 0.9545`), `Hit@1` by **+0.2727** (`0.6364 -> 0.9091`), `Context Precision` by **+0.1363**, and `Citation Accuracy` by **+0.0909** (`0.8182 -> 0.9091`), at `+1.53 ms` mean retrieval latency.
- **Reranking (`local_lexical` vs Neural Cross-Encoder)**: In the default environment without `sentence_transformers` or an internal TEI cross-encoder sidecar, `CrossEncoderRerankerService` falls back to `local_lexical`. On `Q03` (where distractor `sre_legacy_notes` shares exact tokens `"Severity P1 outages... on-call acknowledgment SLA time"` while target `sre_p1_sla` uses `"15 minutes"` instead of `"SLA time"`), `local_lexical` scored identical top-1 accuracy (`0.9091`) as `hybrid` with `+1.63 ms` latency overhead. Enabling a neural cross-encoder (`sentence-transformers` or an internal TEI service) and re-running the evaluator is required before claiming cross-encoder paraphrase gains.
- **Ragas**: Optional `ragas` is not installed in the Python 3.14 `.venv`; `RagasEvaluationAdapter` validates sample schemas, enforces privacy/cost gates, executes Ragas automatically when installed and permitted (or injected via tests), and transparently falls back to built-in Ragas-aligned + custom evaluators.
