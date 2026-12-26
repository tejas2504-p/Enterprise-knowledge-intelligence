import logging
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Callable, Optional, Sequence

from app.core.config import settings
from app.evaluation.dataset import (
    OfflineEvaluationEmbedder,
    OfflineEvidenceGroundedGenerator,
    compute_dataset_sha256,
)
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
    EvaluationDataset,
    EvaluationReport,
    EvaluationRunConfig,
    QueryEvaluationResult,
    RetrievalStrategyConfig,
    StrategyAggregateMetrics,
    StrategyComparisonDelta,
)
from app.evaluation.ragas_adapter import (
    EvaluationBudgetError,
    EvaluationCostTracker,
    RagasEvaluationAdapter,
    validate_evaluation_privacy,
)
from app.models.rag import RagQueryRequest, RagQueryResponse
from app.services.chunking import TextChunker
from app.services.embedding_service import GeminiEmbeddingService, sanitize_error_message
from app.services.generation_service import GeminiGenerationService
from app.services.rag_query_service import RagQueryService
from app.services.reranker_service import CrossEncoderRerankerService
from app.services.vector_store import VectorStoreService

logger = logging.getLogger(__name__)


class _TimingGenerationProxy:
    """
    Transparent wrapper around a generation service recording exact LLM generation time
    spent per RagQueryService.execute_query execution cleanly without altering app internals.
    """

    def __init__(
        self,
        inner: Any,
        cost_tracker: EvaluationCostTracker,
        count_as_external_api: bool = False,
    ):
        self._inner = inner
        self._cost_tracker = cost_tracker
        self._count_as_external_api = count_as_external_api
        self.last_generation_ms: float = 0.0
        self.model_name = getattr(inner, "model_name", "unknown-model")

    def reset_timer(self) -> None:
        self.last_generation_ms = 0.0

    def generate_rag_answer(
        self,
        question: str,
        evidence_items: list[dict[str, Any]],
        system_instruction: Optional[str] = None,
    ) -> str:
        if self._count_as_external_api and evidence_items:
            self._cost_tracker.record_call("generation", count=1)
        t0 = time.perf_counter()
        try:
            return self._inner.generate_rag_answer(
                question=question,
                evidence_items=evidence_items,
                system_instruction=system_instruction,
            )
        finally:
            self.last_generation_ms += (time.perf_counter() - t0) * 1000.0


class _BudgetTrackedEmbedderProxy:
    """Records embedding calls against configurable evaluation API budgets."""

    def __init__(
        self,
        inner: Any,
        cost_tracker: EvaluationCostTracker,
        count_as_external_api: bool = False,
    ):
        self._inner = inner
        self._cost_tracker = cost_tracker
        self._count_as_external_api = count_as_external_api

    def embed_chunks(self, *args: Any, **kwargs: Any) -> Any:
        resp = self._inner.embed_chunks(*args, **kwargs)
        if self._count_as_external_api:
            calls = int(getattr(resp, "api_calls", 1) or 1)
            self._cost_tracker.record_call("embedding", count=max(1, calls), enforce_budget=False)
        return resp

    def embed_texts(self, *args: Any, **kwargs: Any) -> Any:
        if self._count_as_external_api:
            self._cost_tracker.record_call("embedding", count=1)
        return self._inner.embed_texts(*args, **kwargs)


