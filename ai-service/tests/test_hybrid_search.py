from unittest.mock import AsyncMock, MagicMock, patch
import pytest
from fastapi.testclient import TestClient
from qdrant_client import QdrantClient, models

from main import app
from app.core.config import settings
from app.core.security import sign_user_context_token
from app.models.embedding import EmbeddedChunk
from app.models.query_understanding import QueryIntent
from app.models.rag import RagQueryRequest
from app.prompts.rag_prompts import INSUFFICIENT_EVIDENCE_RESPONSE
from app.services.hybrid_search import (
    BM25Scorer,
    BM25SparseEncoder,
    tokenize_for_bm25,
    weighted_reciprocal_rank_fusion,
)
from app.services.rag_query_service import RagQueryService
from app.services.vector_store import VectorSearchResult, VectorStoreService


def _make_chunk(
    text: str,
    embedding: list[float],
    chunk_id: str,
    chunk_index: int = 0,
    page_number: int = 1,
) -> EmbeddedChunk:
    return EmbeddedChunk(
        chunk_id=chunk_id,
        chunk_index=chunk_index,
        text=text,
        token_count=max(1, len(text.split())),
        char_count=len(text),
        start_char=0,
        end_char=len(text),
        page_number=page_number,
        embedding=embedding,
        dimension=len(embedding),
        model="text-embedding-004",
        content_hash=f"hash_{chunk_id}_{chunk_index}",
        metadata={"text": text},
    )


def _make_hit(
    point_id: str,
    doc_id: str,
    score: float,
    text: str = "Sample policy text.",
    kb_id: str = "kb_1",
    org_id: str = "org_alpha",
    department: str = "engineering",
    chunk_id: str = "c_0",
    chunk_index: int = 0,
    filename: str | None = None,
    page_number: int = 1,
) -> VectorSearchResult:
    return VectorSearchResult(
        point_id=point_id,
        score=score,
        document_id=doc_id,
        knowledge_base_id=kb_id,
        organization_id=org_id,
        department=department,
        chunk_id=chunk_id,
        chunk_index=chunk_index,
        filename=filename or f"{doc_id}.pdf",
        page_number=page_number,
        text=text,
    )


def _seed_hybrid_qdrant(dim: int = 4) -> VectorStoreService:
    vs = VectorStoreService(
        url=":memory:",
        collection_name="test_hybrid_kb",
        dimension=dim,
        distance="Cosine",
    )
    # 1. Semantic-heavy doc: matches axis 0 strongly [1, 0, 0, 0], zero keyword "ERR-5042"
    vs.upsert_chunks(
        chunks=[
            _make_chunk(
                text="Annual paid time off and parental leave benefits for full-time employees.",
                embedding=[1.0, 0.0, 0.0, 0.0],
                chunk_id="c_sem",
                chunk_index=0,
                page_number=2,
            )
        ],
        document_id="doc_semantic",
        knowledge_base_id="kb_alpha",
        organization_id="org_alpha",
        department="hr",
        filename="benefits_guide.pdf",
    )
    # 2. Keyword-heavy doc: orthogonal vector [0, 1, 0, 0], exact technical code ERR-5042
    vs.upsert_chunks(
        chunks=[
            _make_chunk(
                text="Error code ERR-5042 indicates OAuth token signature mismatch after JWKS key rotation.",
                embedding=[0.0, 1.0, 0.0, 0.0],
                chunk_id="c_kw",
                chunk_index=0,
                page_number=4,
            )
        ],
        document_id="doc_keyword",
        knowledge_base_id="kb_alpha",
        organization_id="org_alpha",
        department="engineering",
        filename="auth_runbook.md",
    )
    # 3. Dual match doc: high semantic match [0.95, 0.2, 0, 0] AND exact keyword ERR-5042 / rotation
    vs.upsert_chunks(
        chunks=[
            _make_chunk(
                text="Troubleshooting ERR-5042 during automated authentication signing key rotation.",
                embedding=[0.95, 0.2, 0.0, 0.0],
                chunk_id="c_both",
                chunk_index=0,
                page_number=7,
            )
        ],
        document_id="doc_both",
        knowledge_base_id="kb_alpha",
        organization_id="org_alpha",
        department="engineering",
        filename="security_ops.pdf",
    )
    # 4. Unauthorized cross-org and restricted docs that match BOTH channels strongly
    vs.upsert_chunks(
        chunks=[
            _make_chunk(
                text="CONFIDENTIAL org_beta ERR-5042 root credentials and rotation override.",
                embedding=[1.0, 0.0, 0.0, 0.0],
                chunk_id="c_other_org",
                chunk_index=0,
            )
        ],
        document_id="doc_other_org",
        knowledge_base_id="kb_alpha",
        organization_id="org_beta",
        department="engineering",
        filename="beta_secret.pdf",
    )
    vs.upsert_chunks(
        chunks=[
            _make_chunk(
                text="RESTRICTED finance salary ledger with ERR-5042 audit note.",
                embedding=[1.0, 0.0, 0.0, 0.0],
                chunk_id="c_restricted",
                chunk_index=0,
            )
        ],
        document_id="doc_restricted",
        knowledge_base_id="kb_alpha",
        organization_id="org_alpha",
        department="finance",
        filename="exec_comp.pdf",
    )
    vs.upsert_chunks(
        chunks=[
            _make_chunk(
                text="Other KB secret containing ERR-5042.",
                embedding=[1.0, 0.0, 0.0, 0.0],
                chunk_id="c_other_kb",
                chunk_index=0,
            )
        ],
        document_id="doc_other_kb",
        knowledge_base_id="kb_secret",
        organization_id="org_alpha",
        department="engineering",
        filename="kb_secret.pdf",
    )
    return vs


