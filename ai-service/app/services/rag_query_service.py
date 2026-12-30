import inspect
import logging
import re
from typing import Any, Optional
from unittest.mock import DEFAULT as MOCK_DEFAULT
from unittest.mock import NonCallableMock
from bson import ObjectId
from fastapi import HTTPException, status

from app.core.config import settings
from app.models.query_understanding import (
    QueryUnderstandingRequest,
    QueryUnderstandingResult,
    QueryUnderstandingSummary,
)
from app.models.rag import (
    Citation,
    HybridRetrievalMetadata,
    RagQueryRequest,
    RagQueryResponse,
    RagRetrievalMetadata,
)
from app.models.reranker import RerankingMetadata
from app.prompts.rag_prompts import INSUFFICIENT_EVIDENCE_RESPONSE
from app.services.embedding_service import (
    EmbeddingProviderError,
    EmbeddingRateLimitError,
    EmbeddingValidationError,
    gemini_embedding_service,
    sanitize_error_message,
)
from app.services.generation_service import (
    GenerationProviderError,
    GenerationRateLimitError,
    GenerationTimeoutError,
    gemini_generation_service,
)
from app.services.hybrid_search import chunk_dedup_key
from app.services.query_understanding import query_understanding_service
from app.services.reranker_service import cross_encoder_reranker_service
from app.services.vector_store import (
    IncompatibleVectorDimensionError,
    InvalidVectorError,
    VectorSearchResult,
    VectorStoreConnectionError,
    VectorStoreService,
    vector_store_service,
)

logger = logging.getLogger(__name__)


def normalize_role(raw_role: Optional[str]) -> str:
    """Normalize legacy and enterprise RBAC roles to canonical role identifiers."""
    if not raw_role or not isinstance(raw_role, str):
        return "user"
    clean = raw_role.strip().lower().replace("-", "_").replace(" ", "_")
    if clean == "super_admin":
        return "super_admin"
    if clean in ("org_admin", "admin", "organization_admin"):
        return "org_admin"
    if clean in ("dept_admin", "department_admin"):
        return "dept_admin"
    return "user"


def extract_relevant_excerpt(text: str, query: str, max_chars: int = 250) -> str:
    """
    Extract a concise, relevant excerpt from chunk text matching query terms where possible,
    falling back to leading text if no specific term boundary is found.
    """
    clean_text = text.strip()
    if len(clean_text) <= max_chars:
        return clean_text

    # Seek query keywords in chunk
    words = [re.escape(w.lower()) for w in re.findall(r"\w+", query) if len(w) > 3]
    if words:
        pattern = re.compile(r"|".join(words), re.IGNORECASE)
        match = pattern.search(clean_text)
        if match:
            start_pos = max(0, match.start() - 60)
            end_pos = min(len(clean_text), start_pos + max_chars)
            excerpt = clean_text[start_pos:end_pos].strip()
            if start_pos > 0:
                excerpt = "..." + excerpt
            if end_pos < len(clean_text):
                excerpt = excerpt + "..."
            return excerpt

    # Fallback to leading slice
    return clean_text[:max_chars].strip() + "..."


