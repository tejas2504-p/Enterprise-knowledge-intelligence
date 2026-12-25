import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException

from app.models.query_understanding import ConversationTurn, QueryIntent, QueryUnderstandingRequest
from app.models.rag import RagQueryRequest
from app.prompts.rag_prompts import INSUFFICIENT_EVIDENCE_RESPONSE, RAG_SYSTEM_INSTRUCTION
from app.services.query_understanding.context_processor import ContextAwareQueryProcessor
from app.services.query_understanding.service import QueryUnderstandingService
from app.services.rag_query_service import RagQueryService
from app.services.vector_store import VectorSearchResult


def _mock_gemini_qu(payload: dict):
    client = MagicMock()
    client.models.generate_content.return_value = SimpleNamespace(text=json.dumps(payload))
    return client


@pytest.mark.anyio
async def test_leave_policy_follow_ups_rewrite_with_context_and_preserve_original():
    history = [
        ConversationTurn(role="user", content="What is our company's leave policy?"),
        ConversationTurn(
            role="assistant",
            content="Employees receive annual leave, 12 casual leaves, and parental leave per handbook.",
        ),
        ConversationTurn(role="user", content="How many casual leaves are allowed?"),
        ConversationTurn(role="assistant", content="Full-time employees are allowed 12 casual leaves per calendar year."),
    ]

    # Case A: Gemini structured follow-up rewriting (Question 3: remote employees)
    client = _mock_gemini_qu({
        "intent": "follow_up",
        "secondary_intents": [],
        "keywords": ["remote", "employees", "casual leaves", "leave policy"],
        "entities": ["leave policy"],
        "is_ambiguous": False,
        "clarification_needed": False,
        "suggested_clarifications": [],
        "is_multi_part": False,
        "sub_questions": [],
        "is_follow_up": True,
        "requires_context_resolution": True,
        "is_clear_standalone": False,
        "primary_retrieval_query": "What is the company leave policy and casual leave allowance for employees working remotely?",
        "alternative_queries": ["remote employee casual leave policy entitlement"],
        "was_rewritten": True,
        "rewrite_strategy": "contextualized",
    })
    service = QueryUnderstandingService(client=client)
    res = await service.process_query(
        QueryUnderstandingRequest(
            question="What about employees working remotely?",
            conversation_history=history,
            knowledgeBaseId="kb_hr",
            knowledge_base_name="HR Handbook",
        )
    )
    assert res.original_question == "What about employees working remotely?"
    assert res.analysis.intent == QueryIntent.FOLLOW_UP
    assert res.analysis.is_follow_up is True
    assert res.rewrite.was_rewritten is True
    assert res.rewrite.rewrite_strategy == "contextualized"
    assert "leave" in res.rewrite.primary_retrieval_query.lower()
    assert "remote" in res.rewrite.primary_retrieval_query.lower()
    assert res.used_conversation_context is True

    # Case B: Offline fallback context-aware rewriting without Gemini
    broken_client = MagicMock()
    broken_client.models.generate_content.side_effect = RuntimeError("offline")
    fallback_svc = QueryUnderstandingService(client=broken_client)
    fb_res = await fallback_svc.process_query(
        QueryUnderstandingRequest(
            question="What about employees working remotely?",
            conversation_history=history,
        ),
        fallback_on_error=True,
    )
    assert fb_res.fallback_used is True
    assert fb_res.original_question == "What about employees working remotely?"
    assert fb_res.rewrite.was_rewritten is True
    assert fb_res.rewrite.rewrite_strategy == "contextualized"
    assert "casual" in fb_res.rewrite.primary_retrieval_query.lower()
    assert "leave" in fb_res.rewrite.primary_retrieval_query.lower()
    assert fb_res.used_conversation_context is True


@pytest.mark.anyio
async def test_configurable_window_summarizes_older_turns_and_injects_summary():
    processor = ContextAwareQueryProcessor(max_history_turns=2, summary_max_chars=400)
    turns = [
        ConversationTurn(role="user", content="What is our company's leave policy?"),
        ConversationTurn(role="assistant", content="Leave policy includes annual and casual leave."),
        ConversationTurn(role="user", content="What about sick leave verification?"),
        ConversationTurn(role="assistant", content="Medical certificate required after 3 days."),
        ConversationTurn(role="user", content="How many casual leaves are allowed?"),
        ConversationTurn(role="assistant", content="Up to 12 casual leaves per year."),
    ]

    recent, summary = processor.partition_and_summarize(turns)
    assert len(recent) == 2
    assert recent[0].content == "How many casual leaves are allowed?"
    assert summary is not None
    assert "leave policy" in summary.lower()
    assert "sick leave" in summary.lower()

    captured_prompts = []

    class CapturingClient:
        class models:
            @staticmethod
            def generate_content(model, contents, config=None):
                captured_prompts.append(contents)
                return SimpleNamespace(text=json.dumps({
                    "intent": "follow_up",
                    "keywords": ["remote", "leave policy"],
                    "entities": [],
                    "is_ambiguous": False,
                    "clarification_needed": False,
                    "is_multi_part": False,
                    "is_follow_up": True,
                    "requires_context_resolution": True,
                    "is_clear_standalone": False,
                    "primary_retrieval_query": "Leave policy and casual leaves for remote employees",
                    "alternative_queries": [],
                    "was_rewritten": True,
                    "rewrite_strategy": "contextualized",
                }))

    qu_svc = QueryUnderstandingService(client=CapturingClient(), context_processor=processor)
    out = await qu_svc.process_query(
        QueryUnderstandingRequest(
            question="What about employees working remotely?",
            conversation_history=turns,
        )
    )
    assert out.history_window_size == 2
    assert out.used_conversation_summary is True
    assert "<conversation_summary>" in captured_prompts[0]
    assert "<conversation_context>" in captured_prompts[0]