# -----------------------------------------------------------------------------
# 1. Unit Tests: Sparse Tokenizer, Encoder, BM25 Scorer, and RRF Fusion
# -----------------------------------------------------------------------------

def test_tokenizer_preserves_compound_identifiers_and_filters_stopwords():
    tokens = tokenize_for_bm25("What is the resolution for ERR-5042 and ISO_27001?")
    assert "err-5042" in tokens
    assert "err" in tokens
    assert "5042" in tokens
    assert "iso_27001" in tokens
    assert "the" not in tokens
    assert "for" not in tokens


def test_sparse_encoder_is_deterministic_and_handles_empty_input():
    enc = BM25SparseEncoder()
    v1 = enc.encode_document("ERR-5042 JWKS key rotation")
    v2 = enc.encode_document("ERR-5042 JWKS key rotation")
    assert v1.indices == v2.indices
    assert v1.values == v2.values
    assert len(v1.indices) > 0
    assert v1.indices == sorted(set(v1.indices))

    empty_doc = enc.encode_document("   \n\t  ")
    empty_query = enc.encode_query("")
    assert empty_doc.indices == []
    assert empty_query.indices == []


def test_weighted_rrf_combines_channels_boosts_overlap_and_deduplicates():
    # Overlapping chunk appears in BOTH dense (rank 2) and sparse (rank 1)
    # Semantic-only appears in dense rank 1 (score 0.92)
    # Keyword-only appears in sparse rank 2 (score 4.1)
    # Duplicate of doc_sem with lower score inside dense channel must NOT be double-counted
    dense_hits = [
        _make_hit("pt_sem_1", "doc_sem", score=0.92, chunk_id="c0", filename="sem.pdf", page_number=1),
        _make_hit("pt_both", "doc_both", score=0.81, chunk_id="c0", filename="both.pdf", page_number=5),
        _make_hit("pt_sem_dup", "doc_sem", score=0.40, chunk_id="c0"),
    ]
    sparse_hits = [
        _make_hit("pt_both", "doc_both", score=6.4, chunk_id="c0", filename="both.pdf", page_number=5),
        _make_hit("pt_kw", "doc_kw", score=4.1, chunk_id="c0", filename="kw.pdf", page_number=9),
    ]

    fused = weighted_reciprocal_rank_fusion(
        dense_hits=dense_hits,
        sparse_hits=sparse_hits,
        dense_weight=0.65,
        sparse_weight=0.35,
        rrf_k=60,
        limit=10,
    )

    assert len(fused) == 3  # Duplicates cleanly collapsed
    doc_order = [r.document_id for r in fused]
    assert doc_order[0] == "doc_both"  # Found by both channels ranks highest

    both_res = fused[0]
    assert set(both_res.retrieval_sources) == {"dense", "sparse"}
    assert both_res.dense_score == pytest.approx(0.81)
    assert both_res.sparse_score == pytest.approx(6.4)
    expected_raw_rrf = (0.65 / (60 + 2)) + (0.35 / (60 + 1))
    assert both_res.rrf_score == pytest.approx(expected_raw_rrf, rel=1e-5)
    assert both_res.filename == "both.pdf"
    assert both_res.page_number == 5


