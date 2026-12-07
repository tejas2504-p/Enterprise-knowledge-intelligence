import json
import logging
import time
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
from fastapi.testclient import TestClient

from main import app
from app.core.config import settings
from app.core.security import sign_user_context_token
from app.models.query_understanding import QueryIntent
from app.models.rag import RagQueryRequest
from app.models.vector_store import VectorSearchResult
from app.services.reranker_service import (
    CrossEncoderRerankerService,
    RerankerPolicyError,
    validate_reranker_endpoint,
)
from app.services.rag_query_service import RagQueryService


def _make_candidate(
    idx: int,
    doc_id: str,
    text: str,
    score: float,
    *,
    filename: str | None = None,
    page_number: int = 1,
    dense_score: float | None = None,
    sparse_score: float | None = None,
    retrieval_sources: list[str] | None = None,
) -> VectorSearchResult:
    return VectorSearchResult(
        point_id=f"pt_{idx}",
        score=score,
        document_id=doc_id,
        knowledge_base_id="kb_sec",
        text=text,
        organization_id="org_enterprise",
        department="security",
        chunk_id=f"chunk_{idx:03d}",
        chunk_index=idx,
        total_chunks=10,
        filename=filename or f"{doc_id}.pdf",
        title=f"Title for {doc_id}",
        page_number=page_number,
        start_page=page_number,
        end_page=page_number,
        start_char=idx * 200,
        end_char=idx * 200 + len(text),
        token_count=max(1, len(text.split())),
        dense_score=dense_score if dense_score is not None else score,
        sparse_score=sparse_score,
        rrf_score=round(score * 0.016, 6),
        retrieval_sources=retrieval_sources if retrieval_sources is not None else ["dense", "sparse"],
        metadata={"source": "unit_test", "classification": "internal"},
    )


# -----------------------------------------------------------------------------
# 1. Cross-Encoder Scoring, Sorting, Thresholds, and Metadata Preservation
# -----------------------------------------------------------------------------

def test_mocked_cross_encoder_sorts_filters_and_preserves_metadata():
    # Candidate 1 has highest prior hybrid score (0.91) but is an off-topic distractor;
    # Candidate 2 has lower prior (0.68) yet directly answers the query;
    # Candidate 3 is noise and gets a strongly negative logit (-4.5 -> ~0.011 < 0.35).
    candidates = [
        _make_candidate(0, "doc_distractor", "Annual Q4 office pantry budget overview.", 0.91, filename="budget.pdf", page_number=8),
        _make_candidate(1, "doc_answer", "Production TLS certificates rotate automatically every 90 days via Vault.", 0.68, filename="tls_policy.pdf", page_number=3, sparse_score=4.2),
        _make_candidate(2, "doc_noise", "Cafeteria menu updated for Friday.", 0.52, filename="menu.pdf", page_number=1),
        _make_candidate(3, "doc_secondary", "Legacy certificates require manual approval after 90 days.", 0.66, filename="legacy.pdf", page_number=12),
    ]

    recorded_calls = []

    class FakeCrossEncoder:
        def predict(self, pairs, batch_size=16):
            recorded_calls.append((pairs, batch_size))
            time.sleep(0.005)
            return [-0.9, 4.8, -4.5, 1.4]  # raw logits mapped via sigmoid

    loader_models = []

    def fake_loader(model_name, device):
        loader_models.append((model_name, device))
        return FakeCrossEncoder()

    svc = CrossEncoderRerankerService(
        model_name="BAAI/bge-reranker-base",
        provider="local_cross_encoder",
        candidate_count=10,
        score_threshold=0.35,
        batch_size=8,
        device="cpu",
        model_loader=fake_loader,
    )

    resp = svc.rerank(
        query="How often do production TLS certificates rotate?",
        candidates=candidates,
        top_k=3,
    )

    assert loader_models == [("BAAI/bge-reranker-base", "cpu")]
    assert len(recorded_calls) == 1
    pairs, used_batch_size = recorded_calls[0]
    assert used_batch_size == 8
    assert len(pairs) == 4
    assert all(q == "How often do production TLS certificates rotate?" for q, _ in pairs)

    # Distractor (-0.9 -> ~0.289) and noise (-4.5 -> ~0.011) both removed below 0.35!
    assert [r.document_id for r in resp.results] == ["doc_answer", "doc_secondary"]
    assert resp.metadata.enabled is True
    assert resp.metadata.provider == "local_cross_encoder"
    assert resp.metadata.model == "BAAI/bge-reranker-base"
    assert resp.metadata.candidates_considered == 4
    assert resp.metadata.candidates_kept == 2
    assert resp.metadata.candidates_filtered == 2
    assert resp.metadata.fallback_used is False
    assert resp.metadata.latency_ms >= 1.0

    winner = resp.results[0]
    assert winner.rerank_score is not None and winner.rerank_score > 0.98
    assert winner.raw_rerank_score == pytest.approx(4.8)
    assert winner.pre_rerank_score == pytest.approx(0.68)
    assert winner.pre_rerank_rank == 2
    # Metadata & citations intact
    assert winner.filename == "tls_policy.pdf"
    assert winner.page_number == 3
    assert winner.chunk_id == "chunk_001"
    assert winner.organization_id == "org_enterprise"
    assert winner.department == "security"
    assert winner.sparse_score == pytest.approx(4.2)
    assert winner.retrieval_sources == ["dense", "sparse"]
    assert winner.metadata["classification"] == "internal"


