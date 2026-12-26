import json
import time
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from app.evaluation.dataset import build_default_eval_dataset
from app.evaluation.metrics import (
    compute_answer_faithfulness,
    compute_answer_relevance,
    compute_citation_accuracy,
    compute_context_precision,
    compute_context_recall,
    compute_latency_stats,
    compute_retrieval_metrics,
    evaluate_insufficient_evidence_compliance,
)
from app.evaluation.models import (
    EvaluationCorpusDocument,
    EvaluationDataset,
    EvaluationQuestionItem,
    EvaluationRunConfig,
    ExpectedCitationReference,
    QueryEvaluationResult,
)
from app.evaluation.ragas_adapter import (
    EvaluationBudgetError,
    EvaluationCostTracker,
    EvaluationPrivacyError,
    RagasEvaluationAdapter,
    validate_evaluation_privacy,
)
from app.evaluation.runner import (
    RagEvaluator,
    default_retrieval_strategies,
    format_markdown_report,
)
from app.models.embedding import ChunkEmbeddingResponse, EmbeddedChunk, TextEmbeddingResponse
from app.models.rag import Citation
from app.prompts.rag_prompts import INSUFFICIENT_EVIDENCE_RESPONSE
from app.services.reranker_service import CrossEncoderRerankerService
from scripts.run_evaluation import execute_cli_evaluation, main as eval_cli_main


# -----------------------------------------------------------------------------
# 1. Core Metric Unit Tests (All 9 Required Dimensions)
# -----------------------------------------------------------------------------


def test_retrieval_relevance_context_precision_and_recall_metrics():
    retrieved = [
        ("doc_distractor", "General company overview and team culture."),
        ("doc_target_1", "Severity P1 outages require acknowledgment within 15 minutes."),
        ("doc_target_2", "Primary escalation alerts the backup responder after 5 minutes."),
    ]
    rel_docs = ["doc_target_1", "doc_target_2"]
    expected_passages = [
        "Severity P1 outages require acknowledgment within 15 minutes.",
        "Primary escalation alerts the backup responder after 5 minutes.",
    ]

    ret = compute_retrieval_metrics(retrieved, rel_docs, expected_passages, k=3, answerable=True)
    # First hit at rank 2 => MRR=0.5, Hit@1=0, Hit@3=1
    assert ret["mrr_at_k"] == 0.5
    assert ret["hit_at_1"] == 0.0
    assert ret["hit_at_k"] == 1.0
    assert 0.6 < ret["ndcg_at_k"] < 0.8

    # Rank-weighted Context Precision: pos 2 gives 1/2=0.5, pos 3 gives 2/3=0.6667 => mean=0.5833
    ctx_prec = compute_context_precision(retrieved, rel_docs, expected_passages, k=3, answerable=True)
    assert ctx_prec == pytest.approx(0.5833, abs=1e-3)

    # Both expected passages appear across retrieved context
    ctx_rec = compute_context_recall(retrieved, rel_docs, expected_passages, answerable=True)
    assert ctx_rec == 1.0


def test_answer_faithfulness_detects_hallucinated_numbers_and_grounded_refusals():
    context = ["Internal TLS certificates rotate every 90 days via Vault PKI."]

    # Strictly grounded answer -> 1.0
    grounded_score = compute_answer_faithfulness(
        "Internal TLS certificates rotate every 90 days using Vault PKI [Evidence 1].",
        retrieved_texts=context,
        insufficient_evidence_flag=False,
    )
    assert grounded_score == 1.0

    # Hallucinated numeric claim (30 days instead of 90 days) -> sharply penalized
    hallucinated_score = compute_answer_faithfulness(
        "Internal TLS certificates rotate every 30 days via Vault PKI [Evidence 1].",
        retrieved_texts=context,
        insufficient_evidence_flag=False,
    )
    assert hallucinated_score == 0.0

    # Explicit refusal without invented claims -> 1.0 faithfulness
    refusal_score = compute_answer_faithfulness(
        INSUFFICIENT_EVIDENCE_RESPONSE,
        retrieved_texts=[],
        insufficient_evidence_flag=True,
    )
    assert refusal_score == 1.0