def test_weighted_rrf_respects_configurable_weights_and_single_empty_channel():
    dense_only = [_make_hit("pt_a", "doc_a", score=0.90, chunk_id="c0")]
    sparse_only = [_make_hit("pt_b", "doc_b", score=5.0, chunk_id="c0")]

    dense_favored = weighted_reciprocal_rank_fusion(
        dense_only, sparse_only, dense_weight=0.8, sparse_weight=0.2, rrf_k=60
    )
    assert dense_favored[0].document_id == "doc_a"

    sparse_favored = weighted_reciprocal_rank_fusion(
        dense_only, sparse_only, dense_weight=0.2, sparse_weight=0.8, rrf_k=60
    )
    assert sparse_favored[0].document_id == "doc_b"

    # One channel empty
    only_dense_out = weighted_reciprocal_rank_fusion(dense_only, [])
    assert [r.document_id for r in only_dense_out] == ["doc_a"]
    assert only_dense_out[0].retrieval_sources == ["dense"]

    only_sparse_out = weighted_reciprocal_rank_fusion([], sparse_only)
    assert [r.document_id for r in only_sparse_out] == ["doc_b"]
    assert only_sparse_out[0].retrieval_sources == ["sparse"]

    # Both empty
    assert weighted_reciprocal_rank_fusion([], []) == []


# -----------------------------------------------------------------------------
# 2. Integration Tests: Real In-Memory Qdrant Dense + Sparse IDF Hybrid Search
# -----------------------------------------------------------------------------

def test_qdrant_hybrid_retrieves_semantic_only_keyword_only_and_dual_matches():
    vs = _seed_hybrid_qdrant(dim=4)
    assert vs._collection_supports_sparse() is True

    # Query vector aligned near axis 0 ([0.98, 0.05, 0, 0]) + exact keyword "ERR-5042 rotation"
    # With dense_limit=2 (only doc_semantic & doc_both fit in dense top-2) and sparse_limit=5,
    # doc_keyword (orthogonal vector [0, 1, 0, 0]) is retrieved strictly via sparse BM25!
    results = vs.hybrid_search(
        query_text="Why does ERR-5042 happen during rotation?",
        query_vector=[0.98, 0.05, 0.0, 0.0],
        organization_id="org_alpha",
        knowledge_base_ids=["kb_alpha"],
        document_ids=["doc_semantic", "doc_keyword", "doc_both"],
        dense_limit=2,
        sparse_limit=5,
        dense_weight=0.65,
        sparse_weight=0.35,
        rrf_k=60,
        limit=5,
    )

    doc_ids = [r.document_id for r in results]
    assert set(doc_ids) == {"doc_both", "doc_semantic", "doc_keyword"}
    # Dual match ranks first
    assert doc_ids[0] == "doc_both"
    assert set(results[0].retrieval_sources) == {"dense", "sparse"}
    assert results[0].dense_score is not None and results[0].dense_score > 0.9
    assert results[0].sparse_score is not None and results[0].sparse_score > 0.2

    by_doc = {r.document_id: r for r in results}
    # Semantic-only match (zero keyword overlap) still retrieved via dense channel
    assert "dense" in by_doc["doc_semantic"].retrieval_sources
    assert by_doc["doc_semantic"].sparse_score is None
    assert by_doc["doc_semantic"].filename == "benefits_guide.pdf"
    assert by_doc["doc_semantic"].page_number == 2

    # Keyword-only match (near-zero dense similarity ~0.05) still retrieved via sparse BM25!
    assert by_doc["doc_keyword"].retrieval_sources == ["sparse"]
    assert by_doc["doc_keyword"].sparse_score is not None and by_doc["doc_keyword"].sparse_score > 0.5
    assert by_doc["doc_keyword"].filename == "auth_runbook.md"
    assert by_doc["doc_keyword"].page_number == 4


