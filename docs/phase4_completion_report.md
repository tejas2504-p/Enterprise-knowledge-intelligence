# Phase 4 Integration & Production-Readiness Review Report

**Platform:** Enterprise Knowledge Intelligence Platform  
**Review Date (UTC):** 2026-12-29  
**Deployment Status:** **NOT YET READY FOR UNATTENDED MULTI-TENANT PRODUCTION DEPLOYMENT** — Automated code/security fixes and mocked/in-memory integration tests pass across all tiers, but live Dockerized container deployment (missing Dockerfiles and Qdrant service in `docker-compose.yml`), live MongoDB/Qdrant/Gemini end-to-end staging tests, neural cross-encoder inference (`sentence_transformers`/TEI sidecar), and distributed Redis rate limiting are not yet executed/configured in a live staging cluster.

---

## 1. Updated Architecture (Phase 1 – Phase 4 Unified Pipeline)

```
+-----------------------------------------------------------------------------------+
| React Frontend (client/ - React 19 + Vite 8 + Tailwind CSS)                       |
| - Pages: /assistant (AiAssistant.jsx), KnowledgeBases, KnowledgeBaseDetail,       |
|   KnowledgeBaseSettings, Login, Register, Dashboard                               |
| - RBAC Helpers: client/src/utils/permissions.js (permission-aware upload/edit UI) |
| - Source Inspection: CitationCard, CitationDetailModal (+ /documents/:id/preview) |
+-----------------------------------------+-----------------------------------------+
                                          | HTTPS / JSON (HttpOnly JWT Cookie)
                                          v
+-----------------------------------------------------------------------------------+
| Node.js Backend Gateway (server/ - Express 5 + Mongoose 9 + Helmet + Multer)      |
| - Security: CORS allowlist (CORS_ORIGIN), 2MB body limit, rateLimitMiddleware.js  |
| - Auth & RBAC: protect (JWT -> MongoDB User), authorizeRoles, accessControl.js    |
|   Roles: super_admin | org_admin (alias: admin) | dept_admin | user               |
| - Phase 2 Extraction: pdf-parse + mammoth -> Document.extractedText (MongoDB)     |
| - Phase 3/4 Identity Forwarding: HMAC-SHA256 x-user-context-token (60s TTL)       |
| - Phase 4 Memory & Audit: Conversation.js + Message.js + immutable AuditLog.js    |
+-----------------------------------------+-----------------------------------------+
                                          | Internal Auth (x-api-key + HMAC token)
                                          v
+-----------------------------------------------------------------------------------+
| Python AI Service (ai-service/ - FastAPI + Pydantic v2 + Motor)                   |
| 1. Authentication & Context Verification (verify_api_key + verify_trusted_user)   |
| 2. MongoDB RBAC Re-Verification (KB ACL, Dept Sharing, Doc ACL & deniedUsers)     |
| 3. Conversation Memory & Summary Window (ContextAwareQueryProcessor)              |
| 4. Query Understanding & Rewriting (Gemini structured JSON + local fallback)      |
| 5. Hybrid Retrieval (Gemini Dense Cosine + BM25 IDF Sparse -> Weighted RRF fusion)|
| 6. Cross-Encoder Reranking (CrossEncoderRerankerService + external egress guard)  |
| 7. Grounded Context Assembly (<untrusted_evidence> delimiter sanitization)        |
| 8. Gemini Answer Generation (gemini-2.5-flash, temp=0.0, bounded retries)         |
| 9. Anti-Fabrication Citation Validation ([Evidence N] bounds + CoT tag stripping) |
| 10. RAG Evaluation Framework (app/evaluation/ - 9 metrics, Ragas adapter, CLI)    |
+---------------------+---------------------------------------+---------------------+
                      |                                       |
                      v                                       v
+----------------------------------------+  +---------------------------------------+
| Qdrant Vector Store                    |  | Google Gen AI SDK (`google-genai`)    |
| - Mandatory pre-retrieval payload      |  | - text-embedding-004 (768-dim Cosine) |
|   filters: organization_id,            |  | - gemini-2.5-flash (QU & Generation)  |
|   knowledge_base_id, document_ids      |  |                                       |
| - Named vectors: "" (dense), bm25      |  |                                       |
+----------------------------------------+  +---------------------------------------+
```