def test_configurable_candidate_count_top_k_and_passage_truncation():
    candidates = [
        _make_candidate(i, f"doc_{i}", "A" * 500 + f" detail {i}", 0.9 - i * 0.05)
        for i in range(6)
    ]

    seen_pairs = []

    class FakeModel:
        def predict(self, pairs, batch_size=16):
            seen_pairs.extend(pairs)
            # Score increasing so last inside candidate_count=4 wins
            return [0.4, 0.5, 0.7, 0.95][: len(pairs)]

    svc = CrossEncoderRerankerService(
        provider="local_cross_encoder",
        max_passage_chars=50,
        score_threshold=0.35,
        cross_encoder_model=FakeModel(),
    )

    resp = svc.rerank(
        query="detail",
        candidates=candidates,
        candidate_count=4,
        top_k=2,
    )

    assert len(seen_pairs) == 4
    assert all(len(passage) == 50 for _, passage in seen_pairs)
    assert resp.metadata.candidates_considered == 4
    assert resp.metadata.candidates_kept == 2
    assert [r.document_id for r in resp.results] == ["doc_3", "doc_2"]


# -----------------------------------------------------------------------------
# 2. HTTP Microservice Backends & Privacy / External Approval Guard
# -----------------------------------------------------------------------------

def test_external_reranker_blocked_without_explicit_configuration_and_approval():
    # External Cohere/Jina endpoints rejected unless BOTH allow_external and external_approved are True
    with pytest.raises(RerankerPolicyError):
        validate_reranker_endpoint("https://api.cohere.com/v1/rerank", allow_external=False, external_approved=False)

    with pytest.raises(RerankerPolicyError):
        validate_reranker_endpoint("https://api.cohere.com/v1/rerank", allow_external=True, external_approved=False)

    with pytest.raises(RerankerPolicyError):
        validate_reranker_endpoint("https://api.jina.ai/v1/rerank", allow_external=False, external_approved=True)

    # Non-HTTPS external endpoint still rejected even when flags are True
    with pytest.raises(RerankerPolicyError):
        validate_reranker_endpoint("http://api.cohere.com/v1/rerank", allow_external=True, external_approved=True)

    # Approved external HTTPS endpoint allowed
    assert (
        validate_reranker_endpoint(
            "https://api.cohere.com/v1/rerank",
            allow_external=True,
            external_approved=True,
        )
        == "https://api.cohere.com/v1/rerank"
    )

    # Internal hostnames & localhost allowed without external approval
    assert validate_reranker_endpoint("http://localhost:8081/rerank") == "http://localhost:8081/rerank"
    assert validate_reranker_endpoint("http://tei-reranker:80/rerank") == "http://tei-reranker:80/rerank"