def test_qdrant_hybrid_enforces_mandatory_filters_before_retrieval():
    vs = _seed_hybrid_qdrant(dim=4)

    # Even though org_beta, kb_secret, and finance doc_restricted match BOTH dense ([1,0,0,0]) and ERR-5042:
    # 1. Organization + KB filter excludes org_beta and kb_secret
    eng_results = vs.hybrid_search(
        query_text="ERR-5042 credentials rotation",
        query_vector=[1.0, 0.0, 0.0, 0.0],
        organization_id="org_alpha",
        knowledge_base_ids=["kb_alpha"],
        department="engineering",
        limit=10,
    )
    eng_doc_ids = {r.document_id for r in eng_results}
    assert "doc_other_org" not in eng_doc_ids
    assert "doc_other_kb" not in eng_doc_ids
    assert "doc_restricted" not in eng_doc_ids  # finance dept excluded
    assert "doc_semantic" not in eng_doc_ids    # hr dept excluded
    assert eng_doc_ids == {"doc_both", "doc_keyword"}

    # 2. Sparse-only search ALSO enforces organization, department, KB, and document boundaries
    sparse_only = vs.sparse_search(
        query_text="ERR-5042",
        organization_id="org_alpha",
        knowledge_base_ids=["kb_alpha"],
        document_ids=["doc_keyword"],
        limit=10,
    )
    assert [r.document_id for r in sparse_only] == ["doc_keyword"]

    # 3. Empty authorized targets return [] immediately without leakage
    assert vs.hybrid_search("ERR-5042", [1.0, 0.0, 0.0, 0.0], knowledge_base_ids=[]) == []
    assert vs.hybrid_search("ERR-5042", [1.0, 0.0, 0.0, 0.0], document_ids=[]) == []
    assert vs.sparse_search("ERR-5042", knowledge_base_ids=[]) == []


def test_qdrant_hybrid_handles_empty_keyword_and_respects_top_k():
    vs = _seed_hybrid_qdrant(dim=4)

    # Query with no matching keywords in index -> sparse returns empty, dense still succeeds cleanly
    results = vs.hybrid_search(
        query_text="xylophonequantumunmatchedterm",
        query_vector=[1.0, 0.0, 0.0, 0.0],
        organization_id="org_alpha",
        knowledge_base_ids=["kb_alpha"],
        document_ids=["doc_semantic", "doc_both", "doc_keyword"],
        limit=2,
    )
    assert len(results) == 2
    assert results[0].document_id == "doc_semantic"
    assert results[0].retrieval_sources == ["dense"]

    # Query matching neither dense (negative vector) nor keywords -> empty sparse; low/negative dense
    no_kw = vs.sparse_search(
        query_text="xylophonequantumunmatchedterm",
        organization_id="org_alpha",
        knowledge_base_ids=["kb_alpha"],
    )
    assert no_kw == []


def test_legacy_single_vector_collection_falls_back_to_filtered_bm25_scorer():
    client = QdrantClient(location=":memory:")
    client.create_collection(
        collection_name="legacy_phase3",
        vectors_config=models.VectorParams(size=4, distance=models.Distance.COSINE),
    )
    client.upsert(
        collection_name="legacy_phase3",
        points=[
            models.PointStruct(
                id=1,
                vector=[0.0, 1.0, 0.0, 0.0],
                payload={
                    "document_id": "doc_leg_allowed",
                    "knowledge_base_id": "kb_1",
                    "organization_id": "org_1",
                    "department": "engineering",
                    "chunk_id": "c1",
                    "text": "Runbook for LegacyToken-99 timeout mitigation.",
                },
            ),
            models.PointStruct(
                id=2,
                vector=[1.0, 0.0, 0.0, 0.0],
                payload={
                    "document_id": "doc_leg_other_org",
                    "knowledge_base_id": "kb_1",
                    "organization_id": "org_2",
                    "department": "engineering",
                    "chunk_id": "c1",
                    "text": "LegacyToken-99 secret in another tenant.",
                },
            ),
        ],
    )

    vs = VectorStoreService(
        url=":memory:",
        collection_name="legacy_phase3",
        dimension=4,
        client=client,
    )
    hits = vs.hybrid_search(
        query_text="LegacyToken-99 timeout",
        query_vector=[1.0, 0.0, 0.0, 0.0],
        organization_id="org_1",
        knowledge_base_ids=["kb_1"],
        limit=5,
    )
    assert vs._has_sparse_index is False
    assert [h.document_id for h in hits] == ["doc_leg_allowed"]
    assert "sparse" in hits[0].retrieval_sources


