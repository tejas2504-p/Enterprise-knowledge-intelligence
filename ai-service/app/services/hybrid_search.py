import hashlib
import math
import re
from collections import Counter, defaultdict
from typing import Iterable, Optional, Sequence

from qdrant_client import models

from app.core.config import settings
from app.models.vector_store import VectorSearchResult

# Common English stopwords omitted from sparse keyword vectors when meaningful tokens exist.
STOPWORDS: frozenset[str] = frozenset({
    "a", "an", "and", "are", "as", "at", "be", "been", "being", "but", "by",
    "can", "could", "did", "do", "does", "for", "from", "had", "has", "have",
    "how", "i", "if", "in", "into", "is", "it", "its", "may", "might", "not",
    "of", "on", "or", "our", "should", "such", "that", "the", "their", "them",
    "then", "there", "these", "they", "this", "those", "to", "was", "we", "were",
    "what", "when", "where", "which", "who", "whom", "why", "will", "with",
    "would", "you", "your",
})

_COMPOUND_TOKEN_RE = re.compile(r"[a-z0-9]+(?:[-_][a-z0-9]+)*")
_SIMPLE_TOKEN_RE = re.compile(r"[a-z0-9]+")


def tokenize_for_bm25(text: str) -> list[str]:
    """
    Tokenize input text into normalized lowercase terms suitable for BM25 keyword retrieval.

    Preserves hyphenated/underscored identifiers (e.g., ``err-5042``, ``iso_27001``) as well as
    their alphanumeric sub-tokens so both exact codes and component words match cleanly.
    """
    if not text or not text.strip():
        return []

    lowered = text.lower()
    tokens: list[str] = []
    for match in _COMPOUND_TOKEN_RE.finditer(lowered):
        compound = match.group(0)
        if "-" in compound or "_" in compound:
            if len(compound) > 1:
                tokens.append(compound)
            for part in _SIMPLE_TOKEN_RE.findall(compound):
                if len(part) > 1 or part.isdigit():
                    tokens.append(part)
        else:
            if len(compound) > 1 or compound.isdigit():
                tokens.append(compound)

    filtered = [tok for tok in tokens if tok not in STOPWORDS]
    return filtered if filtered else tokens


def hash_token_to_index(token: str, vocab_size: int) -> int:
    """
    Deterministically map a normalized token string to a sparse vector index in [0, vocab_size).
    """
    digest = hashlib.blake2b(token.encode("utf-8"), digest_size=8).digest()
    return int.from_bytes(digest, "big") % vocab_size


def chunk_dedup_key(result: VectorSearchResult) -> str:
    """
    Derive a canonical deduplication identifier for a retrieved chunk.

    Deduplicates across dense and sparse channels as well as duplicate points targeting the same chunk.
    """
    if result.document_id and result.chunk_id:
        return f"doc:{result.document_id}:chunk:{result.chunk_id}"
    if result.document_id and result.chunk_index is not None:
        return f"doc:{result.document_id}:idx:{result.chunk_index}"
    return f"point:{result.point_id}"


class BM25SparseEncoder:
    """
    Encodes document chunks and search queries into Qdrant SparseVector representations
    compatible with Qdrant server-side IDF weighting (Modifier.IDF).
    """

    def __init__(
        self,
        k1: Optional[float] = None,
        b: Optional[float] = None,
        avg_doc_length: Optional[float] = None,
        vocab_size: Optional[int] = None,
    ):
        self.k1 = float(k1 if k1 is not None else settings.BM25_K1)
        self.b = float(b if b is not None else settings.BM25_B)
        self.avg_doc_length = max(
            1.0,
            float(avg_doc_length if avg_doc_length is not None else settings.BM25_AVG_DOC_LENGTH),
        )
        self.vocab_size = max(1024, int(vocab_size if vocab_size is not None else settings.BM25_VOCAB_SIZE))

    def encode_document(self, text: str) -> models.SparseVector:
        """
        Encode a document chunk into a length-normalized, BM25-TF-saturated SparseVector.
        """
        tokens = tokenize_for_bm25(text)
        if not tokens:
            return models.SparseVector(indices=[], values=[])

        doc_len = len(tokens)
        counts = Counter(tokens)
        norm_factor = 1.0 - self.b + self.b * (doc_len / self.avg_doc_length)

        index_weights: dict[int, float] = defaultdict(float)
        for token, tf in counts.items():
            idx = hash_token_to_index(token, self.vocab_size)
            tf_weight = (tf * (self.k1 + 1.0)) / (tf + self.k1 * max(norm_factor, 0.25))
            # Retain the strongest TF contribution on rare hash collisions
            if tf_weight > index_weights[idx]:
                index_weights[idx] = tf_weight

        sorted_items = sorted(index_weights.items(), key=lambda item: item[0])
        return models.SparseVector(
            indices=[idx for idx, _ in sorted_items],
            values=[round(val, 6) for _, val in sorted_items],
        )

    def encode_query(
        self,
        query_text: str,
        extra_keywords: Optional[Sequence[str]] = None,
    ) -> models.SparseVector:
        """
        Encode a natural-language query (and optional extracted keywords) into a SparseVector.
        """
        combined_text = query_text or ""
        if extra_keywords:
            extras = " ".join(kw for kw in extra_keywords if kw and kw.strip())
            if extras:
                combined_text = f"{combined_text} {extras}".strip()

        tokens = tokenize_for_bm25(combined_text)
        if not tokens:
            return models.SparseVector(indices=[], values=[])

        counts = Counter(tokens)
        index_weights: dict[int, float] = defaultdict(float)
        for token, tf in counts.items():
            idx = hash_token_to_index(token, self.vocab_size)
            weight = 1.0 + 0.35 * math.log(tf) if tf > 1 else 1.0
            index_weights[idx] = max(index_weights[idx], weight)

        sorted_items = sorted(index_weights.items(), key=lambda item: item[0])
        return models.SparseVector(
            indices=[idx for idx, _ in sorted_items],
            values=[round(val, 6) for _, val in sorted_items],
        )