def test_answer_relevance_and_insufficient_evidence_compliance():
    rel_good = compute_answer_relevance(
        question="How long is paid parental leave?",
        answer="Eligible caregivers receive 16 weeks of 100 percent paid parental leave.",
        expected_answer="Caregivers receive 16 weeks of 100 percent paid parental leave.",
        answerable=True,
        insufficient_evidence_flag=False,
    )
    assert rel_good >= 0.8

    # False refusal on answerable question -> 0.0 relevance & compliance False
    rel_false_refusal = compute_answer_relevance(
        question="How long is paid parental leave?",
        answer=INSUFFICIENT_EVIDENCE_RESPONSE,
        expected_answer="16 weeks paid parental leave.",
        answerable=True,
        insufficient_evidence_flag=True,
    )
    assert rel_false_refusal == 0.0
    assert (
        evaluate_insufficient_evidence_compliance(
            INSUFFICIENT_EVIDENCE_RESPONSE, insufficient_evidence_flag=True, citations_count=0, answerable=True
        )
        is False
    )

    # Proper refusal on unanswerable query -> 1.0 relevance & compliance True
    rel_unans = compute_answer_relevance(
        question="What is the Mars cafeteria pizza schedule?",
        answer=INSUFFICIENT_EVIDENCE_RESPONSE,
        expected_answer="Insufficient evidence",
        answerable=False,
        insufficient_evidence_flag=True,
    )
    assert rel_unans == 1.0
    assert (
        evaluate_insufficient_evidence_compliance(
            INSUFFICIENT_EVIDENCE_RESPONSE, insufficient_evidence_flag=True, citations_count=0, answerable=False
        )
        is True
    )


def test_citation_accuracy_and_fabricated_citation_detection():
    expected = [
        ExpectedCitationReference(
            document_id="doc_sla",
            filename="incident_sla.pdf",
            page_number=3,
            required_excerpt_terms=["15 minutes"],
        )
    ]

    exact = compute_citation_accuracy(
        citations=[
            Citation(
                document_id="doc_sla",
                filename="incident_sla.pdf",
                page_number=3,
                excerpt="P1 outages require acknowledgment within 15 minutes.",
                score=0.92,
            )
        ],
        expected_citations=expected,
        relevant_document_ids=["doc_sla"],
        retrieved_document_ids=["doc_sla"],
        answerable=True,
    )
    assert exact["accuracy"] == 1.0
    assert exact["has_fabricated_citation"] is False

    # Fabricated citation pointing to document never retrieved -> 0.0 & flagged
    fabricated = compute_citation_accuracy(
        citations=[
            Citation(
                document_id="doc_invented_99",
                filename="fake.pdf",
                page_number=1,
                excerpt="Invented policy.",
                score=0.99,
            )
        ],
        expected_citations=expected,
        relevant_document_ids=["doc_sla"],
        retrieved_document_ids=["doc_sla"],
        answerable=True,
    )
    assert fabricated["accuracy"] == 0.0
    assert fabricated["has_fabricated_citation"] is True


def test_latency_percentile_calculations():
    stats = compute_latency_stats([10.0, 20.0, 30.0, 40.0, 100.0])
    assert stats.mean_ms == 40.0
    assert stats.p50_ms == 30.0
    assert stats.p95_ms == 100.0
    assert stats.min_ms == 10.0
    assert stats.max_ms == 100.0


# -----------------------------------------------------------------------------
# 2. Privacy Boundaries & Cost Controls
# -----------------------------------------------------------------------------


def test_privacy_guard_blocks_external_and_private_documents():
    public_dataset = build_default_eval_dataset()
    private_dataset = EvaluationDataset(
        name="private_hr_dataset",
        contains_private_documents=True,
        documents=[
            EvaluationCorpusDocument(
                document_id="priv_1",
                filename="exec_comp.pdf",
                visibility="restricted",
                contains_private_data=True,
                text="Confidential executive compensation schedule.",
            )
        ],
        questions=[],
    )

    # 1. Offline mode allowed even for private local dataset (never leaves process)
    validate_evaluation_privacy(private_dataset, EvaluationRunConfig(eval_mode="offline"))

    # 2. External mode blocked without explicit allow_external + external_approved
    with pytest.raises(EvaluationPrivacyError):
        validate_evaluation_privacy(
            public_dataset,
            EvaluationRunConfig(eval_mode="gemini_judge", allow_external_evaluation=True, external_evaluation_approved=False),
        )

    # 3. Private/restricted dataset blocked from external evaluation even when general external approved
    with pytest.raises(EvaluationPrivacyError):
        validate_evaluation_privacy(
            private_dataset,
            EvaluationRunConfig(
                eval_mode="ragas",
                allow_external_evaluation=True,
                external_evaluation_approved=True,
                allow_private_documents_external=False,
            ),
        )

    # 4. Allowed only when all three explicit authorizations are present on private docs
    validate_evaluation_privacy(
        private_dataset,
        EvaluationRunConfig(
            eval_mode="ragas",
            allow_external_evaluation=True,
            external_evaluation_approved=True,
            allow_private_documents_external=True,
        ),
    )


def test_cost_tracker_enforces_api_call_budget():
    tracker = EvaluationCostTracker(max_api_calls=3)
    tracker.record_call("embedding", count=1)
    tracker.record_call("generation", count=2)
    assert tracker.summary.total_external_api_calls == 3

    with pytest.raises(EvaluationBudgetError):
        tracker.record_call("judge", count=1)
    assert tracker.summary.budget_exhausted is True