# -----------------------------------------------------------------------------
# 3. End-to-End Integration: RagQueryService + FastAPI Endpoint Compatibility
# -----------------------------------------------------------------------------

@pytest.mark.anyio
async def test_rag_query_service_keyword_only_match_and_multi_query_dedup():
    vs = _seed_hybrid_qdrant(dim=4)

    # Simulate Phase 4 query understanding returning 2 queries hitting the same keyword doc
    mock_embed = MagicMock()
    mock_embed.embed_texts.return_value = MagicMock(
        embeddings=[[1.0, 0.0, 0.0, 0.0], [1.0, 0.0, 0.0, 0.0]]
    )

    mock_llm = MagicMock()
    mock_llm.model_name = "gemini-2.5-flash"
    mock_llm.generate_rag_answer.return_value = (
        "ERR-5042 is triggered by JWKS key rotation token mismatch [Evidence 1] "
        "and documented in the auth runbook [Evidence 2]."
    )

    mock_kb = {
        "_id": "kb_alpha",
        "owner": "user_admin",
        "visibility": "department",
        "department": "engineering",
        "organization": "org_alpha",
        "status": "active",
    }
    mock_docs = [
        {"_id": "doc_both", "uploadedBy": "user_admin", "visibility": "department", "department": "engineering", "indexingStatus": "indexed"},
        {"_id": "doc_keyword", "uploadedBy": "user_admin", "visibility": "department", "department": "engineering", "indexingStatus": "indexed"},
        {"_id": "doc_restricted", "uploadedBy": "user_admin", "visibility": "restricted", "department": "finance", "indexingStatus": "indexed"},
    ]
    mock_cursor = MagicMock()
    mock_cursor.to_list = AsyncMock(return_value=mock_docs)
    mock_db = {
        "knowledgebases": MagicMock(find_one=AsyncMock(return_value=mock_kb)),
        "documents": MagicMock(find=MagicMock(return_value=mock_cursor)),
    }

    mock_qu = MagicMock()
    mock_qu_res = MagicMock()
    mock_qu_res.original_question = "Why does ERR-5042 happen during rotation?"
    mock_qu_res.retrieval_queries = [
        "Why does ERR-5042 happen during rotation?",
        "ERR-5042 OAuth JWKS key rotation",
    ]
    mock_qu_res.analysis = MagicMock(
        intent=QueryIntent.FACTUAL_LOOKUP,
        keywords=["ERR-5042", "rotation"],
        entities=["ERR-5042"],
        is_ambiguous=False,
        clarification_needed=False,
        suggested_clarifications=[],
        is_multi_part=False,
        is_follow_up=False,
    )
    mock_qu_res.rewrite = MagicMock(
        was_rewritten=True,
        rewrite_strategy="expanded",
        primary_retrieval_query="Why does ERR-5042 happen during rotation?",
        alternative_queries=["ERR-5042 OAuth JWKS key rotation"],
        sub_queries=[],
    )
    mock_qu_res.used_conversation_context = False
    mock_qu_res.fallback_used = False
    mock_qu.process_query = AsyncMock(return_value=mock_qu_res)

    rag = RagQueryService(
        vector_store=vs,
        embedding_service=mock_embed,
        generation_service=mock_llm,
        query_understanding=mock_qu,
    )

    resp = await rag.execute_query(
        request=RagQueryRequest(
            question="Why does ERR-5042 happen during rotation?",
            knowledgeBaseId="kb_alpha",
            top_k=5,
            similarity_threshold=0.70,
        ),
        db=mock_db,
        user_id="user_eng",
        user_role="user",
        user_department="engineering",
        organization_id="org_alpha",
    )

    assert resp.metadata.insufficient_evidence is False
    assert resp.metadata.hybrid_search is not None
    assert resp.metadata.hybrid_search.enabled is True
    assert resp.metadata.hybrid_search.dense_hits >= 1
    assert resp.metadata.hybrid_search.sparse_hits >= 2

    cited_doc_ids = [c.document_id for c in resp.citations]
    # No duplicates across multi-query; both doc_both and keyword-only doc_keyword survive!;
    # doc_restricted never enters Qdrant retrieval.
    assert len(cited_doc_ids) == len(set(cited_doc_ids))
    assert "doc_both" in cited_doc_ids
    assert "doc_keyword" in cited_doc_ids
    assert "doc_restricted" not in cited_doc_ids

    kw_citation = next(c for c in resp.citations if c.document_id == "doc_keyword")
    assert "sparse" in kw_citation.retrieval_sources
    # Orthogonal vector [0, 1, 0, 0] vs query [1, 0, 0, 0] yields dense_score=0.0 < similarity_threshold=0.70,
    # proving doc_keyword survived strictly via its BM25 sparse score!
    assert (kw_citation.dense_score or 0.0) < 0.70
    assert kw_citation.sparse_score is not None and kw_citation.sparse_score > 0.2