def default_retrieval_strategies(
    top_k: int = 3,
    similarity_threshold: float = 0.25,
    rerank_candidate_count: int = 12,
    rerank_score_threshold: float = 0.35,
    include_query_understanding: bool = False,
) -> list[RetrievalStrategyConfig]:
    """Return the three core comparative retrieval configurations."""
    return [
        RetrievalStrategyConfig(
            name="vector_only",
            label="Vector-Only Retrieval",
            enable_hybrid_search=False,
            enable_reranking=False,
            enable_query_understanding=include_query_understanding,
            top_k=top_k,
            similarity_threshold=similarity_threshold,
            rerank_candidate_count=rerank_candidate_count,
            rerank_score_threshold=rerank_score_threshold,
        ),
        RetrievalStrategyConfig(
            name="hybrid",
            label="Hybrid Retrieval (Dense + BM25 RRF)",
            enable_hybrid_search=True,
            enable_reranking=False,
            enable_query_understanding=include_query_understanding,
            top_k=top_k,
            similarity_threshold=similarity_threshold,
            dense_weight=getattr(settings, "HYBRID_DENSE_WEIGHT", 0.65),
            sparse_weight=getattr(settings, "HYBRID_SPARSE_WEIGHT", 0.35),
            rrf_k=getattr(settings, "HYBRID_RRF_K", 60),
            rerank_candidate_count=rerank_candidate_count,
            rerank_score_threshold=rerank_score_threshold,
        ),
        RetrievalStrategyConfig(
            name="hybrid_rerank",
            label="Hybrid Retrieval + Reranking",
            enable_hybrid_search=True,
            enable_reranking=True,
            enable_query_understanding=include_query_understanding,
            top_k=top_k,
            similarity_threshold=similarity_threshold,
            dense_weight=getattr(settings, "HYBRID_DENSE_WEIGHT", 0.65),
            sparse_weight=getattr(settings, "HYBRID_SPARSE_WEIGHT", 0.35),
            rrf_k=getattr(settings, "HYBRID_RRF_K", 60),
            rerank_candidate_count=rerank_candidate_count,
            rerank_score_threshold=rerank_score_threshold,
        ),
    ]