# -----------------------------------------------------------------------------
# 3. Mocked Ragas Adapter & Mocked LLM-Judge Integration
# -----------------------------------------------------------------------------


def test_ragas_adapter_maps_samples_and_records_mocked_scores():
    captured_rows = []

    def fake_ragas_runner(rows):
        captured_rows.extend(rows)
        return {
            "per_sample": [
                {"faithfulness": 0.96, "answer_relevancy": 0.92, "context_precision": 1.0, "context_recall": 1.0}
            ],
            "aggregate": {"faithfulness": 0.96, "answer_relevancy": 0.92},
        }

    adapter = RagasEvaluationAdapter(custom_runner=fake_ragas_runner)
    dataset = build_default_eval_dataset()
    q_res = QueryEvaluationResult(
        question_id="Q1",
        question="What triggers ERR-5042?",
        category="exact",
        answerable=True,
        strategy_name="hybrid_rerank",
        answer="Rejected OAuth token after JWKS rotation.",
    )
    status = adapter.evaluate_strategy(
        samples=[
            {
                "question": q_res.question,
                "answer": q_res.answer,
                "retrieved_contexts": ["ERR-5042 indicates a rejected OAuth token after JWKS rotation."],
                "expected_answer": "Rejected OAuth token.",
            }
        ],
        query_results=[q_res],
        dataset=dataset,
        config=EvaluationRunConfig(eval_mode="mock"),
        cost_tracker=EvaluationCostTracker(max_api_calls=10),
    )

    assert status.executed is True
    assert captured_rows[0]["user_input"] == "What triggers ERR-5042?"
    assert q_res.ragas_scores["faithfulness"] == 0.96
    assert status.aggregate_scores["answer_relevancy"] == 0.92


