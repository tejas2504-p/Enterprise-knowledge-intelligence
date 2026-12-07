from typing import Optional
from pydantic import BaseModel, Field

from app.models.vector_store import VectorSearchResult


class RerankingMetadata(BaseModel):
    """Telemetry summarizing cross-encoder reranking execution and latency."""
    enabled: bool
    model: str
    provider: str
    candidates_considered: int = 0
    candidates_kept: int = 0
    candidates_filtered: int = 0
    score_threshold: float = 0.0
    latency_ms: float = 0.0
    fallback_used: bool = False
    fallback_reason: Optional[str] = None


class RerankRequest(BaseModel):
    """Structured request schema for standalone or service-level reranking."""
    query: str = Field(..., min_length=1, description="Original user query to compare against retrieved passages")
    candidates: list[VectorSearchResult] = Field(default_factory=list)
    top_k: Optional[int] = Field(None, ge=1, le=50)
    candidate_count: Optional[int] = Field(None, ge=1, le=100)
    score_threshold: Optional[float] = Field(None, ge=0.0, le=1.0)


class RerankResponse(BaseModel):
    """Structured output returned from document chunk reranking."""
    results: list[VectorSearchResult] = Field(default_factory=list)
    metadata: RerankingMetadata
