from typing import Optional
from pydantic import BaseModel, Field, model_validator
from app.models.query_understanding import ConversationTurn, QueryUnderstandingSummary
from app.models.reranker import RerankingMetadata


class RagQueryRequest(BaseModel):
    """Request schema for RAG Question-Answering pipeline."""
    question: str = Field(..., min_length=1, description="The user's question to answer from knowledge base context")
    knowledgeBaseId: str = Field(..., min_length=1, description="The knowledge base ID to query")
    conversationId: Optional[str] = Field(None, description="Optional conversation tracking identifier")
    conversation_history: list[ConversationTurn] = Field(
        default_factory=list,
        description="Optional bounded prior conversation turns for follow-up resolution",
    )
    conversation_summary: Optional[str] = Field(
        None,
        max_length=2000,
        description="Optional compact summary of older conversation turns beyond the active history window",
    )
    enable_query_understanding: Optional[bool] = Field(
        None,
        description="Optional per-request override for Phase 4 query understanding and rewriting",
    )
    enable_hybrid_search: Optional[bool] = Field(
        None,
        description="Optional override to enable or disable BM25 + dense vector hybrid search",
    )
    enable_reranking: Optional[bool] = Field(
        None,
        description="Optional override to enable or disable cross-encoder reranking of candidate chunks",
    )
    rerank_candidate_count: Optional[int] = Field(
        None,
        ge=1,
        le=100,
        description="Optional override for maximum candidate chunks passed into the reranker",
    )
    rerank_score_threshold: Optional[float] = Field(
        None,
        ge=0.0,
        le=1.0,
        description="Optional override for minimum reranker relevance score threshold",
    )
    dense_weight: Optional[float] = Field(
        None,
        ge=0.0,
        le=10.0,
        description="Optional override for dense semantic vector weight in RRF fusion",
    )
    sparse_weight: Optional[float] = Field(
        None,
        ge=0.0,
        le=10.0,
        description="Optional override for sparse BM25 keyword weight in RRF fusion",
    )
    rrf_k: Optional[int] = Field(
        None,
        ge=1,
        le=1000,
        description="Optional override for Reciprocal Rank Fusion constant k",
    )
    top_k: Optional[int] = Field(None, ge=1, le=20, description="Optional override for maximum retrieved chunks")
    similarity_threshold: Optional[float] = Field(None, ge=0.0, le=1.0, description="Optional override for minimum vector similarity threshold")

    @model_validator(mode="after")
    def _validate_weights(self) -> "RagQueryRequest":
        if (
            self.dense_weight is not None
            and self.sparse_weight is not None
            and self.dense_weight == 0.0
            and self.sparse_weight == 0.0
        ):
            raise ValueError("dense_weight and sparse_weight cannot both be zero")
        return self


class Citation(BaseModel):
    """Evidence citation grounding an assertion in the generated answer."""
    document_id: str
    filename: Optional[str] = None
    chunk_id: Optional[str] = None
    page_number: Optional[int] = None
    excerpt: str = Field(..., description="Relevant text excerpt from the retrieved document chunk")
    score: float = Field(..., description="Relevance score (cosine similarity or normalized RRF hybrid score)")
    dense_score: Optional[float] = Field(None, description="Dense cosine similarity score when retrieved semantically")
    sparse_score: Optional[float] = Field(None, description="Sparse BM25/IDF score when retrieved via keyword search")
    rerank_score: Optional[float] = Field(None, description="Normalized cross-encoder relevance score in [0, 1]")
    retrieval_sources: list[str] = Field(
        default_factory=list,
        description="Retrieval channels contributing this chunk (e.g., dense, sparse)",
    )


class HybridRetrievalMetadata(BaseModel):
    """Telemetry summarizing hybrid search configuration and channel match counts."""
    enabled: bool
    dense_weight: float
    sparse_weight: float
    rrf_k: int
    dense_hits: int = 0
    sparse_hits: int = 0
    fused_hits: int = 0


class RagRetrievalMetadata(BaseModel):
    """Metadata regarding retrieval quality, evidence sufficiency, and execution."""
    knowledge_base_id: str
    chunks_retrieved: int
    chunks_used: int
    model: str
    similarity_threshold: float
    insufficient_evidence: bool = False
    no_indexed_documents: bool = False
    indexed_documents: Optional[int] = None
    query_understanding: Optional[QueryUnderstandingSummary] = None
    hybrid_search: Optional[HybridRetrievalMetadata] = None
    reranking: Optional[RerankingMetadata] = None


class RagQueryResponse(BaseModel):
    """Structured response schema returned by POST /api/rag/query."""
    answer: str
    citations: list[Citation] = Field(default_factory=list)
    metadata: RagRetrievalMetadata
    conversationId: Optional[str] = None
