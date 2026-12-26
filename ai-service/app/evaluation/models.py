from typing import Any, Literal, Optional
from pydantic import BaseModel, Field

from app.models.query_understanding import ConversationTurn


class ExpectedCitationReference(BaseModel):
    """Expected source citation metadata used to grade citation accuracy."""

    document_id: str
    filename: Optional[str] = None
    page_number: Optional[int] = None
    required_excerpt_terms: list[str] = Field(default_factory=list)


class EvaluationCorpusDocument(BaseModel):
    """Single source document/chunk ingested into the evaluation Qdrant collection."""

    document_id: str
    knowledge_base_id: str = "kb_eval_enterprise"
    organization_id: str = "org_eval_synthetic"
    department: Optional[str] = None
    filename: str
    title: Optional[str] = None
    page_number: int = 1
    visibility: Literal["public", "private", "restricted"] = "public"
    contains_private_data: bool = False
    text: str = Field(..., min_length=1)
    topic_vector: Optional[list[float]] = None


class EvaluationQuestionItem(BaseModel):
    """Labeled benchmark question with expected ground truth & evidence references."""

    question_id: str
    question: str = Field(..., min_length=1)
    expected_answer: str
    relevant_document_ids: list[str] = Field(default_factory=list)
    expected_evidence_passages: list[str] = Field(default_factory=list)
    expected_citations: list[ExpectedCitationReference] = Field(default_factory=list)
    answerable: bool = True
    category: str = "general"
    conversation_history: list[ConversationTurn] = Field(default_factory=list)
    query_vector: Optional[list[float]] = None


class EvaluationDataset(BaseModel):
    """Labeled evaluation dataset bundle with privacy classification."""

    name: str = "enterprise_rag_benchmark_v1"
    version: str = "1.0.0"
    description: str = "Labeled enterprise RAG benchmark corpus covering semantic, exact-identifier, policy, multi-part, and unanswerable queries."
    contains_private_documents: bool = False
    knowledge_base_id: str = "kb_eval_enterprise"
    organization_id: str = "org_eval_synthetic"
    documents: list[EvaluationCorpusDocument] = Field(default_factory=list)
    questions: list[EvaluationQuestionItem] = Field(default_factory=list)


class RetrievalStrategyConfig(BaseModel):
    """Retrieval configuration for an evaluated pipeline variant."""

    name: Literal["vector_only", "hybrid", "hybrid_rerank"] | str
    label: str
    enable_hybrid_search: bool
    enable_reranking: bool
    enable_query_understanding: bool = False
    top_k: int = Field(default=3, ge=1, le=20)
    similarity_threshold: float = Field(default=0.25, ge=0.0, le=1.0)
    dense_weight: float = Field(default=0.65, ge=0.0, le=10.0)
    sparse_weight: float = Field(default=0.35, ge=0.0, le=10.0)
    rrf_k: int = Field(default=60, ge=1, le=1000)
    rerank_candidate_count: int = Field(default=12, ge=1, le=100)
    rerank_score_threshold: float = Field(default=0.35, ge=0.0, le=1.0)


class EvaluationRunConfig(BaseModel):
    """Exact model, cost, and privacy configuration recorded in every evaluation report."""

    eval_mode: Literal["offline", "mock", "gemini_judge", "ragas"] = "offline"
    embedding_provider: str = "offline_deterministic"
    embedding_model: str = "offline-topic-lexical-64d"
    embedding_dimension: int = 64
    generation_provider: str = "offline_extractive"
    generation_model: str = "offline-extractive-synthesizer-v1"
    judge_model: str = "deterministic-nli-judge-v1"
    reranker_model: str = "cross-encoder/ms-marco-MiniLM-L-6-v2"
    reranker_provider: str = "auto"
    allow_external_evaluation: bool = False
    external_evaluation_approved: bool = False
    allow_private_documents_external: bool = False
    max_samples: int = 50
    max_api_calls: int = 100
    include_ragas_when_available: bool = True


class CostSummary(BaseModel):
    """Tracks evaluation API usage against configured cost budgets."""

    embedding_calls: int = 0
    generation_calls: int = 0
    judge_calls: int = 0
    ragas_calls: int = 0
    total_external_api_calls: int = 0
    max_api_calls: int = 100
    budget_exhausted: bool = False


class RagasIntegrationStatus(BaseModel):
    """Records whether Ragas executed, was mocked, or fell back safely."""

    package_installed: bool = False
    compatible: bool = False
    executed: bool = False
    blocked_by_privacy_policy: bool = False
    reason: str = "Not requested"
    aggregate_scores: dict[str, Optional[float]] = Field(default_factory=dict)