### Complete Verified Request Pipeline
`User Question` -> `JWT Auth (protect)` -> `RBAC & Org/Dept/Doc Checks (accessControl.js + AuditLog)` -> `HMAC Signed Context Token` -> `FastAPI Context Verification` -> `KB/Doc MongoDB Re-Verification` -> `Conversation History Window & Summary` -> `Query Understanding & Intent Analysis` -> `Contextual/Multi-part/Clarifying Query Rewriting (preserving original question)` -> `Dense Cosine + BM25 Sparse Search with Weighted RRF Fusion (pre-filtered in Qdrant)` -> `Cross-Encoder Reranking` -> `Delimited <untrusted_evidence> Assembly` -> `Gemini Generation` -> `Citation Bounds Validation & CoT Stripping` -> `Node Citation Permission Re-Filter & AuditLog` -> `Conversation/Message Persistence` -> `React UI Response & Preview`.

---

## 2. API Documentation

### Node.js API Gateway (`/api` — Auth via JWT Cookie or `Authorization: Bearer`)

| Domain | Method | Endpoint | Access Control / Notes |
|---|---|---|---|
| **Health** | `GET` | `/api/health` | Public health check |
| **Auth** | `POST` | `/api/auth/register` | Public (rate-limited); hard-forces `role: 'user'`, `organization: null` |
| **Auth** | `POST` | `/api/auth/login` | Public (rate-limited); issues HttpOnly `jwt` cookie |
| **Auth** | `POST` | `/api/auth/logout` | Clears session cookie |
| **Auth** | `GET` | `/api/auth/me` | Authenticated user profile (`protect`) |
| **Knowledge Bases** | `GET` | `/api/knowledge-bases` | Role & org/dept/ACL filtered list; safe query sanitization |
| **Knowledge Bases** | `POST` | `/api/knowledge-bases` | Creates KB (`super_admin` may specify org; others locked to own org/dept) |
| **Knowledge Bases** | `GET` | `/api/knowledge-bases/:id` | Enforces `canUserViewKB` + audit logs denials |
| **Knowledge Bases** | `PATCH` | `/api/knowledge-bases/:id` | Enforces `canUserModifyKB`; blocks cross-org transfer |
| **Knowledge Bases** | `PATCH` | `/api/knowledge-bases/:id/permissions` | Updates `visibility`, `allowedDepartments`, per-user ACLs (`viewer`/`editor`/`manager`) |
| **Knowledge Bases** | `DELETE` | `/api/knowledge-bases/:id` | Deletes KB, MongoDB docs, and Qdrant vectors (`canUserModifyKB`) |
| **Knowledge Bases** | `POST` | `/api/knowledge-bases/:id/index` | Triggers batch vector re-indexing (`canUserModifyKB`) |
| **Documents** | `GET` | `/api/knowledge-bases/:knowledgeBaseId/documents` | Lists documents filtered per-user via `canUserReadDocument` |
| **Documents** | `POST` | `/api/knowledge-bases/:knowledgeBaseId/documents` | Uploads PDF/DOCX/TXT/MD via Multer (50MB max, `canUserUploadToKB`) |
| **Documents** | `GET` | `/api/documents/:id` | Returns document metadata (`canUserReadDocument` + audit) |
| **Documents** | `GET` | `/api/documents/:id/preview` | Returns bounded extracted text excerpt + citation metadata (`canUserReadDocument` + audit) |
| **Documents** | `PATCH` | `/api/documents/:id/permissions` | Updates `visibility`, `inheritKbPermissions`, `permissions`, `deniedUsers` (`canUserManageDocument`) |
| **Documents** | `DELETE` | `/api/documents/:id` | Removes file, Qdrant vectors, and DB record (`canUserDeleteDocument`) |
| **Documents** | `POST` | `/api/documents/:id/index` | Re-indexes extracted text without re-parsing file (`canUserManageDocument`) |
| **Documents** | `POST` | `/api/documents/batch-index` | Batch indexes authorized processed docs (`canUserManageDocument`) |
| **RAG** | `POST` | `/api/rag/query` | Executes full Phase 4 RAG turn + optional conversation persistence + audit |
| **RAG** | `POST` | `/api/rag/analyze-query` | Standalone Phase 4 query analysis/rewriting (enforces KB/conv ACL + org check) |
| **Chat (Legacy)** | `POST` | `/api/chat` | Delegates cleanly to `ragController.queryRag` |
| **Conversations** | `POST` | `/api/conversations` | Creates conversation bound to verified KB & user org |
| **Conversations** | `GET` | `/api/conversations` | Lists authenticated user's own conversations (`knowledgeBaseId` optional) |
| **Conversations** | `GET` | `/api/conversations/:id` | Returns history & dynamically re-filtered citations (`owner` + org isolated) |
| **Conversations** | `PATCH` | `/api/conversations/:id` | Renames or switches KB cleanly (`owner` + KB ACL verified) |
| **Conversations** | `DELETE` | `/api/conversations/:id` | Deletes user's conversation & standalone `Message` records |
| **Conversations** | `POST` | `/api/conversations/:id/messages` | Appends follow-up turn using conversation history + summary |
| **Admin RBAC** | `GET` | `/api/admin/users` | Lists users scoped to `super_admin` / `org_admin` / `dept_admin` |
| **Admin RBAC** | `PATCH` | `/api/admin/users/:id/role` | Updates role/dept/org/active status with escalation & cross-tenant guards |
| **Admin RBAC** | `GET` / `POST` | `/api/admin/organizations` | `super_admin` (POST), `super_admin` & `org_admin` (GET own org) |
| **Admin RBAC** | `GET` / `POST` | `/api/admin/departments` | Dept management scoped within organization |
| **Admin RBAC** | `GET` | `/api/admin/audit-logs` | Retrieves immutable RBAC/access audit logs within tenant boundary |
| **Admin RBAC** | `POST` | `/api/admin/migrate-rbac` | Runs idempotent legacy `admin` -> `org_admin` & org backfill (`super_admin`) |