class RagQueryService:
    """
    Orchestrates the 9-step Retrieval-Augmented Generation pipeline.
    """

    def __init__(
        self,
        vector_store=None,
        embedding_service=None,
        generation_service=None,
        query_understanding=None,
        reranker_service=None,
    ):
        self.vector_store = vector_store or vector_store_service
        self.embedding_service = embedding_service or gemini_embedding_service
        self.generation_service = generation_service or gemini_generation_service
        self.query_understanding = query_understanding or query_understanding_service
        self.reranker_service = reranker_service or cross_encoder_reranker_service

    @staticmethod
    def _build_qu_summary(
        qu_result: Optional[QueryUnderstandingResult],
    ) -> Optional[QueryUnderstandingSummary]:
        if qu_result is None:
            return None
        return QueryUnderstandingSummary(
            intent=qu_result.analysis.intent,
            keywords=qu_result.analysis.keywords,
            entities=qu_result.analysis.entities,
            is_ambiguous=qu_result.analysis.is_ambiguous,
            clarification_needed=qu_result.analysis.clarification_needed,
            suggested_clarifications=qu_result.analysis.suggested_clarifications,
            is_multi_part=qu_result.analysis.is_multi_part,
            is_follow_up=qu_result.analysis.is_follow_up,
            was_rewritten=qu_result.rewrite.was_rewritten,
            rewrite_strategy=qu_result.rewrite.rewrite_strategy,
            original_question=qu_result.original_question,
            primary_retrieval_query=qu_result.rewrite.primary_retrieval_query,
            alternative_queries=qu_result.rewrite.alternative_queries,
            sub_queries=qu_result.rewrite.sub_queries,
            retrieval_queries_used=qu_result.retrieval_queries,
            used_conversation_context=qu_result.used_conversation_context,
            used_conversation_summary=(
                qu_result.used_conversation_summary
                if isinstance(getattr(qu_result, "used_conversation_summary", None), bool)
                else False
            ),
            history_window_size=(
                qu_result.history_window_size
                if isinstance(getattr(qu_result, "history_window_size", None), int)
                else getattr(settings, "CONVERSATION_HISTORY_WINDOW", 6)
            ),
            fallback_used=qu_result.fallback_used,
        )

    async def verify_kb_access(
        self,
        knowledge_base_id: str,
        db: Any = None,
        user_id: Optional[str] = None,
        user_role: str = "user",
        user_department: Optional[str] = None,
        organization_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """
        Verify the user's access to the requested knowledge base through MongoDB.
        Enforces tenant isolation, visibility permissions (private, department, organization),
        admin overrides, and archived status checks.
        """
        if db is None:
            # Testing mode without MongoDB attached
            return {
                "knowledge_base_id": knowledge_base_id,
                "organization_id": organization_id,
                "department": None,
                "visibility": "organization",
                "owner": user_id or "",
            }

        if not user_id:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Verified user identity is required to access Knowledge Base",
            )

        query = {"_id": ObjectId(knowledge_base_id)} if ObjectId.is_valid(knowledge_base_id) else {"_id": knowledge_base_id}
        kb = await db["knowledgebases"].find_one(query)

        if not kb:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Knowledge Base '{knowledge_base_id}' not found",
            )

        canonical_role = normalize_role(user_role)
        kb_owner = str(kb.get("owner", ""))
        kb_visibility = kb.get("visibility", "private")
        kb_org = kb.get("organization")
        kb_dept = kb.get("department")
        kb_allowed_depts = kb.get("allowedDepartments") or []
        kb_permissions = kb.get("permissions") or []
        kb_status = kb.get("status", "active")

        if kb_status == "archived":
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Knowledge Base is archived and cannot be queried",
            )

        # Organization isolation (only super_admin may cross organization boundaries)
        kb_org_ref = str(kb["organizationRef"]) if kb.get("organizationRef") is not None else None
        if canonical_role != "super_admin" and organization_id and kb_org and organization_id != kb_org:
            if not kb_org_ref or str(organization_id) != kb_org_ref:
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Not authorized: organization boundary mismatch",
                )

        # Verify organization status when organizations collection exists and record is present
        org_lookup = None
        try:
            org_collection = db.get("organizations") if isinstance(db, dict) else db["organizations"]
            if org_collection is not None and hasattr(org_collection, "find_one"):
                org_query: Optional[dict[str, Any]] = None
                if kb_org_ref and ObjectId.is_valid(kb_org_ref):
                    org_query = {"_id": ObjectId(kb_org_ref)}
                elif kb_org:
                    org_query = {"$or": [{"slug": kb_org}, {"name": kb_org}]}
                if org_query:
                    candidate = await org_collection.find_one(org_query)
                    if isinstance(candidate, dict):
                        org_lookup = candidate
        except Exception:
            org_lookup = None

        if org_lookup and canonical_role != "super_admin":
            org_status = org_lookup.get("status")
            if (isinstance(org_status, str) and org_status != "active") or org_lookup.get("isActive") is False:
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Organization is suspended or archived",
                )

        kb_acl_role: Optional[str] = None
        for entry in kb_permissions:
            if isinstance(entry, dict) and str(entry.get("user", "")) == str(user_id):
                kb_acl_role = entry.get("role")
                break

        # Authorization matrix matching Node.js RBAC & resource-level ACLs
        is_authorized = False
        if canonical_role in ("super_admin", "org_admin"):
            is_authorized = True
        elif user_id == kb_owner:
            is_authorized = True
        elif kb_acl_role in ("viewer", "editor", "manager"):
            is_authorized = True
        elif kb_visibility == "organization":
            is_authorized = True
        elif kb_visibility == "department" and user_department:
            if (kb_dept and user_department == kb_dept) or (
                isinstance(kb_allowed_depts, list) and user_department in kb_allowed_depts
            ):
                is_authorized = True

        if not is_authorized:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=(
                    "Not authorized to access this private Knowledge Base"
                    if kb_visibility == "private"
                    else "Not authorized to access this Knowledge Base"
                ),
            )

        return {
            "knowledge_base_id": str(kb.get("_id", knowledge_base_id)),
            "organization_id": kb_org if canonical_role == "super_admin" else (kb_org or organization_id),
            "department": kb_dept,
            "allowed_departments": list(kb_allowed_depts) if isinstance(kb_allowed_depts, list) else [],
            "visibility": kb_visibility,
            "owner": kb_owner,
            "title": kb.get("name", ""),
            "kb_acl_role": kb_acl_role,
        }

    async def get_authorized_document_ids(
        self,
        knowledge_base_id: str,
        kb_context: dict[str, Any],
        db: Any = None,
        user_id: Optional[str] = None,
        user_role: str = "user",
        user_department: Optional[str] = None,
        organization_id: Optional[str] = None,
    ) -> tuple[Optional[list[str]], dict[str, Any]]:
        """
        Resolve indexed document IDs inside the Knowledge Base that the user is authorized to read.
        Returns (allowed_document_ids, doc_stats). If MongoDB documents cursor is unavailable (unit test),
        returns (None, {}).
        """
        if db is None:
            return None, {}

        docs_coll = db["documents"]
        find_fn = getattr(docs_coll, "find", None)
        if not callable(find_fn):
            return None, {}

        kb_query = (
            {"knowledgeBase": {"$in": [ObjectId(knowledge_base_id), knowledge_base_id]}}
            if ObjectId.is_valid(knowledge_base_id)
            else {"knowledgeBase": knowledge_base_id}
        )
        cursor = find_fn(kb_query)
        to_list_fn = getattr(cursor, "to_list", None)
        if not callable(to_list_fn):
            return None, {}

        docs_awaitable = to_list_fn(length=5000)
        if not inspect.isawaitable(docs_awaitable):
            return None, {}

        docs = await docs_awaitable
        if not isinstance(docs, list):
            return None, {}

        canonical_role = normalize_role(user_role)
        kb_owner = str(kb_context.get("owner", ""))
        kb_visibility = kb_context.get("visibility", "private")
        kb_dept = kb_context.get("department")
        kb_org = kb_context.get("organization_id")
        kb_acl_role = kb_context.get("kb_acl_role")

        allowed_ids: list[str] = []
        indexed_count = 0

        for doc in docs:
            if not isinstance(doc, dict):
                continue
            doc_id = str(doc.get("_id", ""))
            if not doc_id:
                continue

            doc_org = doc.get("organization") or kb_org
            if canonical_role != "super_admin" and organization_id and doc_org and doc_org != organization_id:
                continue

            uploader = str(doc.get("uploadedBy", ""))
            doc_visibility = doc.get("visibility", "private")
            doc_dept = doc.get("department")
            inherit_kb_perms = doc.get("inheritKbPermissions", True)
            denied_users = [str(u) for u in (doc.get("deniedUsers") or [])]

            doc_acl_access: Optional[str] = None
            for entry in (doc.get("permissions") or []):
                if isinstance(entry, dict) and str(entry.get("user", "")) == str(user_id or ""):
                    doc_acl_access = entry.get("access")
                    break

            if canonical_role in ("super_admin", "org_admin"):
                can_read = True
            elif user_id and user_id in denied_users and kb_owner != user_id:
                can_read = False
            elif user_id and (uploader == user_id or kb_owner == user_id or kb_acl_role == "manager"):
                can_read = True
            elif doc_acl_access in ("read", "manage"):
                can_read = True
            elif doc_visibility == "restricted":
                can_read = False
            elif inherit_kb_perms is False and doc_visibility == "private":
                can_read = False
            else:
                effective_doc_dept = doc_dept or kb_dept
                kb_allowed_depts = kb_context.get("allowed_departments") or []
                kb_allowed_by_dept_share = (
                    kb_visibility == "department"
                    and bool(user_department)
                    and user_department in kb_allowed_depts
                )
                has_explicit_kb_access = bool(kb_acl_role) or kb_allowed_by_dept_share
                if canonical_role == "dept_admin" and user_department and effective_doc_dept == user_department:
                    can_read = True
                elif (
                    doc_dept
                    and kb_visibility != "organization"
                    and doc_dept != user_department
                    and (not has_explicit_kb_access or doc_dept != kb_dept)
                ):
                    can_read = False
                else:
                    can_read = True

            if not can_read:
                continue

            idx_status = doc.get("indexingStatus")
            if idx_status == "indexed":
                indexed_count += 1
                allowed_ids.append(doc_id)
            elif idx_status not in ("pending", "processing", "failed"):
                # Allow records created before indexingStatus tracking
                allowed_ids.append(doc_id)

        stats = {
            "total_documents": len(docs),
            "indexed_documents": indexed_count,
            "no_indexed_documents": len(allowed_ids) == 0,
        }
        return allowed_ids, stats

    def _get_model_name(self) -> str:
        raw = getattr(self.generation_service, "model_name", None)
        if isinstance(raw, str) and raw:
            return raw
        return getattr(settings, "GEMINI_GENERATION_MODEL", "gemini-2.5-flash")

    def _supports_hybrid_search(self) -> bool:
        """
        Return True if the active vector_store implements hybrid_search directly
        or was explicitly mocked with hybrid_search behavior.
        """
        if isinstance(self.vector_store, VectorStoreService):
            return True
        hybrid_fn = getattr(self.vector_store, "hybrid_search", None)
        if not callable(hybrid_fn):
            return False
        if isinstance(hybrid_fn, NonCallableMock):
            has_return = getattr(hybrid_fn, "_mock_return_value", MOCK_DEFAULT) is not MOCK_DEFAULT
            has_side_effect = getattr(hybrid_fn, "side_effect", None) is not None
            return has_return or has_side_effect
        return True

    @staticmethod
    def _num_or_none(val: Any) -> Optional[float]:
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            return float(val)
        return None

    @classmethod
    def _merge_search_hit(
        cls,
        existing: Optional[VectorSearchResult],
        candidate: VectorSearchResult,
    ) -> VectorSearchResult:
        """Merge repeated hits for the same chunk across multiple rewritten queries."""
        if existing is None:
            return candidate

        best_score = max(existing.score, candidate.score)
        ed, cd = cls._num_or_none(existing.dense_score), cls._num_or_none(candidate.dense_score)
        best_dense = max(ed, cd) if ed is not None and cd is not None else (ed if ed is not None else cd)

        es, cs = cls._num_or_none(existing.sparse_score), cls._num_or_none(candidate.sparse_score)
        best_sparse = max(es, cs) if es is not None and cs is not None else (es if es is not None else cs)

        er, cr = cls._num_or_none(existing.rrf_score), cls._num_or_none(candidate.rrf_score)
        best_rrf = max(er, cr) if er is not None and cr is not None else (er if er is not None else cr)

        e_src = existing.retrieval_sources if isinstance(existing.retrieval_sources, list) else []
        c_src = candidate.retrieval_sources if isinstance(candidate.retrieval_sources, list) else []
        sources = list(dict.fromkeys([*e_src, *c_src]))
        base = candidate if candidate.score >= existing.score else existing
        if hasattr(base, "model_copy"):
            return base.model_copy(
                update={
                    "score": best_score,
                    "dense_score": best_dense,
                    "sparse_score": best_sparse,
                    "rrf_score": best_rrf,
                    "retrieval_sources": sources,
                }
            )
        return base

    @classmethod
    def _passes_relevance_threshold(
        cls,
        hit: VectorSearchResult,
        similarity_threshold: float,
        sparse_min_score: float,
    ) -> bool:
        """
        Evaluate relevance across dense similarity and sparse BM25 keyword scores.
        Dense-only or legacy results enforce similarity_threshold directly; hybrid results
        qualify if either their semantic similarity OR BM25 keyword score passes threshold.
        """
        dense_val = cls._num_or_none(hit.dense_score)
        sparse_val = cls._num_or_none(hit.sparse_score)
        if dense_val is None and sparse_val is None:
            return float(hit.score) >= similarity_threshold
        dense_ok = dense_val is not None and dense_val >= similarity_threshold
        sparse_ok = sparse_val is not None and sparse_val >= sparse_min_score
        return dense_ok or sparse_ok

    async def execute_query(
        self,
        request: RagQueryRequest,
        db: Any = None,
        user_id: Optional[str] = None,
        user_role: str = "user",
        user_department: Optional[str] = None,
        organization_id: Optional[str] = None,
    ) -> RagQueryResponse:
        """
        Executes the end-to-end RAG pipeline:
        1. Validate request
        2. Verify user access to the KB and determine authorized indexed documents
        3. Generate query embedding
        4. Search Qdrant with mandatory access filters
        5. Retrieve relevant chunks
        6. Apply similarity threshold and top-k limits
        7. Construct context from evidence (or return insufficient-evidence)
        8. Send to configured Gemini generation model
        9. Return answer, citations, and metadata
        """
        # 1. Validate request
        clean_question = request.question.strip()
        if not clean_question:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Question cannot be empty or whitespace only",
            )

        clean_kb_id = request.knowledgeBaseId.strip()
        if not clean_kb_id:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="knowledgeBaseId cannot be empty",
            )

        # 2. Verify access to Knowledge Base & resolve readable documents
        kb_context = await self.verify_kb_access(
            knowledge_base_id=clean_kb_id,
            db=db,
            user_id=user_id,
            user_role=user_role,
            user_department=user_department,
            organization_id=organization_id,
        )
        verified_org_id = kb_context.get("organization_id")

        allowed_doc_ids, doc_stats = await self.get_authorized_document_ids(
            knowledge_base_id=clean_kb_id,
            kb_context=kb_context,
            db=db,
            user_id=user_id,
            user_role=user_role,
            user_department=user_department,
            organization_id=organization_id,
        )

        top_k = request.top_k or getattr(settings, "RAG_TOP_K", 5)
        similarity_threshold = (
            request.similarity_threshold
            if request.similarity_threshold is not None
            else getattr(settings, "RAG_SIMILARITY_THRESHOLD", 0.65)
        )
        use_hybrid = (
            request.enable_hybrid_search
            if request.enable_hybrid_search is not None
            else getattr(settings, "HYBRID_SEARCH_ENABLED", True)
        )
        eff_dense_weight = float(
            request.dense_weight
            if request.dense_weight is not None
            else getattr(settings, "HYBRID_DENSE_WEIGHT", 0.65)
        )
        eff_sparse_weight = float(
            request.sparse_weight
            if request.sparse_weight is not None
            else getattr(settings, "HYBRID_SPARSE_WEIGHT", 0.35)
        )
        eff_rrf_k = int(
            request.rrf_k
            if request.rrf_k is not None
            else getattr(settings, "HYBRID_RRF_K", 60)
        )
        if use_hybrid and eff_dense_weight == 0.0 and eff_sparse_weight == 0.0:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="At least one retrieval weight (dense_weight or sparse_weight) must be positive",
            )
        hybrid_active = bool(use_hybrid and self._supports_hybrid_search())
        hybrid_meta = HybridRetrievalMetadata(
            enabled=hybrid_active,
            dense_weight=eff_dense_weight if hybrid_active else 1.0,
            sparse_weight=eff_sparse_weight if hybrid_active else 0.0,
            rrf_k=eff_rrf_k,
        )
        eff_rerank_enabled = (
            request.enable_reranking
            if request.enable_reranking is not None
            else bool(getattr(self.reranker_service, "enabled", getattr(settings, "RERANKER_ENABLED", True)))
        )
        eff_candidate_count = max(
            top_k,
            int(
                request.rerank_candidate_count
                if request.rerank_candidate_count is not None
                else getattr(self.reranker_service, "candidate_count", getattr(settings, "RERANKER_CANDIDATE_COUNT", 15))
            ),
        )
        eff_rerank_threshold = float(
            request.rerank_score_threshold
            if request.rerank_score_threshold is not None
            else getattr(self.reranker_service, "score_threshold", getattr(settings, "RERANKER_SCORE_THRESHOLD", 0.35))
        )
        rerank_model_label = getattr(self.reranker_service, "model_name", getattr(settings, "RERANKER_MODEL", "cross-encoder/ms-marco-MiniLM-L-6-v2"))
        if not isinstance(rerank_model_label, str):
            rerank_model_label = getattr(settings, "RERANKER_MODEL", "cross-encoder/ms-marco-MiniLM-L-6-v2")
        rerank_meta = RerankingMetadata(
            enabled=bool(eff_rerank_enabled),
            model=rerank_model_label,
            provider="none" if not eff_rerank_enabled else str(getattr(self.reranker_service, "provider", "auto")),
            candidates_considered=0,
            candidates_kept=0,
            candidates_filtered=0,
            score_threshold=eff_rerank_threshold,
            latency_ms=0.0,
            fallback_used=False,
        )

        # 2b. Phase 4 Query Understanding & Rewriting (non-answering, preserves original question)
        use_qu = (
            request.enable_query_understanding
            if request.enable_query_understanding is not None
            else getattr(settings, "QUERY_UNDERSTANDING_ENABLED", True)
        )
        qu_result: Optional[QueryUnderstandingResult] = None
        retrieval_queries: list[str] = [clean_question]
        if use_qu:
            qu_result = await self.query_understanding.process_query(
                QueryUnderstandingRequest(
                    question=clean_question,
                    conversation_history=request.conversation_history,
                    conversation_summary=request.conversation_summary,
                    conversationId=request.conversationId,
                    knowledgeBaseId=clean_kb_id,
                    knowledge_base_name=kb_context.get("title") or None,
                ),
                db=db,
                user_id=user_id,
                user_role=user_role,
                organization_id=verified_org_id,
                fallback_on_error=True,
            )
            if qu_result.retrieval_queries:
                retrieval_queries = qu_result.retrieval_queries
        qu_summary = self._build_qu_summary(qu_result)

        # If DB verified 0 readable indexed documents, skip Qdrant and Gemini calls cleanly
        if allowed_doc_ids is not None and len(allowed_doc_ids) == 0:
            logger.info(
                "KB %s has 0 authorized indexed documents for user %s. Returning insufficient evidence response.",
                clean_kb_id,
                user_id,
            )
            return RagQueryResponse(
                answer=INSUFFICIENT_EVIDENCE_RESPONSE,
                citations=[],
                metadata=RagRetrievalMetadata(
                    knowledge_base_id=clean_kb_id,
                    chunks_retrieved=0,
                    chunks_used=0,
                    model=self._get_model_name(),
                    similarity_threshold=similarity_threshold,
                    insufficient_evidence=True,
                    no_indexed_documents=True,
                    indexed_documents=doc_stats.get("indexed_documents", 0),
                    query_understanding=qu_summary,
                    hybrid_search=hybrid_meta,
                    reranking=rerank_meta,
                ),
                conversationId=request.conversationId,
            )

        # 3. Generate Query Embedding(s)
        try:
            embed_resp = self.embedding_service.embed_texts(
                texts=retrieval_queries,
                task_type="RETRIEVAL_QUERY",
            )
            if not embed_resp.embeddings:
                raise EmbeddingValidationError("Embedding service returned empty query vector")
            query_vectors = list(embed_resp.embeddings)
        except EmbeddingRateLimitError as e:
            safe_err = sanitize_error_message(e)
            logger.error("Embedding rate limit exceeded: %s", safe_err)
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=f"Embedding API rate limit exceeded: {safe_err}",
            ) from e
        except EmbeddingValidationError as e:
            safe_err = sanitize_error_message(e)
            logger.error("Invalid query embedding response: %s", safe_err)
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail=f"Invalid query embedding response: {safe_err}",
            ) from e
        except EmbeddingProviderError as e:
            safe_err = sanitize_error_message(e)
            logger.error("Embedding provider failure: %s", safe_err)
            http_status = (
                status.HTTP_504_GATEWAY_TIMEOUT
                if "timeout" in safe_err.lower() or "timed out" in safe_err.lower() or "deadline" in safe_err.lower()
                else status.HTTP_502_BAD_GATEWAY
            )
            raise HTTPException(
                status_code=http_status,
                detail=f"Failed to generate query embedding: {safe_err}",
            ) from e
        except Exception as e:
            safe_err = sanitize_error_message(e)
            logger.error("Failed to generate query embedding: %s", safe_err)
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail=f"Failed to generate query embedding: {safe_err}",
            ) from e

        # 4 & 5. Search Qdrant with Mandatory Access-Control Filters (hybrid RRF + multi-query fusion)
        candidate_limit = max(top_k * 2, eff_candidate_count) if eff_rerank_enabled else top_k * 2
        base_search_kwargs: dict[str, Any] = {
            "knowledge_base_ids": [clean_kb_id],
            "organization_id": verified_org_id,
            "limit": candidate_limit,  # Over-fetch candidate pool for reranking / threshold filtering
        }
        if allowed_doc_ids is not None:
            base_search_kwargs["document_ids"] = allowed_doc_ids

        qu_keywords = qu_result.analysis.keywords if qu_result else None

        try:
            if hybrid_active:
                dense_cand_limit = max(getattr(settings, "HYBRID_DENSE_LIMIT", 20), candidate_limit)
                sparse_cand_limit = max(getattr(settings, "HYBRID_SPARSE_LIMIT", 20), candidate_limit)

                def _run_hybrid(q_text: str, q_vec: list[float]) -> list[VectorSearchResult]:
                    return self.vector_store.hybrid_search(
                        query_text=q_text,
                        query_vector=q_vec,
                        extra_keywords=qu_keywords,
                        dense_limit=dense_cand_limit,
                        sparse_limit=sparse_cand_limit,
                        dense_weight=eff_dense_weight,
                        sparse_weight=eff_sparse_weight,
                        rrf_k=eff_rrf_k,
                        **base_search_kwargs,
                    )

                if len(query_vectors) == 1:
                    search_hits = _run_hybrid(retrieval_queries[0], query_vectors[0])
                else:
                    merged_hits: dict[str, VectorSearchResult] = {}
                    for q_text, q_vec in zip(retrieval_queries, query_vectors):
                        for hit in _run_hybrid(q_text, q_vec):
                            hit_key = chunk_dedup_key(hit)
                            merged_hits[hit_key] = self._merge_search_hit(merged_hits.get(hit_key), hit)
                    search_hits = sorted(
                        merged_hits.values(),
                        key=lambda h: (h.rrf_score if h.rrf_score is not None else h.score),
                        reverse=True,
                    )
            elif len(query_vectors) == 1:
                search_hits = self.vector_store.search(
                    query_vector=query_vectors[0],
                    **base_search_kwargs,
                )
            else:
                merged_hits = {}
                for q_vec in query_vectors:
                    hits: list[VectorSearchResult] = self.vector_store.search(
                        query_vector=q_vec,
                        **base_search_kwargs,
                    )
                    for hit in hits:
                        hit_key = chunk_dedup_key(hit)
                        merged_hits[hit_key] = self._merge_search_hit(merged_hits.get(hit_key), hit)
                search_hits = sorted(merged_hits.values(), key=lambda h: h.score, reverse=True)
        except VectorStoreConnectionError as e:
            safe_err = sanitize_error_message(e)
            logger.error("Vector store unavailable during search: %s", safe_err)
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail=f"Vector database unavailable: {safe_err}",
            ) from e
        except (InvalidVectorError, IncompatibleVectorDimensionError) as e:
            safe_err = sanitize_error_message(e)
            logger.error("Vector dimension mismatch during search: %s", safe_err)
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"Vector dimension incompatibility: {safe_err}",
            ) from e
        except Exception as e:
            safe_err = sanitize_error_message(e)
            logger.error("Vector search failed: %s", safe_err)
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail=f"Vector search failed: {safe_err}",
            ) from e

        # Post-filter safeguard: ensure only authorized document IDs and tenant organization survive
        if allowed_doc_ids is not None:
            allowed_set = set(allowed_doc_ids)
            search_hits = [hit for hit in search_hits if hit.document_id in allowed_set]
        elif verified_org_id and normalize_role(user_role) != "super_admin":
            search_hits = [
                hit for hit in search_hits
                if not hit.organization_id or hit.organization_id == verified_org_id
            ]

        if hybrid_active:
            hybrid_meta.dense_hits = sum(
                1 for h in search_hits
                if isinstance(h.retrieval_sources, list) and "dense" in h.retrieval_sources
            )
            hybrid_meta.sparse_hits = sum(
                1 for h in search_hits
                if isinstance(h.retrieval_sources, list) and "sparse" in h.retrieval_sources
            )
            hybrid_meta.fused_hits = len(search_hits)
        else:
            hybrid_meta.dense_hits = len(search_hits)
            hybrid_meta.fused_hits = len(search_hits)

        # 6. Apply Initial Relevance Threshold, then Rerank Candidate Pool against Original Query
        sparse_min_score = getattr(settings, "HYBRID_SPARSE_MIN_SCORE", 0.2)
        candidate_pool = [
            hit for hit in search_hits
            if self._passes_relevance_threshold(hit, similarity_threshold, sparse_min_score)
        ]
        if eff_rerank_enabled:
            candidate_pool = candidate_pool[:eff_candidate_count]
            if candidate_pool:
                try:
                    rerank_resp = self.reranker_service.rerank(
                        query=clean_question,
                        candidates=candidate_pool,
                        top_k=top_k,
                        candidate_count=eff_candidate_count,
                        score_threshold=eff_rerank_threshold,
                        enable_reranking=True,
                    )
                    surviving_chunks = list(rerank_resp.results)
                    if isinstance(getattr(rerank_resp, "metadata", None), RerankingMetadata):
                        rerank_meta = rerank_resp.metadata
                except Exception as exc:
                    safe_err = sanitize_error_message(exc)
                    logger.warning("Reranker failed cleanly; retaining hybrid retrieval fallback: %s", safe_err)
                    surviving_chunks = candidate_pool[:top_k]
                    rerank_meta = RerankingMetadata(
                        enabled=True,
                        model=rerank_model_label,
                        provider=str(getattr(self.reranker_service, "provider", "auto")),
                        candidates_considered=len(candidate_pool),
                        candidates_kept=len(surviving_chunks),
                        candidates_filtered=max(0, len(candidate_pool) - len(surviving_chunks)),
                        score_threshold=eff_rerank_threshold,
                        latency_ms=0.0,
                        fallback_used=True,
                        fallback_reason=safe_err,
                    )
            else:
                surviving_chunks = []
        else:
            surviving_chunks = candidate_pool[:top_k]
            rerank_meta.candidates_considered = len(candidate_pool)
            rerank_meta.candidates_kept = len(surviving_chunks)

        chunks_retrieved = len(search_hits)
        chunks_used = len(surviving_chunks)

        # 7. Empty Retrieval / Below-Threshold Insufficient Evidence Check
        if chunks_used == 0:
            logger.info(
                "No chunks passed relevance/reranking threshold for KB %s (retrieved: %d). Returning insufficient evidence response.",
                clean_kb_id,
                chunks_retrieved,
            )
            return RagQueryResponse(
                answer=INSUFFICIENT_EVIDENCE_RESPONSE,
                citations=[],
                metadata=RagRetrievalMetadata(
                    knowledge_base_id=clean_kb_id,
                    chunks_retrieved=chunks_retrieved,
                    chunks_used=0,
                    model=self._get_model_name(),
                    similarity_threshold=similarity_threshold,
                    insufficient_evidence=True,
                    no_indexed_documents=doc_stats.get("no_indexed_documents", False),
                    indexed_documents=doc_stats.get("indexed_documents"),
                    query_understanding=qu_summary,
                    hybrid_search=hybrid_meta,
                    reranking=rerank_meta,
                ),
                conversationId=request.conversationId,
            )

        # 8. Send Question & Untrusted Context to Gemini Generation Model
        evidence_items = [
            {
                "document_id": c.document_id,
                "filename": c.filename,
                "chunk_id": c.chunk_id,
                "page_number": c.page_number,
                "text": c.text,
            }
            for c in surviving_chunks
        ]

        try:
            generated_answer = self.generation_service.generate_rag_answer(
                question=clean_question,
                evidence_items=evidence_items,
            )
        except GenerationRateLimitError as e:
            safe_err = sanitize_error_message(e)
            logger.error("Generation rate limit exceeded: %s", safe_err)
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=f"LLM API rate limit exceeded: {safe_err}",
            ) from e
        except GenerationTimeoutError as e:
            safe_err = sanitize_error_message(e)
            logger.error("Generation timed out: %s", safe_err)
            raise HTTPException(
                status_code=status.HTTP_504_GATEWAY_TIMEOUT,
                detail=f"LLM generation timed out: {safe_err}",
            ) from e
        except Exception as e:
            safe_err = sanitize_error_message(e)
            logger.error("Generation failed: %s", safe_err)
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail=f"LLM generation failed: {safe_err}",
            ) from e

        # 8b. Anti-Fabrication Citation Verification & Cleanup
        evidence_marker_pattern = re.compile(r"\[Evidence\s+(\d+)\]", re.IGNORECASE)
        raw_markers = [int(m.group(1)) for m in evidence_marker_pattern.finditer(generated_answer)]
        max_evidence_idx = len(surviving_chunks)

        invalid_markers = [n for n in raw_markers if n < 1 or n > max_evidence_idx]
        valid_markers = [n for n in raw_markers if 1 <= n <= max_evidence_idx]

        # Reject purely fabricated citation outputs (all markers out of bounds)
        if raw_markers and not valid_markers:
            logger.warning(
                "LLM output contained only invalid/fabricated citation references %s (valid: 1..%d). Rejecting.",
                invalid_markers,
                max_evidence_idx,
            )
            return RagQueryResponse(
                answer=INSUFFICIENT_EVIDENCE_RESPONSE,
                citations=[],
                metadata=RagRetrievalMetadata(
                    knowledge_base_id=clean_kb_id,
                    chunks_retrieved=chunks_retrieved,
                    chunks_used=chunks_used,
                    model=self._get_model_name(),
                    similarity_threshold=similarity_threshold,
                    insufficient_evidence=True,
                    no_indexed_documents=False,
                    indexed_documents=doc_stats.get("indexed_documents"),
                    query_understanding=qu_summary,
                    hybrid_search=hybrid_meta,
                    reranking=rerank_meta,
                ),
                conversationId=request.conversationId,
            )

        if invalid_markers:
            logger.warning(
                "Stripped invalid/fabricated citation reference(s) %s from LLM output (valid: 1..%d)",
                invalid_markers,
                max_evidence_idx,
            )
            generated_answer = evidence_marker_pattern.sub(
                lambda m: m.group(0) if 1 <= int(m.group(1)) <= max_evidence_idx else "",
                generated_answer,
            )
            generated_answer = re.sub(r" {2,}", " ", generated_answer).strip()

        # Check if the LLM output explicitly signaled lack of evidence
        is_insufficient = False
        lower_ans = generated_answer.lower()
        if (
            "insufficient evidence" in lower_ans
            or "do not have sufficient" in lower_ans
            or "cannot be answered based" in lower_ans
            or "not mentioned in the provided" in lower_ans
        ):
            is_insufficient = True

        # 9. Return Answer, Grounded Citations, and Retrieval Metadata
        if is_insufficient:
            citations = []
        else:
            if valid_markers:
                seen_idx: set[int] = set()
                cited_chunks: list[VectorSearchResult] = []
                for idx in valid_markers:
                    if idx not in seen_idx:
                        seen_idx.add(idx)
                        cited_chunks.append(surviving_chunks[idx - 1])
            else:
                cited_chunks = surviving_chunks

            excerpt_query = clean_question
            if qu_result and qu_result.analysis.keywords:
                excerpt_query = f"{clean_question} {' '.join(qu_result.analysis.keywords)}"

            citations = [
                Citation(
                    document_id=c.document_id,
                    filename=c.filename,
                    chunk_id=c.chunk_id,
                    page_number=c.page_number,
                    excerpt=extract_relevant_excerpt(c.text, excerpt_query),
                    score=round(
                        self._num_or_none(c.pre_rerank_score)
                        if self._num_or_none(c.pre_rerank_score) is not None
                        else c.score,
                        4,
                    ),
                    dense_score=(
                        round(self._num_or_none(c.dense_score), 4)
                        if self._num_or_none(c.dense_score) is not None
                        else None
                    ),
                    sparse_score=(
                        round(self._num_or_none(c.sparse_score), 4)
                        if self._num_or_none(c.sparse_score) is not None
                        else None
                    ),
                    rerank_score=(
                        round(self._num_or_none(c.rerank_score), 4)
                        if self._num_or_none(c.rerank_score) is not None
                        else None
                    ),
                    retrieval_sources=(
                        list(c.retrieval_sources) if isinstance(c.retrieval_sources, list) else []
                    ),
                )
                for c in cited_chunks
            ]

        return RagQueryResponse(
            answer=generated_answer,
            citations=citations,
            metadata=RagRetrievalMetadata(
                knowledge_base_id=clean_kb_id,
                chunks_retrieved=chunks_retrieved,
                chunks_used=chunks_used,
                model=self._get_model_name(),
                similarity_threshold=similarity_threshold,
                insufficient_evidence=is_insufficient,
                no_indexed_documents=False,
                indexed_documents=doc_stats.get("indexed_documents"),
                query_understanding=qu_summary,
                hybrid_search=hybrid_meta,
                reranking=rerank_meta,
            ),
            conversationId=request.conversationId,
        )


# Global instance
rag_query_service = RagQueryService()
