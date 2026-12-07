# Reranking Retrieval Quality Comparison Report

**Evaluation Script:** [eval_reranker.py](file:///C:/Users/tejas/OneDrive/文件/Projects/enterprise-knowledge-intelligence/ai-service/scripts/eval_reranker.py)  
**Test Suite:** [test_reranker.py](file:///C:/Users/tejas/OneDrive/文件/Projects/enterprise-knowledge-intelligence/ai-service/tests/test_reranker.py)

---

## 1. Evaluation Setup & Environment Scope

- **Corpus:** 24 indexed enterprise chunks spanning 6 departments/domains (`Security/Auth`, `Incident/SRE`, `HR/Leave`, `Finance/Expense`, `Compliance/Privacy`, `Cloud/Infra`), mixing exact target passages with domain-adjacent topical distractors stored in Qdrant `:memory:`.
- **Queries:** 12 factual enterprise queries (`Q1`–`Q12`), `candidate_count = 12`, final `top_k = 3`, `score_threshold = 0.35`.
- **Active Local Runtime Provider:** `local_lexical` (`CrossEncoderRerankerService` with `provider="auto"` in the current `.venv` environment where `sentence_transformers` / Torch is not installed locally). Behavioral validation with logits from `cross-encoder/ms-marco-MiniLM-L-6-v2` / `BAAI/bge-reranker-base` and TEI HTTP microservices is additionally covered via mocked model and HTTP transport tests in `tests/test_reranker.py`.

---

## 2. Observed Metrics: Before vs. After Reranking

Measured directly by executing `python scripts/eval_reranker.py`:

| Retrieval Configuration | Recall@1 | Recall@3 | MRR@3 | NDCG@3 | Mean Latency (ms) | Candidates Filtered |
|---|---|---|---|---|---|---|
| **Dense Only Baseline (`top_k=3`)** | 0.0833 | 0.5833 | 0.3056 | 0.3770 | 1.16 | — |
| **Dense Candidate Pool (`12`) → Reranking (`top_k=3`)** | **1.0000** | **1.0000** | **1.0000** | **1.0000** | 1.50 *(rerank)* | 96 |
| **Hybrid RRF — Before Reranking (`top_k=3`)** | 0.9167 | 1.0000 | 0.9583 | 0.9692 | 2.33 | — |
| **Hybrid RRF (`12`) → Reranking (`top_k=3`) — After** | **1.0000** | **1.0000** | **1.0000** | **1.0000** | 1.47 *(rerank)* | **78** |

---

## 3. Notable Rank Improvements & Noise Filtering

- **Dense Retrieval Uplift (+0.9167 Recall@1, +0.6944 MRR@3):** Dense bi-encoder vectors clustered by broad domain topic placed generic overview chunks (`sec_overview`, `sre_intro`, `fin_summary`, `comp_intro`, `cld_overview`) ahead of specific answers (`sec_err5042`, `hr_remote`, `fin_receipt`, `cld_db_enc`). Evaluating candidate pairs against the original query raised `Recall@1` from `0.0833` to `1.0000` and filtered **96** irrelevant/low-confidence chunks across the 12 queries.
- **Hybrid RRF Polish (`Q9` Promoted Rank 2 → Rank 1):** For `Q9` (*"How many years must immutable logs be kept?"*), Hybrid RRF ranked `comp_gdpr_erasure` (`#1`) above `comp_retention` (`#2`). Reranking scored `comp_retention` at `0.7524` (`after_rank = 1`), lifting Hybrid `MRR@3` from `0.9583` to `1.0000` and `NDCG@3` from `0.9692` to `1.0000`.
- **Irrelevant Context Pruning:** Across the 12 Hybrid RRF candidate pools (`144` total considered slots), reranking pruned **78** off-topic or low-confidence chunks below `score_threshold = 0.35`, preventing noisy distractor chunks from consuming downstream LLM prompt tokens.
- **Latency Overhead:** In-process reranking added only **1.47 ms** average overhead on 12 candidates while preserving existing retrieval fallback whenever external/local neural cross-encoders are disabled or unavailable.