### Python AI Service API (`/api` — Protected by `x-api-key`)

| Method | Endpoint | Auth | Purpose |
|---|---|---|---|
| `GET` | `/health` | Public | FastAPI & Motor MongoDB health status |
| `POST` | `/api/rag/query` | `x-api-key` + `x-user-context-token` | End-to-end Phase 4 RAG pipeline (`RagQueryRequest` -> `RagQueryResponse`) |
| `POST` | `/api/rag/analyze-query` | `x-api-key` + `x-user-context-token` | Query Understanding & Rewriting only (no answer generation) |
| `POST` | `/api/internal/chat` | `x-api-key` + `x-user-context-token` | Legacy chat adapter delegating to `rag_query_service` |
| `POST` | `/api/internal/documents/index` | `x-api-key` | Chunk, embed, and upsert document chunks into Qdrant |
| `POST` | `/api/internal/documents/batch-index` | `x-api-key` | Batch ingest processed documents with partial-failure summary |
| `POST` | `/api/internal/documents/{id}/index` | `x-api-key` | Index existing MongoDB document without re-extracting PDF/DOCX |
| `POST` | `/api/internal/documents/chunk` | `x-api-key` | Standalone reusable token-aware document chunker |
| `DELETE` | `/api/internal/documents/{id}` | `x-api-key` | Remove all vector points for document ID |
| `DELETE` | `/api/internal/knowledge-bases/{id}` | `x-api-key` | Remove all vector points for Knowledge Base ID |

---

## 3. Environment Variable Documentation

### Client (`client/.env`)
- `VITE_API_URL`: Backend API base URL (default: `http://localhost:5000/api` in `client/.env.example`, or `/api` via Axios fallback).

### Node.js Server (`server/.env`)
- `PORT`: Listening HTTP port (`5000`).
- `NODE_ENV`: `development` | `production` | `test`.
- `MONGODB_URI`: MongoDB connection string.
- `JWT_SECRET`: Secret key used to sign/verify session JWTs (**must** be strong random secret in production).
- `SERVICE_API_KEY`: Shared server-to-server secret used for both `x-api-key` and HMAC-SHA256 signing of `x-user-context-token`.
- `AI_SERVICE_URL`: Internal AI service base URL (`http://localhost:8000/api/internal`).
- `AI_RAG_URL`: Optional explicit RAG router URL (auto-derived from `AI_SERVICE_URL` if unset).
- `CORS_ORIGIN`: Comma-separated allowed frontend origin(s) (`http://localhost:5173`).
- `RATE_LIMIT_WINDOW_MS`: Rate-limit window in milliseconds (`60000`).
- `RATE_LIMIT_MAX_REQUESTS`: Max general `/api` requests per IP/user per window (`120`).
- `RATE_LIMIT_AUTH_MAX_REQUESTS`: Max `/api/auth` requests per IP per window (`30`).
- `CONVERSATION_HISTORY_WINDOW`: Recent message pairs retained verbatim before summarization (`6`).
- `CONVERSATION_SUMMARY_MAX_CHARS`: Max length for compressed older turn summaries (`600`).