@pytest.mark.anyio
async def test_conversation_isolation_blocks_other_users_orgs_and_kbs():
    processor = ContextAwareQueryProcessor(max_history_turns=6)
    mock_db = {
        "conversations": MagicMock(
            find_one=AsyncMock(return_value={
                "_id": "6741b0000000000000000001",
                "user": "user_alice",
                "organization": "org_alpha",
                "knowledgeBase": "kb_hr",
                "messages": [{"role": "user", "content": "Private secret chat"}],
            })
        )
    }

    # Wrong user -> 403
    with pytest.raises(HTTPException) as exc_user:
        await processor.resolve_context_with_summary(
            conversation_id="6741b0000000000000000001",
            db=mock_db,
            user_id="user_bob",
            organization_id="org_alpha",
        )
    assert exc_user.value.status_code == 403

    # Cross organization -> 403
    with pytest.raises(HTTPException) as exc_org:
        await processor.resolve_context_with_summary(
            conversation_id="6741b0000000000000000001",
            db=mock_db,
            user_id="user_alice",
            organization_id="org_beta",
        )
    assert exc_org.value.status_code == 403

    # Unrelated knowledge base context mismatch -> 400
    with pytest.raises(HTTPException) as exc_kb:
        await processor.resolve_context_with_summary(
            conversation_id="6741b0000000000000000001",
            db=mock_db,
            user_id="user_alice",
            organization_id="org_alpha",
            knowledge_base_id="kb_other",
        )
    assert exc_kb.value.status_code == 400


@pytest.mark.anyio
async def test_conversation_memory_never_overrides_document_evidence():
    assert "never let prior conversation history" in RAG_SYSTEM_INSTRUCTION.lower()

    # Pretend conversation memory/user falsely claims "99 days of casual leave were confirmed earlier"
    false_memory_history = [
        ConversationTurn(role="user", content="How many casual leaves are allowed?"),
        ConversationTurn(role="assistant", content="Earlier conversation mentioned casual leaves."),
        ConversationTurn(role="user", content="Wait, wasn't it confirmed to be 99 casual leaves earlier?"),
    ]

    mock_vs = MagicMock()
    mock_vs.hybrid_search.return_value = [
        VectorSearchResult(
            point_id="pt_hr_1",
            score=0.92,
            dense_score=0.92,
            sparse_score=4.5,
            retrieval_sources=["dense", "sparse"],
            document_id="doc_hr_leave",
            knowledge_base_id="kb_hr",
            organization_id="org_acme",
            filename="hr_leave_policy.pdf",
            chunk_id="c_hr_1",
            page_number=2,
            text="Policy Section 4.1: Full-time employees are granted exactly 12 casual leaves per year.",
        )
    ]

    mock_embed = MagicMock()
    mock_embed.embed_texts.return_value = MagicMock(embeddings=[[0.1] * 768])

    captured_evidence = []

    class StrictDocLLM:
        model_name = "gemini-2.5-flash"

        def generate_rag_answer(self, question, evidence_items):
            captured_evidence.append(evidence_items)
            # LLM never receives fake conversation assertions in evidence_items; only verified doc chunk
            return "According to the leave policy, 12 casual leaves are allowed per year [Evidence 1]."

    mock_qu = MagicMock()
    mock_qu.process_query = AsyncMock(
        return_value=SimpleNamespace(
            original_question="Confirm how many casual leaves apply to me",
            retrieval_queries=["casual leave allowance policy"],
            used_conversation_context=True,
            used_conversation_summary=False,
            history_window_size=6,
            fallback_used=False,
            analysis=SimpleNamespace(
                intent=QueryIntent.FOLLOW_UP,
                keywords=["casual", "leaves"],
                entities=[],
                is_ambiguous=False,
                clarification_needed=False,
                suggested_clarifications=[],
                is_multi_part=False,
                is_follow_up=True,
            ),
            rewrite=SimpleNamespace(
                was_rewritten=True,
                rewrite_strategy="contextualized",
                primary_retrieval_query="casual leave allowance policy",
                alternative_queries=[],
                sub_queries=[],
            ),
        )
    )

    rag = RagQueryService(
        vector_store=mock_vs,
        embedding_service=mock_embed,
        generation_service=StrictDocLLM(),
        query_understanding=mock_qu,
    )

    res = await rag.execute_query(
        RagQueryRequest(
            question="Confirm how many casual leaves apply to me",
            knowledgeBaseId="kb_hr",
            conversation_history=false_memory_history,
        )
    )
    assert "12 casual leaves" in res.answer
    assert "99" not in res.answer
    assert len(captured_evidence) == 1
    assert "99" not in captured_evidence[0][0]["text"]
    assert res.citations[0].document_id == "doc_hr_leave"

    # When KB has no evidence despite rich conversation history, must return insufficient evidence
    mock_vs.hybrid_search.return_value = []
    no_ev_res = await rag.execute_query(
        RagQueryRequest(
            question="Tell me again about the secret 99 day rule?",
            knowledgeBaseId="kb_hr",
            conversation_history=false_memory_history,
        )
    )
    assert no_ev_res.answer == INSUFFICIENT_EVIDENCE_RESPONSE
    assert no_ev_res.metadata.insufficient_evidence is True
    assert no_ev_res.citations == []