class BM25Scorer:
    """
    In-memory Okapi BM25 scorer used to score pre-filtered document chunks cleanly
    when sparse indexes are unavailable (e.g., legacy single-vector collections).
    """

    def __init__(self, k1: Optional[float] = None, b: Optional[float] = None):
        self.k1 = float(k1 if k1 is not None else settings.BM25_K1)
        self.b = float(b if b is not None else settings.BM25_B)

    def score_results(
        self,
        query_text: str,
        candidates: Sequence[VectorSearchResult],
        limit: int = 20,
        extra_keywords: Optional[Sequence[str]] = None,
    ) -> list[VectorSearchResult]:
        """
        Rank already-filtered candidate results using Okapi BM25 over their chunk text.
        """
        if not candidates or limit <= 0:
            return []

        combined_query = query_text or ""
        if extra_keywords:
            extras = " ".join(kw for kw in extra_keywords if kw and kw.strip())
            if extras:
                combined_query = f"{combined_query} {extras}".strip()

        query_tokens = tokenize_for_bm25(combined_query)
        if not query_tokens:
            return []

        unique_query_terms = list(dict.fromkeys(query_tokens))
        doc_tokens_list: list[list[str]] = [tokenize_for_bm25(c.text) for c in candidates]
        total_docs = len(doc_tokens_list)
        avg_len = sum(len(toks) for toks in doc_tokens_list) / max(total_docs, 1)
        if avg_len <= 0:
            return []

        doc_freq: dict[str, int] = defaultdict(int)
        doc_counters: list[Counter[str]] = []
        for toks in doc_tokens_list:
            unique_doc_terms = set(toks)
            for term in unique_doc_terms:
                if term in unique_query_terms:
                    doc_freq[term] += 1
            doc_counters.append(Counter(toks))

        scored: list[VectorSearchResult] = []
        for candidate, toks, counts in zip(candidates, doc_tokens_list, doc_counters):
            doc_len = len(toks)
            if doc_len == 0:
                continue
            bm25_score = 0.0
            norm = 1.0 - self.b + self.b * (doc_len / avg_len)
            for term in unique_query_terms:
                tf = counts.get(term, 0)
                if tf == 0:
                    continue
                df = doc_freq.get(term, 0)
                idf = math.log(((total_docs - df + 0.5) / (df + 0.5)) + 1.0)
                tf_part = (tf * (self.k1 + 1.0)) / (tf + self.k1 * max(norm, 0.25))
                bm25_score += idf * tf_part

            if bm25_score > 0.0:
                item = candidate.model_copy(
                    update={
                        "score": round(bm25_score, 6),
                        "sparse_score": round(bm25_score, 6),
                        "dense_score": None,
                        "rrf_score": None,
                        "retrieval_sources": ["sparse"],
                    }
                )
                scored.append(item)

        scored.sort(key=lambda r: (-r.score, chunk_dedup_key(r)))
        return scored[:limit]


def _deduplicate_channel_hits(hits: Iterable[VectorSearchResult]) -> list[VectorSearchResult]:
    """
    Deduplicate hits within a single retrieval channel while preserving the best rank order.
    """
    best_by_key: dict[str, VectorSearchResult] = {}
    for hit in sorted(hits, key=lambda h: h.score, reverse=True):
        key = chunk_dedup_key(hit)
        existing = best_by_key.get(key)
        if existing is None or hit.score > existing.score:
            best_by_key[key] = hit
    return sorted(best_by_key.values(), key=lambda h: h.score, reverse=True)