### Python AI Service (`ai-service/.env`)
- **Service & Databases**: `SERVICE_API_KEY`, `MONGODB_URI`, `MONGODB_DB_NAME`, `QDRANT_URL`, `QDRANT_API_KEY`, `QDRANT_LOCAL_PATH`, `QDRANT_COLLECTION_NAME`, `QDRANT_DISTANCE`, `QDRANT_TIMEOUT`, `QDRANT_PREFER_GRPC`.
- **Embeddings & Generation**: `EMBEDDING_PROVIDER` (`gemini`), `GEMINI_API_KEY`, `EMBEDDING_MODEL` (`text-embedding-004`), `EMBEDDING_DIMENSION` (`768`), `EMBEDDING_TASK_TYPE`, `EMBEDDING_BATCH_SIZE` (`64`), `EMBEDDING_TIMEOUT`, `EMBEDDING_MAX_RETRIES`, `EMBEDDING_BACKOFF_FACTOR`, `GEMINI_GENERATION_MODEL` (`gemini-2.5-flash`), `RAG_TOP_K` (`5`), `RAG_SIMILARITY_THRESHOLD` (`0.65`), `RAG_TEMPERATURE` (`0.0`), `RAG_MAX_OUTPUT_TOKENS` (`2048`), `RAG_GENERATION_TIMEOUT`, `RAG_GENERATION_MAX_RETRIES`.
- **Query Understanding & Memory**: `QUERY_UNDERSTANDING_ENABLED` (`true`), `QUERY_UNDERSTANDING_MODEL`, `QUERY_UNDERSTANDING_TIMEOUT` (`15.0`), `QUERY_UNDERSTANDING_MAX_TOKENS` (`768`), `QUERY_UNDERSTANDING_MAX_RETRIES` (`1`), `QUERY_MAX_ALTERNATIVE_QUERIES` (`3`), `QUERY_MAX_SUB_QUERIES` (`4`), `CONVERSATION_HISTORY_WINDOW` (`6`), `CONVERSATION_SUMMARY_MAX_CHARS` (`600`), `CONVERSATION_SUMMARIZATION_ENABLED` (`true`).
- **Hybrid Search & BM25**: `HYBRID_SEARCH_ENABLED` (`true`), `HYBRID_DENSE_WEIGHT` (`0.65`), `HYBRID_SPARSE_WEIGHT` (`0.35`), `HYBRID_RRF_K` (`60`), `HYBRID_DENSE_LIMIT` (`20`), `HYBRID_SPARSE_LIMIT` (`20`), `HYBRID_SPARSE_MIN_SCORE` (`0.2`), `BM25_K1` (`1.5`), `BM25_B` (`0.75`), `BM25_VOCAB_SIZE` (`2097152`), `BM25_AVG_DOC_LENGTH` (`120.0`).
- **Reranking**: `RERANKER_ENABLED` (`true`), `RERANKER_MODEL` (`cross-encoder/ms-marco-MiniLM-L-6-v2`), `RERANKER_PROVIDER` (`auto`), `RERANKER_ENDPOINT_URL`, `RERANKER_API_KEY`, `RERANKER_ALLOW_EXTERNAL` (`false`), `RERANKER_EXTERNAL_APPROVED` (`false`), `RERANKER_TRUSTED_INTERNAL_HOSTS`, `RERANKER_CANDIDATE_COUNT` (`15`), `RERANKER_SCORE_THRESHOLD` (`0.35`), `RERANKER_TIMEOUT` (`5.0`), `RERANKER_BATCH_SIZE` (`16`), `RERANKER_MAX_PASSAGE_CHARS` (`2000`), `RERANKER_DEVICE`.
- **Chunking**: `CHUNK_SIZE` (`800`), `CHUNK_OVERLAP` (`120`), `CHUNK_MIN_SIZE` (`20`), `CHUNK_ID_PREFIX` (`chunk`), `TOKENIZER_STRATEGY` (`tiktoken`), `TIKTOKEN_ENCODING` (`cl100k_base`).
- **Evaluation Framework**: `EVAL_MODE` (`offline`), `EVAL_JUDGE_MODEL`, `EVAL_EMBEDDING_MODEL`, `EVAL_ALLOW_EXTERNAL` (`false`), `EVAL_EXTERNAL_APPROVED` (`false`), `EVAL_ALLOW_PRIVATE_EXTERNAL` (`false`), `EVAL_MAX_SAMPLES` (`50`), `EVAL_MAX_API_CALLS` (`100`), `EVAL_TOP_K` (`3`), `EVAL_SIMILARITY_THRESHOLD` (`0.25`), `EVAL_RERANK_CANDIDATE_COUNT` (`12`), `EVAL_RERANK_SCORE_THRESHOLD` (`0.35`), `EVAL_INCLUDE_RAGAS` (`true`), `EVAL_OUTPUT_DIR` (`evaluation_reports`).

