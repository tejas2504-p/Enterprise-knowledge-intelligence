# Document Chunk Reranking Architecture & Model Evaluation

To sharpen top-$k$ passage precision after hybrid search (`Dense + BM25 RRF`), the Enterprise Knowledge Intelligence Platform runs a dedicated second-stage reranking step comparing candidate passages against the **original user query** before assembling the LLM context window:

`User Query → Hybrid Search → Candidate Chunks → Reranking → Top Relevant Chunks → Context Assembly`

---

## 1. Cross-Encoder Model Evaluation

| Model / Backend | Architecture | Footprint & Latency Profile | Best Deployment Mode | Configurable Setting |
|---|---|---|---|---|
| **`cross-encoder/ms-marco-MiniLM-L-6-v2`** *(Default)* | 6-layer MiniLM cross-encoder (~22.7M params) | ~90 MB; lightweight CPU/GPU inference (~15–45 ms ONNX/GPU, ~80–150 ms CPU per ~15 passages) | Local `sentence-transformers` or Hugging Face TEI sidecar | `RERANKER_MODEL="cross-encoder/ms-marco-MiniLM-L-6-v2"` |
| `BAAI/bge-reranker-base` / `BAAI/bge-reranker-v2-m3` | Multilingual RoBERTa/XLM-R cross-encoder (278M–560M params) | Higher VRAM/compute; higher zero-shot multilingual accuracy | Dedicated internal TEI / vLLM / GPU microservice | `RERANKER_MODEL="BAAI/bge-reranker-base"` |
| **`local_lexical`** *(Offline / Fallback Active)* | Zero-dependency in-process query-passage cross-feature scorer | 0 external downloads, < 2 ms per 12 candidates | Default runtime fallback when neither Torch nor internal HTTP sidecar is configured | `RERANKER_PROVIDER="auto"` or `"local_lexical"` |

**Why `cross-encoder/ms-marco-MiniLM-L-6-v2` was chosen as the default model:**
It evaluates `[CLS] query [SEP] passage [SEP]` full self-attention interaction matrices—catching exact causal, numerical, and entity answers that independent bi-encoder embeddings and bag-of-words BM25 miss—while remaining small enough (~22.7M parameters) to host on internal CPU/GPU sidecars without external vendor dependency.

---

## 2. Privacy & External Provider Policy Guard

Sensitive enterprise documents must not leave private network boundaries unapproved. Enforced in `validate_reranker_endpoint` (`ai-service/app/services/reranker_service.py`):

- **Internal / Localhost Targets (`http_service`)**: Loopback addresses (`localhost`, `127.0.0.1`, `::1`), RFC1918 private IPs, `.local`/`.internal`/`.svc.cluster.local` domains, and hosts explicitly listed in `RERANKER_TRUSTED_INTERNAL_HOSTS` are permitted as internal services.
- **External SaaS / Public Targets**: Blocked with `RerankerPolicyError` **before** any HTTP call or passage serialization unless **both**:
  1. `RERANKER_ALLOW_EXTERNAL=true` **and**
  2. `RERANKER_EXTERNAL_APPROVED=true` (plus `https://` transport).
- **Zero-Leakage Logging**: API keys and candidate document text are never written into error messages or warning logs.

---

## 3. Pipeline Integration & Resilient Fallback

1. **Candidate Pool Over-Fetching (`RagQueryService.execute_query`)**:
   - When reranking is enabled, hybrid search fetches `max(top_k * 2, rerank_candidate_count)` candidates while maintaining all mandatory pre-retrieval RBAC/organization/KB/document Qdrant filters.
2. **Original Question Comparison (`CrossEncoderRerankerService.rerank`)**:
   - Passages are evaluated strictly against `clean_question` (**original user query**, not expanded Phase 4 rewrite variants) to prevent semantic drift.
   - Scores outside `[0, 1]` (e.g., MS-MARCO raw logits) are automatically calibrated with logistic sigmoid normalization.
   - Passages below `score_threshold` (`RERANKER_SCORE_THRESHOLD`, default `0.35`) are removed.
   - Surviving passages are sorted descending and truncated to `top_k`.
3. **Metadata & Citation Preservation**:
   - Original fields (`document_id`, `knowledge_base_id`, `organization_id`, `department`, `chunk_id`, `chunk_index`, `filename`, `title`, `page_number`, `dense_score`, `sparse_score`, `rrf_score`, `retrieval_sources`, `metadata`, `pre_rerank_score`, `pre_rerank_rank`) remain intact.
   - `Citation.score` retains the pre-rerank retrieval score while `Citation.rerank_score` exposes the reranker score explicitly.
4. **Graceful Degradation (Existing Fallback Preserved)**:
   - Model load failures (`RerankerModelLoadError`), inference timeouts/errors (`RerankerInferenceError`), HTTP failures, or blocked external policy checks (`RerankerPolicyError`) catch cleanly and return the pre-rerank hybrid/dense candidate order (`metadata.reranking.fallback_used = true`) without failing user queries.

---

## 4. Configuration Reference

Configured in [config.py](file:///C:/Users/tejas/OneDrive/文件/Projects/enterprise-knowledge-intelligence/ai-service/app/core/config.py) and [.env.example](file:///C:/Users/tejas/OneDrive/文件/Projects/enterprise-knowledge-intelligence/ai-service/.env.example):

| Variable | Default | Description |
|---|---|---|
| `RERANKER_ENABLED` | `true` | Global toggle for stage-2 reranking. |
| `RERANKER_MODEL` | `cross-encoder/ms-marco-MiniLM-L-6-v2` | Cross-encoder model identifier or sidecar model name. |
| `RERANKER_PROVIDER` | `auto` | Backend mode: `auto`, `local_cross_encoder`, `http_service`, `local_lexical`, or `none`. |
| `RERANKER_ENDPOINT_URL` | `null` | Internal TEI / Cohere / Infinity-compatible HTTP rerank endpoint URL. |
| `RERANKER_API_KEY` | `null` | Optional bearer credential for internal/approved HTTP rerank services. |
| `RERANKER_ALLOW_EXTERNAL` | `false` | Allows consideration of non-internal HTTPS endpoints (must pair with approval flag). |
| `RERANKER_EXTERNAL_APPROVED` | `false` | Explicit enterprise approval flag required for external endpoints. |
| `RERANKER_TRUSTED_INTERNAL_HOSTS` | `["localhost","127.0.0.1","::1","reranker","tei-reranker","ai-reranker"]` | Allowlisted internal service hostnames. |
| `RERANKER_CANDIDATE_COUNT` | `15` | Default candidate pool size passed from hybrid search into reranking. |
| `RERANKER_SCORE_THRESHOLD` | `0.35` | Minimum normalized relevance score required to keep a passage. |
| `RERANKER_TIMEOUT` | `5.0` | HTTP timeout in seconds for service-based reranking. |
| `RERANKER_BATCH_SIZE` | `16` | Pair batch size for local cross-encoder inference. |
| `RERANKER_MAX_PASSAGE_CHARS` | `2000` | Maximum passage length passed per `(query, chunk)` pair. |
| `RERANKER_DEVICE` | `null` | Execution device override for local cross-encoder (`cpu`, `cuda`, etc.). |