def test_http_service_blocks_external_egress_before_network_and_falls_back(caplog):
    candidates = [
        _make_candidate(0, "doc_sensitive", "SECRET payroll SSN 123-45-6789 confidential.", 0.88),
        _make_candidate(1, "doc_second", "Another confidential policy chunk.", 0.75),
    ]

    network_called = False

    def handler(request):
        nonlocal network_called
        network_called = True
        return httpx.Response(200, json={})

    client = httpx.Client(transport=httpx.MockTransport(handler))
    svc = CrossEncoderRerankerService(
        provider="http_service",
        endpoint_url="https://api.external-vendor.com/v1/rerank",
        api_key="sk-rerank-topsecret-value-123456",
        allow_external=False,
        external_approved=False,
        http_client=client,
    )

    with caplog.at_level(logging.WARNING):
        resp = svc.rerank("payroll details", candidates, top_k=2)

    assert network_called is False
    assert resp.metadata.fallback_used is True
    assert "External reranker endpoint blocked" in (resp.metadata.fallback_reason or "")
    # Preserves existing retrieval fallback untouched
    assert [r.document_id for r in resp.results] == ["doc_sensitive", "doc_second"]
    # Neither API key nor sensitive passage content appears in logs or fallback_reason
    combined_logs = " ".join(r.message for r in caplog.records)
    assert "sk-rerank-topsecret" not in combined_logs
    assert "123-45-6789" not in combined_logs


def test_http_service_internal_tei_and_standard_formats():
    candidates = [
        _make_candidate(0, "doc_first_low", "General intro paragraph.", 0.85),
        _make_candidate(1, "doc_exact_high", "P1 incidents require response within 15 minutes.", 0.72),
    ]

    def tei_handler(request):
        body = json.loads(request.content.decode("utf-8"))
        assert body["query"] == "What is P1 SLA?"
        assert len(body["texts"]) == 2
        return httpx.Response(
            200,
            json=[{"index": 1, "score": 0.94}, {"index": 0, "score": 0.18}],
        )

    tei_client = httpx.Client(transport=httpx.MockTransport(tei_handler))
    tei_svc = CrossEncoderRerankerService(
        provider="http_service",
        endpoint_url="http://tei-reranker:8080/rerank",
        http_format="tei",
        score_threshold=0.35,
        http_client=tei_client,
    )
    res = tei_svc.rerank("What is P1 SLA?", candidates, top_k=2)
    assert [r.document_id for r in res.results] == ["doc_exact_high"]
    assert res.results[0].rerank_score == pytest.approx(0.94)
    assert res.metadata.candidates_filtered == 1


# -----------------------------------------------------------------------------
# 3. Graceful Error Handling & Fallback Retention
# -----------------------------------------------------------------------------

def test_model_load_and_inference_errors_fall_back_gracefully():
    candidates = [
        _make_candidate(0, "doc_a", "First retrieval hit.", 0.89),
        _make_candidate(1, "doc_b", "Second retrieval hit.", 0.81),
    ]

    # Case A: model loading failure
    failing_loader = MagicMock(side_effect=OSError("weights file corrupted"))
    svc_load_err = CrossEncoderRerankerService(
        provider="local_cross_encoder",
        model_loader=failing_loader,
    )
    res_load = svc_load_err.rerank("test query", candidates, top_k=2)
    assert res_load.metadata.fallback_used is True
    assert "Failed to load cross-encoder model" in (res_load.metadata.fallback_reason or "")
    assert [r.document_id for r in res_load.results] == ["doc_a", "doc_b"]

    # Case B: inference timeout / exception
    timeout_model = MagicMock()
    timeout_model.predict.side_effect = TimeoutError("GPU inference exceeded 5s timeout")
    svc_inf_err = CrossEncoderRerankerService(
        provider="local_cross_encoder",
        cross_encoder_model=timeout_model,
    )
    res_inf = svc_inf_err.rerank("test query", candidates, top_k=2)
    assert res_inf.metadata.fallback_used is True
    assert [r.document_id for r in res_inf.results] == ["doc_a", "doc_b"]

    # Case C: HTTP 503 error
    err_client = httpx.Client(transport=httpx.MockTransport(lambda req: httpx.Response(503)))
    svc_http_err = CrossEncoderRerankerService(
        provider="http_service",
        endpoint_url="http://localhost:8081/rerank",
        http_client=err_client,
    )
    res_http = svc_http_err.rerank("test query", candidates, top_k=2)
    assert res_http.metadata.fallback_used is True
    assert "503" in (res_http.metadata.fallback_reason or "")
    assert [r.document_id for r in res_http.results] == ["doc_a", "doc_b"]


# -----------------------------------------------------------------------------
# 4. RAG Pipeline & API Endpoint Integration
# -----------------------------------------------------------------------------