---

## 4. RAG Evaluation Report

Executed via `..\.venv\Scripts\python.exe -m app.evaluation --mode offline --output-json evaluation_reports/baseline_report.json --output-md evaluation_reports/baseline_report.md` (Run ID: `eval_ec961a608d`, Dataset: `enterprise_rag_benchmark_v1` v`1.0.0`, 22 synthetic docs, 14 questions: 11 answerable, 3 unanswerable, 0 external API calls, `:memory:` Qdrant, `local_lexical` reranker fallback):

| Metric | Vector-Only Retrieval | Hybrid Retrieval (Dense + BM25 RRF) | Hybrid + Reranking (`local_lexical`) |
|---|---:|---:|---:|
| Retrieval Relevance (`MRR@3`) | `0.8182` | `0.9545` | `0.9545` |
| `NDCG@3` | `0.8658` | `0.9664` | `0.9664` |
| `Hit@1` | `0.6364` | `0.9091` | `0.9091` |
| `Hit@3` | `1.0000` | `1.0000` | `1.0000` |
| Context Precision | `0.8182` | `0.9545` | `0.9545` |
| Context Recall | `1.0000` | `1.0000` | `1.0000` |
| Answer Faithfulness | `1.0000` | `1.0000` | `1.0000` |
| Answer Relevance | `0.9349` | `0.9349` | `0.9349` |
| Citation Accuracy (`F1`) | `0.8182` | `0.9091` | `0.9091` |
| Fabricated Citations | `0` | `0` | `0` |
| Insufficient-Evidence Accuracy | `1.0000` | `1.0000` | `1.0000` |
| Retrieval Latency Mean / p95 (ms) | `1.50` / `6.17` | `2.81` / `4.05` | `4.27` / `5.19` |
| Generation Latency Mean (ms) | `0.16` | `0.23` | `0.16` |

- **Observed Deltas**: `hybrid` outperformed `vector_only` by `+0.1363` MRR, `+0.2727` Hit@1, `+0.1363` Context Precision, and `+0.0909` Citation F1 (`+1.31 ms` mean retrieval overhead). `local_lexical` reranking scored identically to `hybrid` (`+0.0000` delta) on `Q03` synonym distractors (`+1.46 ms` retrieval overhead); neural cross-encoder scoring requires installing `sentence_transformers` or connecting an internal TEI service.

---

## 5. Security Review