@pytest.mark.anyio
async def test_mocked_three_strategy_evaluation_measures_latencies_and_deltas():
    # Build tiny controlled dataset testing vector vs hybrid vs rerank + mocked judge & generation
    dataset = EvaluationDataset(
        name="mocked_3way_eval",
        version="1.0.0",
        knowledge_base_id="kb_mock_eval",
        organization_id="org_mock_eval",
        documents=[
            EvaluationCorpusDocument(
                document_id="doc_overview",
                filename="overview.pdf",
                page_number=1,
                text="General cloud cluster operations and service deployments overview.",
            ),
            EvaluationCorpusDocument(
                document_id="doc_code_err",
                filename="errors.md",
                page_number=5,
                text="Error ERR-9001 indicates Redis failover timeout on shard B.",
            ),
        ],
        questions=[
            EvaluationQuestionItem(
                question_id="Q_CODE",
                category="exact_identifier",
                question="What triggers ERR-9001 on shard B?",
                expected_answer="Error ERR-9001 indicates Redis failover timeout on shard B.",
                relevant_document_ids=["doc_code_err"],
                expected_evidence_passages=["Error ERR-9001 indicates Redis failover timeout on shard B."],
                expected_citations=[
                    ExpectedCitationReference(
                        document_id="doc_code_err",
                        filename="errors.md",
                        page_number=5,
                        required_excerpt_terms=["ERR-9001"],
                    )
                ],
                answerable=True,
            ),
            EvaluationQuestionItem(
                question_id="Q_OOS",
                category="insufficient_evidence",
                question="What is the lunar base espresso ratio?",
                expected_answer="Insufficient evidence",
                answerable=False,
            ),
        ],
    )

    # Mock embedder gives identical topic-aligned vectors to both docs for Q_CODE so vector-only is tied/noisy,
    # whereas BM25 sparse search + reranking elevate ERR-9001 cleanly. Orthogonal vector for Q_OOS.
    class MockEmbedder:
        dimension = 4
        model_name = "mock-gemini-embedding-004"

        def embed_chunks(self, chunks, document_id=None, knowledge_base_id=None, title=None):
            vec = [1.0, 0.0, 0.0, 0.0]
            if document_id == "doc_code_err":
                vec = [0.7, 0.7, 0.0, 0.0]
            out = [
                EmbeddedChunk(
                    chunk_id=c.chunk_id,
                    chunk_index=c.chunk_index,
                    text=c.text,
                    embedding=vec,
                    dimension=4,
                    model=self.model_name,
                    content_hash=f"h_{c.chunk_id}",
                    page_number=c.page_number,
                    metadata=dict(c.metadata or {}),
                )
                for c in chunks
            ]
            return ChunkEmbeddingResponse(
                document_id=document_id or "doc",
                model=self.model_name,
                dimension=4,
                total_chunks=len(out),
                cached_chunks=0,
                generated_chunks=len(out),
                embeddings=out,
            )

        def embed_texts(self, texts, task_type=None):
            vecs = []
            for t in texts:
                if "ERR-9001" in t:
                    vecs.append([0.95, 0.30, 0.0, 0.0])
                else:
                    vecs.append([0.0, 0.0, 0.0, 1.0])
            return TextEmbeddingResponse(embeddings=vecs, model=self.model_name, dimension=4, count=len(vecs))

    class MockTimedGenerator:
        model_name = "mock-gemini-2.5-flash"

        def generate_rag_answer(self, question, evidence_items, system_instruction=None):
            time.sleep(0.005)  # Measurable generation latency
            if not evidence_items:
                return INSUFFICIENT_EVIDENCE_RESPONSE
            for idx, ev in enumerate(evidence_items, start=1):
                if "ERR-9001" in ev["text"]:
                    return f"Error ERR-9001 indicates Redis failover timeout on shard B [Evidence {idx}]."
            return f"{evidence_items[0]['text']} [Evidence 1]"

    mock_judge = MagicMock(return_value='{"score": 1.0}')
    mock_reranker = CrossEncoderRerankerService(
        enabled=True,
        provider="local_cross_encoder",
        score_threshold=0.2,
        model_loader=lambda m, d: MagicMock(
            predict=lambda pairs: [0.95 if "ERR-9001" in p[1] else 0.1 for p in pairs]
        ),
    )

    evaluator = RagEvaluator(
        embedding_service=MockEmbedder(),
        generation_service=MockTimedGenerator(),
        reranker_service=mock_reranker,
        llm_judge=mock_judge,
        ragas_adapter=RagasEvaluationAdapter(
            custom_runner=lambda rows: {
                "per_sample": [{"faithfulness": 1.0, "answer_relevancy": 0.95} for _ in rows],
                "aggregate": {"faithfulness": 1.0, "answer_relevancy": 0.95},
            }
        ),
    )

    report = await evaluator.evaluate_dataset(
        dataset=dataset,
        config=EvaluationRunConfig(eval_mode="mock", max_samples=10),
        strategies=default_retrieval_strategies(top_k=2, similarity_threshold=0.25),
    )

    assert set(report.strategy_results.keys()) == {"vector_only", "hybrid", "hybrid_rerank"}
    assert report.configuration.embedding_model == "mock-gemini-embedding-004"
    assert report.configuration.generation_model == "mock-gemini-2.5-flash"
    assert mock_judge.called

    # Separate retrieval and generation latencies recorded
    hr = report.strategy_results["hybrid_rerank"]
    assert hr.retrieval_relevance_mrr == 1.0
    assert hr.citation_accuracy == 1.0
    assert hr.insufficient_evidence_accuracy == 1.0
    assert hr.generation_latency.max_ms >= 3.0
    assert hr.ragas_status.executed is True

    # Vector-only put doc_overview at Rank 1 ([1,0,0,0] > [0.7,0.7,0,0] dot [0.95,0.3,0,0]), while Hybrid + Rerank promoted ERR-9001 to Rank 1
    assert report.strategy_results["vector_only"].hit_at_1 == 0.0
    assert hr.hit_at_1 == 1.0
    deltas = {(d.baseline_strategy, d.candidate_strategy): d for d in report.comparisons}
    assert deltas[("vector_only", "hybrid_rerank")].hit_at_1_delta == 1.0

    md = format_markdown_report(report)
    assert "Hybrid Retrieval + Reranking" in md
    assert "mock-gemini-embedding-004" in md


# -----------------------------------------------------------------------------
# 4. Command-Line Runner Tests
# -----------------------------------------------------------------------------


def test_cli_runner_executes_offline_and_writes_reports(tmp_path: Path):
    out_json = tmp_path / "eval_report.json"
    out_md = tmp_path / "eval_report.md"

    exit_code = eval_cli_main(
        [
            "--mode",
            "offline",
            "--max-samples",
            "5",
            "--output-json",
            str(out_json),
            "--output-md",
            str(out_md),
        ]
    )

    assert exit_code == 0
    assert out_json.exists()
    assert out_md.exists()

    parsed = json.loads(out_json.read_text(encoding="utf-8"))
    assert parsed["dataset_name"] == "enterprise_rag_benchmark_v1"
    assert parsed["cost_summary"]["total_external_api_calls"] == 0
    assert set(parsed["strategy_results"].keys()) == {"vector_only", "hybrid", "hybrid_rerank"}


def test_cli_runner_rejects_unauthorized_external_mode(tmp_path: Path):
    # Should return exit code 2 without hitting external network when approval flags are absent
    exit_code = eval_cli_main(
        [
            "--mode",
            "gemini_judge",
            "--max-samples",
            "2",
        ]
    )
    assert exit_code == 2