@pytest.mark.anyio
async def test_rag_pipeline_passes_original_query_and_respects_candidate_and_topk():
    # Candidate 3 originally ranked #3 in vector store, but reranker identifies it as #1
    mock_hits = [
        _make_candidate(0, "doc_wrong_topic", "General company travel policy overview.", 0.89, filename="travel.pdf", page_number=1),
        _make_candidate(1, "doc_noise", "Unrelated lunch menu announcement.", 0.71, filename="menu.pdf", page_number=2),
        _make_candidate(2, "doc_exact_ans", "SOC 2 Type II penetration testing must occur semi-annually.", 0.69, filename="soc2.pdf", page_number=9),
    ]
    mock_vs = MagicMock()
    mock_vs.hybrid_search.return_value = mock_hits

    mock_embed = MagicMock()
    mock_embed.embed_texts.return_value = MagicMock(
        embeddings=[[0.1] * 768, [0.2] * 768]
    )

    mock_llm = MagicMock()
    mock_llm.model_name = "gemini-2.5-flash"
    mock_llm.generate_rag_answer.return_value = "Penetration testing occurs semi-annually [Evidence 1]."

    mock_qu = MagicMock()
    qu_res = MagicMock()
    qu_res.original_question = "How often is SOC 2 pentesting required?"
    qu_res.retrieval_queries = [
        "How often is SOC 2 pentesting required?",
        "SOC 2 Type II penetration testing cadence frequency",
    ]
    qu_res.analysis = MagicMock(
        intent=QueryIntent.FACTUAL_LOOKUP,
        keywords=["SOC 2", "pentesting"],
        entities=["SOC 2"],
        is_ambiguous=False,
        clarification_needed=False,
        suggested_clarifications=[],
        is_multi_part=False,
        is_follow_up=False,
    )
    qu_res.rewrite = MagicMock(
        was_rewritten=True,
        rewrite_strategy="expanded",
        primary_retrieval_query="How often is SOC 2 pentesting required?",
        alternative_queries=["SOC 2 Type II penetration testing cadence frequency"],
        sub_queries=[],
    )
    qu_res.used_conversation_context = False
    qu_res.fallback_used = False
    mock_qu.process_query = AsyncMock(return_value=qu_res)

    class FakeModel:
        def predict(self, pairs, batch_size=16):
            # doc_wrong_topic -> low logit, doc_noise -> negative logit, doc_exact_ans -> high logit
            return [-0.2, -3.5, 4.9]

    reranker = CrossEncoderRerankerService(
        provider="local_cross_encoder",
        model_name="cross-encoder/ms-marco-MiniLM-L-6-v2",
        candidate_count=12,
        score_threshold=0.50,
        cross_encoder_model=FakeModel(),
    )

    # Spy on reranker.rerank to verify original user query is passed
    orig_rerank = reranker.rerank
    rerank_calls = []

    def spy_rerank(*args, **kwargs):
        rerank_calls.append(kwargs if kwargs else args)
        return orig_rerank(*args, **kwargs)

    reranker.rerank = spy_rerank

    rag = RagQueryService(
        vector_store=mock_vs,
        embedding_service=mock_embed,
        generation_service=mock_llm,
        query_understanding=mock_qu,
        reranker_service=reranker,
    )

    resp = await rag.execute_query(
        RagQueryRequest(
            question="How often is SOC 2 pentesting required?",
            knowledgeBaseId="kb_sec",
            top_k=1,
            rerank_candidate_count=12,
        )
    )

    # Hybrid search fetched candidate pool sized >= rerank_candidate_count
    assert mock_vs.hybrid_search.call_args.kwargs["limit"] >= 12
    # Reranker evaluated against the ORIGINAL user question (not rewritten queries)
    assert len(rerank_calls) == 1
    assert rerank_calls[0]["query"] == "How often is SOC 2 pentesting required?"
    assert rerank_calls[0]["top_k"] == 1
    assert rerank_calls[0]["candidate_count"] == 12

    # Only doc_exact_ans survived threshold and top_k=1
    assert resp.metadata.chunks_retrieved == 3
    assert resp.metadata.chunks_used == 1
    assert resp.metadata.reranking is not None
    assert resp.metadata.reranking.enabled is True
    assert resp.metadata.reranking.candidates_considered == 3
    assert resp.metadata.reranking.candidates_kept == 1
    assert resp.metadata.reranking.candidates_filtered == 2
    assert len(resp.citations) == 1
    assert resp.citations[0].document_id == "doc_exact_ans"
    assert resp.citations[0].filename == "soc2.pdf"
    assert resp.citations[0].page_number == 9
    assert resp.citations[0].score == pytest.approx(0.69)  # original score preserved
    assert resp.citations[0].rerank_score is not None and resp.citations[0].rerank_score > 0.99