### Issues Identified & Fixed During Phase 4 Review
1. **Removed Unauthenticated Static `/uploads` Exposure (`server/src/server.js`)**: Previously `app.use('/uploads', express.static(...))` exposed raw uploaded files without JWT or RBAC verification. Static serving was removed; document metadata and excerpts are accessible solely through authenticated, permission-checked `/api/documents/:id` and `/api/documents/:id/preview` endpoints.
2. **Prevented NoSQL Query Operator Injection & ReDoS (`kbController.js`, `adminController.js`)**: Query filters now enforce strict `typeof === 'string'` type checks (blocking `{$ne: ...}` / `{$gt: ...}` MongoDB operator objects), and `req.query.search` escapes regex metacharacters and truncates input at 120 characters.
3. **Closed XML Delimiter Breakout Prompt Injection (`rag_prompts.py`, `query_understanding_prompts.py`)**: Escaped closing/opening delimiter tags (`<untrusted_evidence>`, `<user_question>`, `<conversation_context>`, `<conversation_summary>`, `<thought>`, `<thinking>`, `<system>`) inside untrusted uploaded chunks, KB names, conversation turns, and user queries before LLM prompt assembly.
4. **Enforced Organization Check & Audit Logging on `/api/rag/analyze-query` (`ragController.js`)**: Aligned standalone query analysis with `rag.access_denied` auditing and `isOrgAuthorized` enforcement.
5. **Added Express API Rate Limiting, Configurable CORS, and 2MB Payload Bounds (`server.js`, `rateLimitMiddleware.js`)**: Added `createRateLimiter` (429 + `Retry-After`), configurable `CORS_ORIGIN`, and strict body size caps.
6. **Fixed Frontend Spacebar Capture Bug & Added Permission-Aware UI (`AiAssistant.jsx`, `permissions.js`, `KnowledgeBaseDetail.jsx`)**: Prevented parent button handlers from hijacking spaces during inline conversation rename, added `client/src/utils/permissions.js` to hide Settings/Upload/Delete actions from read-only users, and integrated audited document previews (`GET /api/documents/:id/preview`) in `CitationDetailModal.jsx`.

### Verified Security Controls
- Public `/api/auth/register` rejects spoofed `role`, `organization`, and `extraPermissions` (`rbacEnterprise.test.js`).
- FastAPI rejects missing/invalid `x-api-key`, expired/forged `x-user-context-token`, and mismatched `x-user-id` (`401`).
- Qdrant search enforces mandatory pre-retrieval payload filters (`organization_id`, `knowledge_base_id`, `document_ids`) plus post-retrieval org/doc verification across semantic, hybrid, and reranking stages (`test_enterprise_rbac.py`, `test_phase4_production_review.py`).
- Secrets (`AIza...`, `sk-...`, `mongodb+srv://...`, `SERVICE_API_KEY`) are scrubbed in Node `errorMiddleware.js`, `aiServiceClient.js`, `auditService.js`, and Python `sanitize_error_message`.
- External RAG evaluation endpoints and external rerankers are policy-blocked by default (`EVAL_ALLOW_EXTERNAL=false`, `RERANKER_ALLOW_EXTERNAL=false`).

---

## 6. Performance Review

- **Automated In-Memory Large-KB & Concurrency Benchmark (`test_phase4_production_review.py`)**:
  - **250-Document Knowledge Base (2 tenants, Hybrid + Local Lexical Reranking)**:
    - Single end-to-end query latency: **`212.38 ms`** (embedding + Qdrant dense+BM25 RRF hybrid search + rerank + mocked generation).
    - **16 Concurrent Multi-Tenant Queries** (`asyncio.gather` alternating `org_perf_a` and `org_perf_b`): **`1567.82 ms` total** (~`98 ms` amortized concurrent latency) with **zero cross-tenant leakage**.
    - **Peak Python Heap Delta (`tracemalloc`)**: **`0.76 MB`** across the 250-doc benchmark + 16 concurrent queries.
  - **Phase 3 Ingestion & Chunking (`test_phase3_review.py`)**: `4DocIngestMs=14.7ms`, `Chunk50kMs=23.1ms`.
  - **429 Rate Limit Resilience**: `GeminiGenerationService`, `GeminiEmbeddingService`, and `QueryUnderstandingService` execute bounded exponential backoff retries with jitter and redact credentials on exhaustion.
- **Unmeasured Live Latencies**: Real remote Gemini API inference, remote Qdrant Cloud/Docker I/O, and live MongoDB Atlas round-trip latencies were **not measured** in this offline review environment because live Atlas (`ECONNREFUSED` DNS SRV) and external API calls were unavailable.

---

## 7. Automated Test Results Executed After Final Code Edits