class QueryEvaluationResult(BaseModel):
    """Detailed per-question measurement across all 9 required RAG metrics."""

    question_id: str
    question: str
    category: str
    answerable: bool
    strategy_name: str

    # Pipeline outputs (kept structured & safe)
    retrieved_document_ids: list[str] = Field(default_factory=list)
    retrieved_scores: list[float] = Field(default_factory=list)
    cited_document_ids: list[str] = Field(default_factory=list)
    answer: str
    insufficient_evidence_flag: bool = False

    # 9 Core Evaluation Metrics
    retrieval_relevance: float = 0.0  # MRR@k / graded relevance in [0, 1]
    ndcg_at_k: float = 0.0
    hit_at_1: float = 0.0
    hit_at_k: float = 0.0
    context_precision: float = 0.0
    context_recall: float = 0.0
    answer_faithfulness: float = 0.0
    answer_relevance: float = 0.0
    citation_accuracy: float = 0.0
    citation_precision: float = 0.0
    citation_recall: float = 0.0
    has_fabricated_citation: bool = False
    insufficient_evidence_handled: bool = True
    retrieval_latency_ms: float = 0.0
    generation_latency_ms: float = 0.0
    total_latency_ms: float = 0.0

    # Optional Ragas per-sample scores when executed
    ragas_scores: dict[str, Optional[float]] = Field(default_factory=dict)
    metric_notes: list[str] = Field(default_factory=list)


class LatencyStats(BaseModel):
    """Latency percentiles and bounds in milliseconds."""

    mean_ms: float = 0.0
    p50_ms: float = 0.0
    p95_ms: float = 0.0
    min_ms: float = 0.0
    max_ms: float = 0.0


class StrategyAggregateMetrics(BaseModel):
    """Aggregated evaluation summary for a single retrieval strategy."""

    strategy: RetrievalStrategyConfig
    total_queries: int = 0
    answerable_queries: int = 0
    unanswerable_queries: int = 0

    # Mean quality scores across relevant slice (answerable for retrieval/citations, all for faithfulness/relevance/refusal)
    retrieval_relevance_mrr: float = 0.0
    ndcg_at_k: float = 0.0
    hit_at_1: float = 0.0
    hit_at_k: float = 0.0
    context_precision: float = 0.0
    context_recall: float = 0.0
    answer_faithfulness: float = 0.0
    answer_relevance: float = 0.0
    citation_accuracy: float = 0.0
    citation_precision: float = 0.0
    citation_recall: float = 0.0
    fabricated_citation_count: int = 0

    insufficient_evidence_accuracy: float = 0.0
    unanswerable_refusal_rate: float = 0.0
    false_refusal_rate: float = 0.0

    retrieval_latency: LatencyStats = Field(default_factory=LatencyStats)
    generation_latency: LatencyStats = Field(default_factory=LatencyStats)
    total_latency: LatencyStats = Field(default_factory=LatencyStats)

    ragas_status: RagasIntegrationStatus = Field(default_factory=RagasIntegrationStatus)


class StrategyComparisonDelta(BaseModel):
    """Measured arithmetic delta between two evaluated retrieval strategies."""

    baseline_strategy: str
    candidate_strategy: str
    retrieval_relevance_delta: float = 0.0
    ndcg_at_k_delta: float = 0.0
    hit_at_1_delta: float = 0.0
    context_precision_delta: float = 0.0
    context_recall_delta: float = 0.0
    answer_faithfulness_delta: float = 0.0
    answer_relevance_delta: float = 0.0
    citation_accuracy_delta: float = 0.0
    insufficient_evidence_accuracy_delta: float = 0.0
    retrieval_latency_mean_delta_ms: float = 0.0
    generation_latency_mean_delta_ms: float = 0.0


class EvaluationReport(BaseModel):
    """Complete reproducible RAG Evaluation Report."""

    run_id: str
    timestamp_utc: str
    dataset_name: str
    dataset_version: str
    dataset_sha256: str
    dataset_counts: dict[str, int] = Field(default_factory=dict)
    configuration: EvaluationRunConfig
    cost_summary: CostSummary = Field(default_factory=CostSummary)
    strategy_results: dict[str, StrategyAggregateMetrics] = Field(default_factory=dict)
    comparisons: list[StrategyComparisonDelta] = Field(default_factory=list)
    per_strategy_queries: dict[str, list[QueryEvaluationResult]] = Field(default_factory=dict)
    notes: list[str] = Field(default_factory=list)