@pytest.mark.anyio
async def test_rag_pipeline_retains_existing_fallback_when_reranker_raises():
    candidates = [
        _make_candidate(0, "doc_1", "Primary evidence chunk.", 0.90),
        _make_candidate(1, "doc_2", "Secondary evidence chunk.", 0.80),
    ]
    mock_vs = MagicMock()
    mock_vs.hybrid_search.return_value = candidates

    mock_embed = MagicMock()
    mock_embed.embed_texts.return_value = MagicMock(embeddings=[[0.1] * 768])

    mock_llm = MagicMock()
    mock_llm.model_name = "gemini-2.5-flash"
    mock_llm.generate_rag_answer.return_value = (
        "Answered via fallback evidence [Evidence 1] [Evidence 2]."
    )

    broken_reranker = MagicMock()
    broken_reranker.enabled = True
    broken_reranker.model_name = "cross-encoder/ms-marco-MiniLM-L-6-v2"
    broken_reranker.provider = "local_cross_encoder"
    broken_reranker.candidate_count = 15
    broken_reranker.score_threshold = 0.35
    broken_reranker.rerank.side_effect = RuntimeError("Unexpected GPU crash")

    rag = RagQueryService(
        vector_store=mock_vs,
        embedding_service=mock_embed,
        generation_service=mock_llm,
        reranker_service=broken_reranker,
    )

    resp = await rag.execute_query(
        RagQueryRequest(
            question="Primary evidence question?",
            knowledgeBaseId="kb_sec",
            enable_query_understanding=False,
        )
    )

    assert resp.metadata.insufficient_evidence is False
    assert resp.metadata.reranking is not None
    assert resp.metadata.reranking.fallback_used is True
    assert [c.document_id for c in resp.citations] == ["doc_1", "doc_2"]


def test_post_api_rag_query_returns_reranking_telemetry_and_allows_disable():
    candidates = [
        _make_candidate(0, "doc_alpha", "Key rotation happens every 30 days.", 0.88),
        _make_candidate(1, "doc_beta", "Office parking is free on weekends.", 0.72),
    ]
    mock_vs = MagicMock()
    mock_vs.hybrid_search.return_value = candidates

    mock_embed = MagicMock()
    mock_embed.embed_texts.return_value = MagicMock(embeddings=[[0.1] * 768])

    mock_llm = MagicMock()
    mock_llm.model_name = "gemini-2.5-flash"
    mock_llm.generate_rag_answer.return_value = "Keys rotate every 30 days [Evidence 1]."

    with patch("app.services.rag_query_service.rag_query_service.vector_store", mock_vs), \
         patch("app.services.rag_query_service.rag_query_service.embedding_service", mock_embed), \
         patch("app.services.rag_query_service.rag_query_service.generation_service", mock_llm):
        token = sign_user_context_token(
            user_id="user_rerank",
            role="user",
            department="security",
            organization_id="org_enterprise",
        )
        client = TestClient(app)

        res_on = client.post(
            "/api/rag/query",
            json={
                "question": "How often does key rotation happen?",
                "knowledgeBaseId": "kb_sec",
                "enable_query_understanding": False,
                "top_k": 2,
            },
            headers={"x-api-key": settings.SERVICE_API_KEY, "x-user-context-token": token},
        )
        assert res_on.status_code == 200
        body_on = res_on.json()
        assert body_on["metadata"]["reranking"]["enabled"] is True
        assert body_on["metadata"]["reranking"]["latency_ms"] >= 0.0
        assert body_on["citations"][0]["document_id"] == "doc_alpha"

        res_off = client.post(
            "/api/rag/query",
            json={
                "question": "How often does key rotation happen?",
                "knowledgeBaseId": "kb_sec",
                "enable_query_understanding": False,
                "enable_reranking": False,
                "top_k": 2,
            },
            headers={"x-api-key": settings.SERVICE_API_KEY, "x-user-context-token": token},
        )
        assert res_off.status_code == 200
        body_off = res_off.json()
        assert body_off["metadata"]["reranking"]["enabled"] is False
        assert body_off["metadata"]["reranking"]["provider"] == "none"