@pytest.mark.anyio
async def test_rag_query_service_empty_and_legacy_dense_toggle():
    vs = _seed_hybrid_qdrant(dim=4)

    mock_embed = MagicMock()
    # Negative vector [-1, 0, 0, 0] -> orthogonal/negative cosine vs all seeded docs
    mock_embed.embed_texts.return_value = MagicMock(embeddings=[[-1.0, 0.0, 0.0, 0.0]])
    mock_llm = MagicMock()
    mock_llm.model_name = "gemini-2.5-flash"

    mock_kb = {
        "_id": "kb_alpha",
        "owner": "user_admin",
        "visibility": "organization",
        "organization": "org_alpha",
        "status": "active",
    }
    mock_docs = [
        {"_id": "doc_semantic", "uploadedBy": "user_admin", "visibility": "public", "indexingStatus": "indexed"},
        {"_id": "doc_keyword", "uploadedBy": "user_admin", "visibility": "public", "indexingStatus": "indexed"},
    ]
    mock_cursor = MagicMock()
    mock_cursor.to_list = AsyncMock(return_value=mock_docs)
    mock_db = {
        "knowledgebases": MagicMock(find_one=AsyncMock(return_value=mock_kb)),
        "documents": MagicMock(find=MagicMock(return_value=mock_cursor)),
    }

    rag = RagQueryService(vector_store=vs, embedding_service=mock_embed, generation_service=mock_llm)

    # Completely irrelevant question -> dense below threshold AND sparse empty -> insufficient evidence
    empty_resp = await rag.execute_query(
        request=RagQueryRequest(
            question="completelyunmatchedterm999",
            knowledgeBaseId="kb_alpha",
            enable_query_understanding=False,
        ),
        db=mock_db,
        user_id="user_admin",
        user_role="admin",
        organization_id="org_alpha",
    )
    assert empty_resp.answer == INSUFFICIENT_EVIDENCE_RESPONSE
    assert empty_resp.metadata.insufficient_evidence is True
    assert empty_resp.citations == []
    mock_llm.generate_rag_answer.assert_not_called()

    # Disabling hybrid search omits sparse keyword retrieval (doc_keyword alone should NOT be returned!)
    mock_embed.embed_texts.return_value = MagicMock(embeddings=[[1.0, 0.0, 0.0, 0.0]])
    mock_llm.generate_rag_answer.return_value = "Parental leave benefits apply [Evidence 1]."
    dense_only_resp = await rag.execute_query(
        request=RagQueryRequest(
            question="ERR-5042 vacation",
            knowledgeBaseId="kb_alpha",
            enable_query_understanding=False,
            enable_hybrid_search=False,
        ),
        db=mock_db,
        user_id="user_admin",
        user_role="admin",
        organization_id="org_alpha",
    )
    assert dense_only_resp.metadata.hybrid_search is not None
    assert dense_only_resp.metadata.hybrid_search.enabled is False
    assert [c.document_id for c in dense_only_resp.citations] == ["doc_semantic"]