| Tier | Command Executed | Result Summary | Test Scope & Caveats |
|---|---|---|---|
| **Python AI Service** | `cd ai-service; ..\.venv\Scripts\pytest.exe tests/ -v -s` | **120 passed** in **7.95s** (0 failed, 0 skipped) | Uses `:memory:` Qdrant, FastAPI `TestClient`, mocked Gemini SDK, mocked Motor DB, and real offline evaluator CLI (`baseline_report.md`). |
| **Node.js Backend** | `cd server; $env:NODE_OPTIONS='--experimental-vm-modules'; node node_modules/jest/bin/jest.js --runInBand --forceExit` | **9 suites passed**, **105 tests passed** in **11.70s** (0 failed) | Uses `supertest` against real Express middleware/controllers with mocked Mongoose models & `ragClient`; **3 live-DB assertions in `api.test.js` auto-skipped** because MongoDB Atlas was unreachable (`ECONNREFUSED`). |
| **React Frontend** | `cd client; node node_modules/vitest/vitest.mjs run --pool=vmThreads ...` | **1 file passed, 8 tests passed** in **10.63s** (0 failed) | Covers `AiAssistant`, `AssistantMessage`, `CitationCard`, `CitationDetailModal`, rename flow, follow-up turns, and `/documents/:id/preview` with mocked `api`. |
| **Frontend Lint** | `cd client; node node_modules/oxlint/bin/oxlint` | **0 errors, 3 warnings** (117ms, 49 files) | Remaining 3 warnings are pre-existing (`AuthContext.jsx` Fast Refresh, `KnowledgeBaseDetail.jsx` & `KnowledgeBases.jsx` `set-state-in-effect`). |
| **Frontend Build** | `cd client; node node_modules/vite/bin/vite.js build` | **Succeeded in 3.04s** | Built 1,984 modules cleanly (`dist/assets/index-Cj56-QIr.js` `476.75 kB`). |

---

## 8. Remaining Known Limitations & Phase 5 Recommendations

### Remaining Known Limitations
1. **No Live Staging Execution**: MongoDB Atlas (`ECONNREFUSED`), remote Qdrant server, and live Gemini API quota paths were tested via mocks/`:memory:` rather than a live integrated staging stack.
2. **Container Deployment Not Yet Wired**: `docker-compose.yml` lacks `client/Dockerfile`, `server/Dockerfile`, `ai-service/Dockerfile`, and a `qdrant` container definition.
3. **Cross-Encoder & Ragas Package Availability**: Neither `sentence_transformers` nor `ragas` is installed in the Python 3.14 `.venv`, causing `CrossEncoderRerankerService` (`auto`) to fall back to `local_lexical` and evaluation to use built-in Ragas-aligned evaluators.
4. **Process-Local Memory Stores**: `rateLimitMiddleware.js` and `EmbeddingCache` are in-process memory maps (`Map` / LRU dict) and do not synchronize across horizontal Node.js / Uvicorn worker replicas.
5. **Cookie/Secret Edge Cases & UI Placeholders**:
   - `generateToken.js` sets `sameSite: 'none'` in production without an explicit double-submit CSRF token header when cross-site cookies are enabled; `authMiddleware.js` still retains a dev fallback `JWT_SECRET` string if `process.env.JWT_SECRET` is omitted.
   - Sidebar links `/documents`, `/analytics`, and `/settings` render placeholder views in `AppRouter.jsx`, `Dashboard.jsx` renders static sample cards, and Admin RBAC (`GET /api/admin/*`) / KB Permission ACL management have backend APIs without dedicated frontend Admin UI screens yet.
   - Uploaded documents no longer expose `/uploads` directly; binary download endpoint (`GET /api/documents/:id/download`) is not implemented separately from `/api/documents/:id/preview`.

### Recommended Next Phase (Phase 5)
1. **Production Containerization & Live Staging Suite**: Add Dockerfiles + multi-stage builds, add `qdrant` to `docker-compose.yml`, fail startup fast in `NODE_ENV=production` if `JWT_SECRET` or `SERVICE_API_KEY` is missing/default, and run a staging smoke suite against live MongoDB, Qdrant, and Gemini.
2. **Dedicated Neural Reranker Sidecar & Async Ingestion Queue**: Deploy a GPU/CPU HuggingFace TEI container implementing `/rerank`, move `processDocument` background tasks onto a durable Redis/BullMQ queue, and configure Redis-backed distributed rate limiting & embedding cache.
3. **Enterprise Governance UI & Real Analytics**: Build frontend Admin UI views for `/api/admin/users`, `/api/admin/organizations`, `/api/admin/departments`, `/api/admin/audit-logs`, KB/Document ACL editors (`PATCH /permissions`), and real MongoDB/AuditLog-backed `Dashboard.jsx` / `/analytics` charts.
4. **Streaming RAG & Scheduled Quality Regression CI**: Add Server-Sent Events (SSE) token streaming with post-stream citation verification, plus CI evaluation gates running `app.evaluation` on an approved benchmark dataset.