class RagEvaluator:
    """
    End-to-end RAG evaluation orchestrator comparing retrieval strategies across all
    9 quality, reliability, and latency dimensions with strict privacy & API cost controls.
    """

    def __init__(
        self,
        embedding_service: Any = None,
        generation_service: Any = None,
        reranker_service: Optional[CrossEncoderRerankerService] = None,
        vector_store: Optional[VectorStoreService] = None,
        llm_judge: Optional[Callable[[str], str]] = None,
        ragas_adapter: Optional[RagasEvaluationAdapter] = None,
    ):
        self.custom_embedding_service = embedding_service
        self.custom_generation_service = generation_service
        self.custom_reranker_service = reranker_service
        self.custom_vector_store = vector_store
        self.custom_llm_judge = llm_judge
        self.ragas_adapter = ragas_adapter or RagasEvaluationAdapter()

    def _build_services(
        self,
        dataset: EvaluationDataset,
        config: EvaluationRunConfig,
        cost_tracker: EvaluationCostTracker,
    ) -> tuple[Any, Any, CrossEncoderRerankerService, VectorStoreService, Optional[Callable[[str], str]], EvaluationRunConfig]:
        resolved_cfg = config.model_copy()
        count_external = config.eval_mode in ("gemini_judge", "ragas")

        if self.custom_embedding_service is not None:
            raw_embed = self.custom_embedding_service
            resolved_cfg.embedding_provider = type(raw_embed).__name__
            resolved_cfg.embedding_model = getattr(raw_embed, "model_name", resolved_cfg.embedding_model)
            resolved_cfg.embedding_dimension = int(getattr(raw_embed, "dimension", resolved_cfg.embedding_dimension))
        elif config.eval_mode in ("gemini_judge", "ragas"):
            raw_embed = GeminiEmbeddingService(
                model_name=getattr(settings, "EVAL_EMBEDDING_MODEL", None) or settings.EMBEDDING_MODEL,
                dimension=settings.EMBEDDING_DIMENSION,
            )
            resolved_cfg.embedding_provider = "gemini"
            resolved_cfg.embedding_model = raw_embed.model_name
            resolved_cfg.embedding_dimension = raw_embed.dimension
        else:
            raw_embed = OfflineEvaluationEmbedder(dimension=64)
            raw_embed.register_dataset(dataset)
            resolved_cfg.embedding_provider = "offline_deterministic"
            resolved_cfg.embedding_model = raw_embed.model_name
            resolved_cfg.embedding_dimension = raw_embed.dimension

        embed_proxy = _BudgetTrackedEmbedderProxy(
            raw_embed, cost_tracker=cost_tracker, count_as_external_api=count_external
        )

        if self.custom_generation_service is not None:
            raw_gen = self.custom_generation_service
            resolved_cfg.generation_provider = type(raw_gen).__name__
            resolved_cfg.generation_model = getattr(raw_gen, "model_name", resolved_cfg.generation_model)
        elif config.eval_mode in ("gemini_judge", "ragas"):
            raw_gen = GeminiGenerationService(model_name=settings.GEMINI_GENERATION_MODEL)
            resolved_cfg.generation_provider = "gemini"
            resolved_cfg.generation_model = raw_gen.model_name
        else:
            raw_gen = OfflineEvidenceGroundedGenerator()
            resolved_cfg.generation_provider = "offline_extractive"
            resolved_cfg.generation_model = raw_gen.model_name

        gen_proxy = _TimingGenerationProxy(
            raw_gen, cost_tracker=cost_tracker, count_as_external_api=count_external
        )

        reranker = self.custom_reranker_service or CrossEncoderRerankerService(
            enabled=True,
            model_name=settings.RERANKER_MODEL,
            provider=settings.RERANKER_PROVIDER,
            candidate_count=settings.EVAL_RERANK_CANDIDATE_COUNT,
            score_threshold=settings.EVAL_RERANK_SCORE_THRESHOLD,
        )
        resolved_cfg.reranker_model = reranker.model_name
        resolved_cfg.reranker_provider = reranker._resolve_provider() if hasattr(reranker, "_resolve_provider") else reranker.provider

        vs = self.custom_vector_store or VectorStoreService(
            url=":memory:",
            collection_name=f"eval_rag_{uuid.uuid4().hex[:8]}",
            dimension=resolved_cfg.embedding_dimension,
            distance="Cosine",
            model_name=resolved_cfg.embedding_model,
        )

        judge_fn = self.custom_llm_judge
        if judge_fn is not None:
            resolved_cfg.judge_model = getattr(judge_fn, "__name__", "custom-llm-judge")
        elif config.eval_mode == "gemini_judge":
            judge_model_name = settings.EVAL_JUDGE_MODEL or settings.GEMINI_GENERATION_MODEL
            judge_svc = GeminiGenerationService(model_name=judge_model_name, temperature=0.0, max_output_tokens=256)
            resolved_cfg.judge_model = judge_svc.model_name

            def _gemini_judge(prompt: str) -> str:
                cost_tracker.record_call("judge", count=1)
                client = judge_svc.get_client()
                from google.genai import types

                resp = client.models.generate_content(
                    model=judge_svc.model_name,
                    contents=prompt,
                    config=types.GenerateContentConfig(temperature=0.0, max_output_tokens=256),
                )
                return getattr(resp, "text", "") or ""

            judge_fn = _gemini_judge
        else:
            resolved_cfg.judge_model = "deterministic-nli-judge-v1"

        return embed_proxy, gen_proxy, reranker, vs, judge_fn, resolved_cfg

    def _seed_vector_store(
        self,
        dataset: EvaluationDataset,
        embed_proxy: Any,
        vs: VectorStoreService,
        chunk_size: int = 800,
    ) -> None:
        vs.ensure_collection(allow_recreate=True)
        chunker = TextChunker(chunk_size=chunk_size, chunk_overlap=120)

        for doc in dataset.documents:
            eff_kb_id = (
                doc.knowledge_base_id
                if "knowledge_base_id" in doc.model_fields_set
                else dataset.knowledge_base_id
            )
            eff_org_id = (
                doc.organization_id
                if "organization_id" in doc.model_fields_set
                else dataset.organization_id
            )
            chunks = chunker.chunk_text(
                text=doc.text,
                document_id=doc.document_id,
                knowledge_base_id=eff_kb_id,
                filename=doc.filename,
                department=doc.department,
                organization_id=eff_org_id,
                page_count=doc.page_number,
                custom_metadata={"visibility": doc.visibility, "title": doc.title or doc.filename},
            )
            if not chunks:
                continue
            for c in chunks:
                c.page_number = doc.page_number
            embed_resp = embed_proxy.embed_chunks(
                chunks=chunks,
                document_id=doc.document_id,
                knowledge_base_id=eff_kb_id,
                title=doc.title or doc.filename,
            )
            vs.upsert_chunks(
                chunks=embed_resp.embeddings,
                document_id=doc.document_id,
                knowledge_base_id=eff_kb_id,
                organization_id=eff_org_id,
                department=doc.department,
                filename=doc.filename,
                title=doc.title or doc.filename,
            )

    @staticmethod
    def _compute_aggregates(
        strategy: RetrievalStrategyConfig,
        query_results: Sequence[QueryEvaluationResult],
        ragas_status: Any,
    ) -> StrategyAggregateMetrics:
        total = len(query_results)
        answerable = [r for r in query_results if r.answerable]
        unanswerable = [r for r in query_results if not r.answerable]

        def _mean(vals: Sequence[float]) -> float:
            return round(sum(vals) / len(vals), 4) if vals else 0.0

        ans_count = len(answerable)
        unans_count = len(unanswerable)

        unanswerable_refused = sum(1 for r in unanswerable if r.insufficient_evidence_handled)
        false_refusals = sum(1 for r in answerable if r.insufficient_evidence_flag)
        total_insuff_handled = sum(1 for r in query_results if r.insufficient_evidence_handled)

        return StrategyAggregateMetrics(
            strategy=strategy,
            total_queries=total,
            answerable_queries=ans_count,
            unanswerable_queries=unans_count,
            retrieval_relevance_mrr=_mean([r.retrieval_relevance for r in answerable]),
            ndcg_at_k=_mean([r.ndcg_at_k for r in answerable]),
            hit_at_1=_mean([r.hit_at_1 for r in answerable]),
            hit_at_k=_mean([r.hit_at_k for r in answerable]),
            context_precision=_mean([r.context_precision for r in answerable]),
            context_recall=_mean([r.context_recall for r in answerable]),
            answer_faithfulness=_mean([r.answer_faithfulness for r in query_results]),
            answer_relevance=_mean([r.answer_relevance for r in query_results]),
            citation_accuracy=_mean([r.citation_accuracy for r in answerable]),
            citation_precision=_mean([r.citation_precision for r in answerable]),
            citation_recall=_mean([r.citation_recall for r in answerable]),
            fabricated_citation_count=sum(1 for r in query_results if r.has_fabricated_citation),
            insufficient_evidence_accuracy=round(total_insuff_handled / total, 4) if total else 0.0,
            unanswerable_refusal_rate=round(unanswerable_refused / unans_count, 4) if unans_count else 1.0,
            false_refusal_rate=round(false_refusals / ans_count, 4) if ans_count else 0.0,
            retrieval_latency=compute_latency_stats([r.retrieval_latency_ms for r in query_results]),
            generation_latency=compute_latency_stats([r.generation_latency_ms for r in query_results]),
            total_latency=compute_latency_stats([r.total_latency_ms for r in query_results]),
            ragas_status=ragas_status,
        )

    @staticmethod
    def _compute_comparisons(
        results_by_name: dict[str, StrategyAggregateMetrics],
    ) -> list[StrategyComparisonDelta]:
        pairs = [
            ("vector_only", "hybrid"),
            ("hybrid", "hybrid_rerank"),
            ("vector_only", "hybrid_rerank"),
        ]
        deltas: list[StrategyComparisonDelta] = []
        for base_name, cand_name in pairs:
            base = results_by_name.get(base_name)
            cand = results_by_name.get(cand_name)
            if base is None or cand is None:
                continue
            deltas.append(
                StrategyComparisonDelta(
                    baseline_strategy=base_name,
                    candidate_strategy=cand_name,
                    retrieval_relevance_delta=round(cand.retrieval_relevance_mrr - base.retrieval_relevance_mrr, 4),
                    ndcg_at_k_delta=round(cand.ndcg_at_k - base.ndcg_at_k, 4),
                    hit_at_1_delta=round(cand.hit_at_1 - base.hit_at_1, 4),
                    context_precision_delta=round(cand.context_precision - base.context_precision, 4),
                    context_recall_delta=round(cand.context_recall - base.context_recall, 4),
                    answer_faithfulness_delta=round(cand.answer_faithfulness - base.answer_faithfulness, 4),
                    answer_relevance_delta=round(cand.answer_relevance - base.answer_relevance, 4),
                    citation_accuracy_delta=round(cand.citation_accuracy - base.citation_accuracy, 4),
                    insufficient_evidence_accuracy_delta=round(
                        cand.insufficient_evidence_accuracy - base.insufficient_evidence_accuracy, 4
                    ),
                    retrieval_latency_mean_delta_ms=round(
                        cand.retrieval_latency.mean_ms - base.retrieval_latency.mean_ms, 2
                    ),
                    generation_latency_mean_delta_ms=round(
                        cand.generation_latency.mean_ms - base.generation_latency.mean_ms, 2
                    ),
                )
            )
        return deltas

    async def evaluate_dataset(
        self,
        dataset: EvaluationDataset,
        config: Optional[EvaluationRunConfig] = None,
        strategies: Optional[Sequence[RetrievalStrategyConfig]] = None,
    ) -> EvaluationReport:
        """Execute end-to-end comparative evaluation across retrieval configurations."""
        cfg = config or EvaluationRunConfig()
        validate_evaluation_privacy(dataset, cfg)

        cost_tracker = EvaluationCostTracker(max_api_calls=cfg.max_api_calls)
        embed_proxy, gen_proxy, reranker, vs, judge_fn, resolved_cfg = self._build_services(
            dataset=dataset,
            config=cfg,
            cost_tracker=cost_tracker,
        )

        self._seed_vector_store(dataset, embed_proxy=embed_proxy, vs=vs)

        # Instrument RagQueryService with retrieval-context capture on top of execute_query
        doc_text_lookup = {d.document_id: d.text for d in dataset.documents}
        strategy_list = list(
            strategies
            or default_retrieval_strategies(
                top_k=settings.EVAL_TOP_K,
                similarity_threshold=settings.EVAL_SIMILARITY_THRESHOLD,
                rerank_candidate_count=settings.EVAL_RERANK_CANDIDATE_COUNT,
                rerank_score_threshold=settings.EVAL_RERANK_SCORE_THRESHOLD,
            )
        )

        bounded_questions = dataset.questions[: max(1, cfg.max_samples)]
        rag_service = RagQueryService(
            vector_store=vs,
            embedding_service=embed_proxy,
            generation_service=gen_proxy,
            reranker_service=reranker,
        )

        # Wrap generation proxy to also inspect the exact surviving evidence_items sent per query
        captured_evidence: list[dict[str, Any]] = []
        orig_gen = gen_proxy.generate_rag_answer

        def _capturing_gen(
            question: str,
            evidence_items: list[dict[str, Any]],
            system_instruction: Optional[str] = None,
        ) -> str:
            captured_evidence.clear()
            captured_evidence.extend(evidence_items)
            return orig_gen(
                question=question,
                evidence_items=evidence_items,
                system_instruction=system_instruction,
            )

        gen_proxy.generate_rag_answer = _capturing_gen  # type: ignore[method-assign]

        results_by_name: dict[str, StrategyAggregateMetrics] = {}
        per_strategy_queries: dict[str, list[QueryEvaluationResult]] = {}
        notes: list[str] = []

        for strat in strategy_list:
            query_results: list[QueryEvaluationResult] = []
            ragas_input_rows: list[dict[str, Any]] = []

            for q_item in bounded_questions:
                captured_evidence.clear()
                gen_proxy.reset_timer()

                req = RagQueryRequest(
                    question=q_item.question,
                    knowledgeBaseId=dataset.knowledge_base_id,
                    conversation_history=q_item.conversation_history,
                    enable_hybrid_search=strat.enable_hybrid_search,
                    enable_reranking=strat.enable_reranking,
                    enable_query_understanding=strat.enable_query_understanding,
                    top_k=strat.top_k,
                    similarity_threshold=strat.similarity_threshold,
                    dense_weight=strat.dense_weight,
                    sparse_weight=strat.sparse_weight,
                    rrf_k=strat.rrf_k,
                    rerank_candidate_count=strat.rerank_candidate_count,
                    rerank_score_threshold=strat.rerank_score_threshold,
                )

                t0 = time.perf_counter()
                try:
                    rag_resp: RagQueryResponse = await rag_service.execute_query(
                        request=req,
                        db=None,
                        user_id="eval_benchmark_runner",
                        user_role="user",
                        organization_id=dataset.organization_id,
                    )
                except EvaluationBudgetError as budget_exc:
                    notes.append(f"Stopped strategy '{strat.name}' early: {sanitize_error_message(budget_exc)}")
                    break
                total_ms = (time.perf_counter() - t0) * 1000.0
                gen_ms = gen_proxy.last_generation_ms
                retrieval_ms = max(0.0, total_ms - gen_ms)

                # Inspect exact retrieved chunks passed into generation (or citations if none captured)
                if captured_evidence:
                    retrieved_pairs = [
                        (str(item.get("document_id", "")), str(item.get("text", "")))
                        for item in captured_evidence
                    ]
                else:
                    retrieved_pairs = [
                        (c.document_id, c.excerpt or doc_text_lookup.get(c.document_id, ""))
                        for c in rag_resp.citations
                    ]
                retrieved_doc_ids = [doc_id for doc_id, _ in retrieved_pairs if doc_id]
                retrieved_texts = [txt for _, txt in retrieved_pairs if txt]

                ret_scores = compute_retrieval_metrics(
                    retrieved_items=retrieved_pairs,
                    relevant_document_ids=q_item.relevant_document_ids,
                    expected_passages=q_item.expected_evidence_passages,
                    k=strat.top_k,
                    answerable=q_item.answerable,
                )
                ctx_prec = compute_context_precision(
                    retrieved_items=retrieved_pairs,
                    relevant_document_ids=q_item.relevant_document_ids,
                    expected_passages=q_item.expected_evidence_passages,
                    k=strat.top_k,
                    answerable=q_item.answerable,
                )
                ctx_rec = compute_context_recall(
                    retrieved_items=retrieved_pairs,
                    relevant_document_ids=q_item.relevant_document_ids,
                    expected_passages=q_item.expected_evidence_passages,
                    answerable=q_item.answerable,
                )
                faith = compute_answer_faithfulness(
                    answer=rag_resp.answer,
                    retrieved_texts=retrieved_texts,
                    insufficient_evidence_flag=rag_resp.metadata.insufficient_evidence,
                    llm_judge=judge_fn,
                )
                rel_ans = compute_answer_relevance(
                    question=q_item.question,
                    answer=rag_resp.answer,
                    expected_answer=q_item.expected_answer,
                    answerable=q_item.answerable,
                    insufficient_evidence_flag=rag_resp.metadata.insufficient_evidence,
                    llm_judge=judge_fn,
                )
                cit_eval = compute_citation_accuracy(
                    citations=rag_resp.citations,
                    expected_citations=q_item.expected_citations,
                    relevant_document_ids=q_item.relevant_document_ids,
                    retrieved_document_ids=retrieved_doc_ids,
                    answerable=q_item.answerable,
                )
                insuff_ok = evaluate_insufficient_evidence_compliance(
                    answer=rag_resp.answer,
                    insufficient_evidence_flag=rag_resp.metadata.insufficient_evidence,
                    citations_count=len(rag_resp.citations),
                    answerable=q_item.answerable,
                )

                qr = QueryEvaluationResult(
                    question_id=q_item.question_id,
                    question=q_item.question,
                    category=q_item.category,
                    answerable=q_item.answerable,
                    strategy_name=strat.name,
                    retrieved_document_ids=retrieved_doc_ids,
                    retrieved_scores=[c.score for c in rag_resp.citations],
                    cited_document_ids=[c.document_id for c in rag_resp.citations],
                    answer=rag_resp.answer,
                    insufficient_evidence_flag=rag_resp.metadata.insufficient_evidence,
                    retrieval_relevance=ret_scores["mrr_at_k"],
                    ndcg_at_k=ret_scores["ndcg_at_k"],
                    hit_at_1=ret_scores["hit_at_1"],
                    hit_at_k=ret_scores["hit_at_k"],
                    context_precision=ctx_prec,
                    context_recall=ctx_rec,
                    answer_faithfulness=faith,
                    answer_relevance=rel_ans,
                    citation_accuracy=cit_eval["accuracy"],
                    citation_precision=cit_eval["precision"],
                    citation_recall=cit_eval["recall"],
                    has_fabricated_citation=cit_eval["has_fabricated_citation"],
                    insufficient_evidence_handled=insuff_ok,
                    retrieval_latency_ms=round(retrieval_ms, 2),
                    generation_latency_ms=round(gen_ms, 2),
                    total_latency_ms=round(total_ms, 2),
                )
                query_results.append(qr)
                ragas_input_rows.append(
                    {
                        "question": q_item.question,
                        "answer": rag_resp.answer,
                        "retrieved_contexts": retrieved_texts,
                        "expected_answer": q_item.expected_answer,
                    }
                )

            ragas_status = self.ragas_adapter.evaluate_strategy(
                samples=ragas_input_rows,
                query_results=query_results,
                dataset=dataset,
                config=resolved_cfg,
                cost_tracker=cost_tracker,
            )

            agg = self._compute_aggregates(strat, query_results, ragas_status=ragas_status)
            results_by_name[strat.name] = agg
            per_strategy_queries[strat.name] = query_results

        comparisons = self._compute_comparisons(results_by_name)
        return EvaluationReport(
            run_id=f"eval_{uuid.uuid4().hex[:10]}",
            timestamp_utc=datetime.now(timezone.utc).isoformat(),
            dataset_name=dataset.name,
            dataset_version=dataset.version,
            dataset_sha256=compute_dataset_sha256(dataset),
            dataset_counts={
                "documents": len(dataset.documents),
                "questions_total": len(bounded_questions),
                "answerable_questions": sum(1 for q in bounded_questions if q.answerable),
                "unanswerable_questions": sum(1 for q in bounded_questions if not q.answerable),
            },
            configuration=resolved_cfg,
            cost_summary=cost_tracker.summary,
            strategy_results=results_by_name,
            comparisons=comparisons,
            per_strategy_queries=per_strategy_queries,
            notes=notes,
        )