def test_post_api_rag_query_backward_compatibility_with_fastapi_client():
    vs = _seed_hybrid_qdrant(dim=4)
    mock_embed = MagicMock()
    mock_embed.embed_texts.return_value = MagicMock(embeddings=[[0.98, 0.05, 0.0, 0.0]])
    mock_llm = MagicMock()
    mock_llm.model_name = "gemini-2.5-flash"
    mock_llm.generate_rag_answer.return_value = "ERR-5042 relates to signing key rotation [Evidence 1]."

    original_vs = None
    with patch("app.services.rag_query_service.rag_query_service.vector_store", vs), \
         patch("app.services.rag_query_service.rag_query_service.embedding_service", mock_embed), \
         patch("app.services.rag_query_service.rag_query_service.generation_service", mock_llm):
        token = sign_user_context_token(
            user_id="user_api_1",
            role="user",
            department="engineering",
            organization_id="org_alpha",
        )
        client = TestClient(app)
        # Legacy minimal payload without any Phase 4 hybrid fields still works seamlessly
        response = client.post(
            "/api/rag/query",
            json={
                "question": "What triggers ERR-5042 rotation?",
                "knowledgeBaseId": "kb_alpha",
                "enable_query_understanding": False,
            },
            headers={
                "x-api-key": settings.SERVICE_API_KEY,
                "x-user-context-token": token,
            },
        )
        assert response.status_code == 200
        body = response.json()
        assert "ERR-5042" in body["answer"]
        assert body["metadata"]["hybrid_search"]["enabled"] is True
        assert len(body["citations"]) >= 1

        # Reject zero/zero weights via request validation
        bad_resp = client.post(
            "/api/rag/query",
            json={
                "question": "Test weights",
                "knowledgeBaseId": "kb_alpha",
                "dense_weight": 0.0,
                "sparse_weight": 0.0,
            },
            headers={
                "x-api-key": settings.SERVICE_API_KEY,
                "x-user-context-token": token,
            },
        )
        assert bad_resp.status_code == 422


def test_qdrant_hybrid_weight_tuning_and_reindex_lifecycle():
    vs = _seed_hybrid_qdrant(dim=4)

    # Comparing purely semantic-only vs keyword-only documents when weights flip
    dense_favored = vs.hybrid_search(
        query_text="Why does ERR-5042 happen?",
        query_vector=[1.0, 0.0, 0.0, 0.0],
        organization_id="org_alpha",
        knowledge_base_ids=["kb_alpha"],
        document_ids=["doc_semantic", "doc_keyword"],
        dense_limit=1,  # Only doc_semantic returned by dense
        sparse_limit=1,  # Only doc_keyword returned by sparse
        dense_weight=0.85,
        sparse_weight=0.15,
        limit=2,
    )
    assert [r.document_id for r in dense_favored] == ["doc_semantic", "doc_keyword"]

    sparse_favored = vs.hybrid_search(
        query_text="Why does ERR-5042 happen?",
        query_vector=[1.0, 0.0, 0.0, 0.0],
        organization_id="org_alpha",
        knowledge_base_ids=["kb_alpha"],
        document_ids=["doc_semantic", "doc_keyword"],
        dense_limit=1,
        sparse_limit=1,
        dense_weight=0.15,
        sparse_weight=0.85,
        limit=2,
    )
    assert [r.document_id for r in sparse_favored] == ["doc_keyword", "doc_semantic"]

    # Re-indexing doc_keyword removes old terms (ERR-5042, OAuth, JWKS) and indexes BillingLedger-9999
    vs.reindex_document(
        document_id="doc_keyword",
        chunks=[
            _make_chunk(
                text="Updated resolution for BillingLedger-9999 invoice reconciliation.",
                embedding=[0.0, 1.0, 0.0, 0.0],
                chunk_id="c_kw_v2",
                chunk_index=0,
            )
        ],
        knowledge_base_id="kb_alpha",
        organization_id="org_alpha",
        department="engineering",
        filename="auth_runbook.md",
    )
    old_hits = vs.sparse_search(
        query_text="ERR-5042 JWKS",
        organization_id="org_alpha",
        knowledge_base_ids=["kb_alpha"],
        document_ids=["doc_keyword"],
    )
    assert old_hits == []
    new_hits = vs.sparse_search(
        query_text="BillingLedger-9999",
        organization_id="org_alpha",
        knowledge_base_ids=["kb_alpha"],
        document_ids=["doc_keyword"],
    )
    assert [r.document_id for r in new_hits] == ["doc_keyword"]

    # Deletion cleans up both dense and sparse vectors
    vs.delete_by_document("doc_keyword")
    assert (
        vs.sparse_search(
            query_text="BillingLedger-9999",
            organization_id="org_alpha",
            knowledge_base_ids=["kb_alpha"],
            document_ids=["doc_keyword"],
        )
        == []
    )