def _merge_metadata_fields(
    primary: VectorSearchResult,
    secondary: Optional[VectorSearchResult],
) -> VectorSearchResult:
    """
    Fill any missing optional source-reference metadata fields on primary from secondary.
    """
    if secondary is None:
        return primary

    updates: dict[str, object] = {}
    for field_name in (
        "organization_id",
        "department",
        "chunk_id",
        "chunk_index",
        "total_chunks",
        "filename",
        "title",
        "page_number",
        "start_page",
        "end_page",
        "start_char",
        "end_char",
        "token_count",
    ):
        if getattr(primary, field_name) is None and getattr(secondary, field_name) is not None:
            updates[field_name] = getattr(secondary, field_name)

    if primary.metadata != secondary.metadata and secondary.metadata:
        merged_meta = {**secondary.metadata, **primary.metadata}
        updates["metadata"] = merged_meta

    return primary.model_copy(update=updates) if updates else primary


def weighted_reciprocal_rank_fusion(
    dense_hits: Sequence[VectorSearchResult],
    sparse_hits: Sequence[VectorSearchResult],
    dense_weight: float = 0.65,
    sparse_weight: float = 0.35,
    rrf_k: int = 60,
    limit: Optional[int] = None,
) -> list[VectorSearchResult]:
    """
    Combine dense semantic results and sparse BM25 results using Weighted Reciprocal Rank Fusion:

        RRF(d) = (dense_weight / (rrf_k + rank_dense(d)))
               + (sparse_weight / (rrf_k + rank_sparse(d)))

    Normalized fused scores (in (0, 1]) are stored in ``score`` so UI match percentages remain
    intuitive while the exact unnormalized RRF sum, raw ``dense_score``, ``sparse_score``, and
    contributing ``retrieval_sources`` are preserved on every ``VectorSearchResult``.
    """
    if dense_weight < 0.0 or sparse_weight < 0.0:
        raise ValueError("Retrieval fusion weights must be non-negative")
    if rrf_k < 1:
        raise ValueError("rrf_k must be >= 1")
    if dense_weight == 0.0 and sparse_weight == 0.0:
        raise ValueError("At least one retrieval weight (dense_weight or sparse_weight) must be positive")
    if not dense_hits and not sparse_hits:
        return []
    if limit is not None and limit <= 0:
        return []

    deduped_dense = _deduplicate_channel_hits(dense_hits) if dense_weight > 0.0 else []
    deduped_sparse = _deduplicate_channel_hits(sparse_hits) if sparse_weight > 0.0 else []

    if not deduped_dense and not deduped_sparse:
        return []

    dense_entries: dict[str, tuple[int, VectorSearchResult]] = {
        chunk_dedup_key(hit): (rank, hit)
        for rank, hit in enumerate(deduped_dense, start=1)
    }
    sparse_entries: dict[str, tuple[int, VectorSearchResult]] = {
        chunk_dedup_key(hit): (rank, hit)
        for rank, hit in enumerate(deduped_sparse, start=1)
    }

    max_theoretical_rrf = (dense_weight + sparse_weight) / (rrf_k + 1)
    all_keys = set(dense_entries.keys()) | set(sparse_entries.keys())
    fused_results: list[VectorSearchResult] = []

    for key in all_keys:
        d_pair = dense_entries.get(key)
        s_pair = sparse_entries.get(key)

        raw_rrf = 0.0
        dense_score: Optional[float] = None
        sparse_score: Optional[float] = None
        sources: list[str] = []

        if d_pair is not None:
            d_rank, d_hit = d_pair
            raw_rrf += dense_weight / (rrf_k + d_rank)
            dense_score = float(d_hit.dense_score if d_hit.dense_score is not None else d_hit.score)
            sources.append("dense")
        if s_pair is not None:
            s_rank, s_hit = s_pair
            raw_rrf += sparse_weight / (rrf_k + s_rank)
            sparse_score = float(s_hit.sparse_score if s_hit.sparse_score is not None else s_hit.score)
            sources.append("sparse")

        primary_hit = d_pair[1] if d_pair is not None else s_pair[1]  # type: ignore[index]
        secondary_hit = s_pair[1] if d_pair is not None and s_pair is not None else None
        merged = _merge_metadata_fields(primary_hit, secondary_hit)

        normalized_score = min(1.0, raw_rrf / max_theoretical_rrf) if max_theoretical_rrf > 0 else raw_rrf
        fused_results.append(
            merged.model_copy(
                update={
                    "score": round(normalized_score, 6),
                    "dense_score": dense_score,
                    "sparse_score": sparse_score,
                    "rrf_score": round(raw_rrf, 8),
                    "retrieval_sources": sources,
                }
            )
        )

    fused_results.sort(
        key=lambda r: (
            -(r.rrf_score or 0.0),
            -(r.dense_score or 0.0),
            -(r.sparse_score or 0.0),
            chunk_dedup_key(r),
        )
    )
    if limit is not None:
        return fused_results[:limit]
    return fused_results