def format_markdown_report(report: EvaluationReport) -> str:
    """Render an objective Markdown evaluation report directly from measured report data."""
    cfg = report.configuration
    lines: list[str] = [
        f"# RAG Evaluation Report (`{report.run_id}`)",
        "",
        f"- **Timestamp (UTC)**: `{report.timestamp_utc}`",
        f"- **Dataset**: `{report.dataset_name}` v`{report.dataset_version}` (`sha256: {report.dataset_sha256[:12]}...`)",
        f"- **Counts**: {report.dataset_counts.get('documents', 0)} documents | "
        f"{report.dataset_counts.get('questions_total', 0)} questions "
        f"({report.dataset_counts.get('answerable_questions', 0)} answerable, "
        f"{report.dataset_counts.get('unanswerable_questions', 0)} unanswerable)",
        f"- **Evaluation Mode**: `{cfg.eval_mode}`",
        f"- **Embedding Model**: `{cfg.embedding_model}` (`{cfg.embedding_provider}`, dim={cfg.embedding_dimension})",
        f"- **Generation Model**: `{cfg.generation_model}` (`{cfg.generation_provider}`)",
        f"- **Reranker Model**: `{cfg.reranker_model}` (`{cfg.reranker_provider}`)",
        f"- **Judge / Evaluator**: `{cfg.judge_model}`",
        f"- **External API Calls Used**: {report.cost_summary.total_external_api_calls} / {report.cost_summary.max_api_calls} "
        f"(external allowed={cfg.allow_external_evaluation}, approved={cfg.external_evaluation_approved}, private external={cfg.allow_private_documents_external})",
        "",
        "## Strategy Comparison Summary",
        "",
        "| Metric | " + " | ".join(r.strategy.label for r in report.strategy_results.values()) + " |",
        "|---|" + "|".join("---:" for _ in report.strategy_results.values()) + "|",
    ]

    strategies = list(report.strategy_results.values())
    metric_rows = [
        ("Retrieval Relevance (MRR@k)", lambda s: f"{s.retrieval_relevance_mrr:.4f}"),
        ("NDCG@k", lambda s: f"{s.ndcg_at_k:.4f}"),
        ("Hit@1", lambda s: f"{s.hit_at_1:.4f}"),
        ("Hit@k", lambda s: f"{s.hit_at_k:.4f}"),
        ("Context Precision", lambda s: f"{s.context_precision:.4f}"),
        ("Context Recall", lambda s: f"{s.context_recall:.4f}"),
        ("Answer Faithfulness", lambda s: f"{s.answer_faithfulness:.4f}"),
        ("Answer Relevance", lambda s: f"{s.answer_relevance:.4f}"),
        ("Citation Accuracy (F1)", lambda s: f"{s.citation_accuracy:.4f}"),
        ("Fabricated Citations", lambda s: f"{s.fabricated_citation_count}"),
        ("Insufficient-Evidence Accuracy", lambda s: f"{s.insufficient_evidence_accuracy:.4f}"),
        ("Unanswerable Refusal Rate", lambda s: f"{s.unanswerable_refusal_rate:.4f}"),
        ("False Refusal Rate", lambda s: f"{s.false_refusal_rate:.4f}"),
        ("Retrieval Latency Mean (ms)", lambda s: f"{s.retrieval_latency.mean_ms:.2f}"),
        ("Retrieval Latency p95 (ms)", lambda s: f"{s.retrieval_latency.p95_ms:.2f}"),
        ("Generation Latency Mean (ms)", lambda s: f"{s.generation_latency.mean_ms:.2f}"),
        ("Total Latency Mean (ms)", lambda s: f"{s.total_latency.mean_ms:.2f}"),
    ]

    for label, fmt in metric_rows:
        lines.append(f"| {label} | " + " | ".join(fmt(s) for s in strategies) + " |")

    if report.comparisons:
        lines.extend(["", "## Measured Strategy Deltas", ""])
        lines.extend([
            "| Comparison | MRR Delta | Hit@1 Delta | Ctx Prec Delta | Ctx Rec Delta | Faithfulness Delta | Answer Rel Delta | Citation Acc Delta | Insuff-Evid Delta | Ret Lat Delta (ms) | Gen Lat Delta (ms) |",
            "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
        ])
        for d in report.comparisons:
            lines.append(
                f"| `{d.candidate_strategy}` vs `{d.baseline_strategy}` | "
                f"{d.retrieval_relevance_delta:+.4f} | "
                f"{d.hit_at_1_delta:+.4f} | "
                f"{d.context_precision_delta:+.4f} | "
                f"{d.context_recall_delta:+.4f} | "
                f"{d.answer_faithfulness_delta:+.4f} | "
                f"{d.answer_relevance_delta:+.4f} | "
                f"{d.citation_accuracy_delta:+.4f} | "
                f"{d.insufficient_evidence_accuracy_delta:+.4f} | "
                f"{d.retrieval_latency_mean_delta_ms:+.2f} | "
                f"{d.generation_latency_mean_delta_ms:+.2f} |"
            )

    lines.extend(["", "## Ragas Adapter Status", ""])
    for name, s in report.strategy_results.items():
        rs = s.ragas_status
        agg_str = f" | scores={rs.aggregate_scores}" if rs.aggregate_scores else ""
        lines.append(
            f"- **{name}**: installed={rs.package_installed}, executed={rs.executed}, "
            f"blocked_privacy={rs.blocked_by_privacy_policy} — {rs.reason}{agg_str}"
        )

    if report.notes:
        lines.extend(["", "## Run Notes", ""])
        for n in report.notes:
            lines.append(f"- {n}")

    lines.extend(["", "## Per-Query Breakdown (`hybrid_rerank` or latest)", ""])
    detail_key = "hybrid_rerank" if "hybrid_rerank" in report.per_strategy_queries else next(iter(report.per_strategy_queries), None)
    if detail_key:
        lines.extend([
            "| ID | Category | Answerable | Retrieved Docs | Cited Docs | MRR | Ctx Prec | Ctx Rec | Faithfulness | Ans Rel | Citation Acc | Insuff OK | Ret (ms) | Gen (ms) |",
            "|---|---|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
        ])
        for q in report.per_strategy_queries[detail_key]:
            lines.append(
                f"| {q.question_id} | {q.category} | {'Yes' if q.answerable else 'No'} | "
                f"{', '.join(q.retrieved_document_ids) or '-'} | {', '.join(q.cited_document_ids) or '-'} | "
                f"{q.retrieval_relevance:.2f} | {q.context_precision:.2f} | {q.context_recall:.2f} | "
                f"{q.answer_faithfulness:.2f} | {q.answer_relevance:.2f} | {q.citation_accuracy:.2f} | "
                f"{'PASS' if q.insufficient_evidence_handled else 'FAIL'} | "
                f"{q.retrieval_latency_ms:.2f} | {q.generation_latency_ms:.2f} |"
            )

    return "\n".join(lines) + "\n"
