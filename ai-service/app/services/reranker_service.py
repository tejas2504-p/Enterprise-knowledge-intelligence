import importlib.util
import ipaddress
import logging
import math
import re
import time
from typing import Any, Callable, Optional, Sequence
from urllib.parse import urlparse

import httpx

from app.core.config import settings
from app.models.reranker import RerankingMetadata, RerankResponse
from app.models.vector_store import VectorSearchResult
from app.services.embedding_service import sanitize_error_message
from app.services.hybrid_search import STOPWORDS, chunk_dedup_key, tokenize_for_bm25

logger = logging.getLogger(__name__)


# -----------------------------------------------------------------------------
# Custom Reranker Exceptions
# -----------------------------------------------------------------------------

class RerankerError(Exception):
    """Base exception for reranker operations."""


class RerankerModelLoadError(RerankerError):
    """Raised when local cross-encoder initialization fails."""


class RerankerInferenceError(RerankerError):
    """Raised when reranker scoring fails, times out, or returns malformed data."""


class RerankerPolicyError(RerankerError):
    """Raised when outbound reranking violates external provider approval policy."""


# -----------------------------------------------------------------------------
# Utilities & Endpoint Policy Guard
# -----------------------------------------------------------------------------

def _sigmoid(x: float) -> float:
    """Numerically stable logistic sigmoid mapping unbounded logits to (0, 1)."""
    if x >= 0:
        z = math.exp(-min(x, 60.0))
        return 1.0 / (1.0 + z)
    z = math.exp(max(x, -60.0))
    return z / (1.0 + z)


def _is_internal_hostname(hostname: str, trusted_hosts: Sequence[str]) -> bool:
    """Return True if hostname points to loopback, private network, or approved internal service."""
    host = hostname.strip().lower().rstrip(".")
    if not host:
        return False

    trusted_set = {h.strip().lower() for h in trusted_hosts if h and h.strip()}
    if host in trusted_set:
        return True
    if host.endswith(".local") or host.endswith(".internal") or host.endswith(".svc.cluster.local"):
        return True

    try:
        ip = ipaddress.ip_address(host)
        return ip.is_loopback or ip.is_private or ip.is_link_local
    except ValueError:
        return False


def validate_reranker_endpoint(
    endpoint_url: Optional[str],
    allow_external: bool = False,
    external_approved: bool = False,
    trusted_internal_hosts: Optional[Sequence[str]] = None,
) -> str:
    """
    Validate outbound reranker endpoint URL before transmitting document passages.

    Localhost, RFC1918 private IPs, cluster-internal domains, and configured trusted
    internal service names are permitted as internal services. External endpoints require
    HTTPS plus BOTH explicit configuration (allow_external=True) and explicit
    approval (external_approved=True).
    """
    if not endpoint_url or not str(endpoint_url).strip():
        raise RerankerInferenceError("RERANKER_ENDPOINT_URL is not configured for http_service reranker")

    clean_url = str(endpoint_url).strip()
    parsed = urlparse(clean_url)
    scheme = (parsed.scheme or "").lower()
    hostname = parsed.hostname or ""

    if scheme not in ("http", "https") or not hostname:
        raise RerankerPolicyError("Invalid reranker endpoint URL scheme or hostname")

    trusted = trusted_internal_hosts or getattr(settings, "RERANKER_TRUSTED_INTERNAL_HOSTS", [])
    if _is_internal_hostname(hostname, trusted):
        return clean_url

    if not (allow_external and external_approved):
        raise RerankerPolicyError(
            "External reranker endpoint blocked: explicit RERANKER_ALLOW_EXTERNAL=true and "
            "RERANKER_EXTERNAL_APPROVED=true approval are required before transmitting document content."
        )

    if scheme != "https":
        raise RerankerPolicyError("Approved external reranker endpoints must use HTTPS")

    return clean_url


def _truncate_passage(text: str, max_chars: int) -> str:
    clean = (text or "").strip()
    if max_chars > 0 and len(clean) > max_chars:
        return clean[:max_chars]
    return clean


def _coerce_candidate(hit: Any, fallback_idx: int) -> VectorSearchResult:
    """Ensure candidate objects (including unit-test MagicMocks) are normalized to VectorSearchResult."""
    if isinstance(hit, VectorSearchResult):
        return hit

    def _opt_str(attr: str) -> Optional[str]:
        val = getattr(hit, attr, None)
        return val if isinstance(val, str) else None

    def _opt_int(attr: str) -> Optional[int]:
        val = getattr(hit, attr, None)
        return val if isinstance(val, int) and not isinstance(val, bool) else None

    def _opt_float(attr: str) -> Optional[float]:
        val = getattr(hit, attr, None)
        return float(val) if isinstance(val, (int, float)) and not isinstance(val, bool) else None

    raw_meta = getattr(hit, "metadata", None)
    raw_sources = getattr(hit, "retrieval_sources", None)
    return VectorSearchResult(
        point_id=_opt_str("point_id") or f"pt_cand_{fallback_idx}",
        score=_opt_float("score") or 0.0,
        document_id=_opt_str("document_id") or "",
        knowledge_base_id=_opt_str("knowledge_base_id") or "",
        text=_opt_str("text") or "",
        organization_id=_opt_str("organization_id"),
        department=_opt_str("department"),
        chunk_id=_opt_str("chunk_id"),
        chunk_index=_opt_int("chunk_index"),
        total_chunks=_opt_int("total_chunks"),
        filename=_opt_str("filename"),
        title=_opt_str("title"),
        page_number=_opt_int("page_number"),
        start_page=_opt_int("start_page"),
        end_page=_opt_int("end_page"),
        start_char=_opt_int("start_char"),
        end_char=_opt_int("end_char"),
        token_count=_opt_int("token_count"),
        dense_score=_opt_float("dense_score"),
        sparse_score=_opt_float("sparse_score"),
        rrf_score=_opt_float("rrf_score"),
        rerank_score=_opt_float("rerank_score"),
        raw_rerank_score=_opt_float("raw_rerank_score"),
        pre_rerank_score=_opt_float("pre_rerank_score"),
        pre_rerank_rank=_opt_int("pre_rerank_rank"),
        retrieval_sources=[s for s in raw_sources if isinstance(s, str)] if isinstance(raw_sources, list) else [],
        metadata=raw_meta if isinstance(raw_meta, dict) else {},
    )


# -----------------------------------------------------------------------------
# Cross-Encoder & Local Cross-Interaction Reranker Service
# -----------------------------------------------------------------------------

class CrossEncoderRerankerService:
    """
    Production reranking engine comparing the original user query against candidate passages.

    Supports:
    - Local Hugging Face cross-encoders (default ``cross-encoder/ms-marco-MiniLM-L-6-v2``)
    - Dedicated internal/approved remote HTTP reranker microservices (TEI / Cohere / Infinity style)
    - Lightweight local deterministic query-passage interaction scorer when Torch/remote sidecar
      is unavailable
    - Strict privacy guard blocking unapproved external reranker providers
    - Graceful fallback preserving original retrieval ordering on errors
    """

    def __init__(
        self,
        enabled: Optional[bool] = None,
        model_name: Optional[str] = None,
        provider: Optional[str] = None,
        endpoint_url: Optional[str] = None,
        api_key: Optional[str] = None,
        allow_external: Optional[bool] = None,
        external_approved: Optional[bool] = None,
        trusted_internal_hosts: Optional[list[str]] = None,
        candidate_count: Optional[int] = None,
        score_threshold: Optional[float] = None,
        timeout: Optional[float] = None,
        batch_size: Optional[int] = None,
        max_passage_chars: Optional[int] = None,
        device: Optional[str] = None,
        http_format: str = "standard",
        normalize_logits: Optional[bool] = None,
        cross_encoder_model: Any = None,
        model_loader: Optional[Callable[[str, Optional[str]], Any]] = None,
        http_client: Optional[httpx.Client] = None,
    ):
        self.enabled = enabled if enabled is not None else getattr(settings, "RERANKER_ENABLED", True)
        self.model_name = model_name or getattr(settings, "RERANKER_MODEL", "cross-encoder/ms-marco-MiniLM-L-6-v2")
        self.provider = (provider or getattr(settings, "RERANKER_PROVIDER", "auto")).strip().lower()
        self.endpoint_url = endpoint_url if endpoint_url is not None else getattr(settings, "RERANKER_ENDPOINT_URL", None)
        self.api_key = api_key if api_key is not None else getattr(settings, "RERANKER_API_KEY", None)
        self.allow_external = (
            allow_external if allow_external is not None else getattr(settings, "RERANKER_ALLOW_EXTERNAL", False)
        )
        self.external_approved = (
            external_approved
            if external_approved is not None
            else getattr(settings, "RERANKER_EXTERNAL_APPROVED", False)
        )
        self.trusted_internal_hosts = (
            trusted_internal_hosts
            if trusted_internal_hosts is not None
            else list(getattr(settings, "RERANKER_TRUSTED_INTERNAL_HOSTS", ["localhost", "127.0.0.1", "::1"]))
        )
        self.candidate_count = int(
            candidate_count if candidate_count is not None else getattr(settings, "RERANKER_CANDIDATE_COUNT", 15)
        )
        self.score_threshold = float(
            score_threshold if score_threshold is not None else getattr(settings, "RERANKER_SCORE_THRESHOLD", 0.35)
        )
        self.timeout = float(timeout if timeout is not None else getattr(settings, "RERANKER_TIMEOUT", 5.0))
        self.batch_size = max(1, int(batch_size if batch_size is not None else getattr(settings, "RERANKER_BATCH_SIZE", 16)))
        self.max_passage_chars = int(
            max_passage_chars if max_passage_chars is not None else getattr(settings, "RERANKER_MAX_PASSAGE_CHARS", 2000)
        )
        self.device = device if device is not None else getattr(settings, "RERANKER_DEVICE", None)
        self.http_format = http_format.lower().strip()
        self.normalize_logits = normalize_logits

        self._injected_model = cross_encoder_model
        self._model_loader = model_loader
        self._loaded_model: Any = cross_encoder_model
        self._http_client = http_client

    def _resolve_provider(self) -> str:
        """Select the effective reranking backend based on configuration and runtime capabilities."""
        if not self.enabled or self.provider == "none":
            return "none"
        if self.provider in ("local_cross_encoder", "http_service", "local_lexical"):
            return self.provider
        if self.provider != "auto":
            logger.warning("Unknown RERANKER_PROVIDER '%s'; falling back to auto detection", self.provider)

        if self.endpoint_url and str(self.endpoint_url).strip():
            return "http_service"
        if self._loaded_model is not None or self._model_loader is not None:
            return "local_cross_encoder"
        if importlib.util.find_spec("sentence_transformers") is not None:
            return "local_cross_encoder"
        return "local_lexical"

    def _get_or_load_model(self) -> Any:
        """Lazily load and cache the local CrossEncoder instance."""
        if self._loaded_model is not None:
            return self._loaded_model

        try:
            if self._model_loader is not None:
                model = self._model_loader(self.model_name, self.device)
            else:
                if importlib.util.find_spec("sentence_transformers") is None:
                    raise RerankerModelLoadError(
                        "sentence_transformers package is not installed for local_cross_encoder reranking"
                    )
                from sentence_transformers import CrossEncoder

                kwargs: dict[str, Any] = {}
                if self.device:
                    kwargs["device"] = self.device
                model = CrossEncoder(self.model_name, **kwargs)
            self._loaded_model = model
            return model
        except RerankerModelLoadError:
            raise
        except Exception as exc:
            safe_err = sanitize_error_message(exc)
            raise RerankerModelLoadError(
                f"Failed to load cross-encoder model '{self.model_name}': {safe_err}"
            ) from exc

    def _normalize_scores(self, raw_scores: Sequence[float]) -> list[float]:
        """
        Convert raw model outputs into normalized [0.0, 1.0] probabilities.
        Applies logistic sigmoid when forced or when outputs include unbounded logits outside [0, 1].
        """
        vals = [float(s) for s in raw_scores]
        for v in vals:
            if math.isnan(v) or math.isinf(v):
                raise RerankerInferenceError("Reranker returned NaN or Inf relevance score")

        if self.normalize_logits is True or (
            self.normalize_logits is None and any(v < 0.0 or v > 1.0 for v in vals)
        ):
            return [round(_sigmoid(v), 6) for v in vals]

        return [round(max(0.0, min(1.0, v)), 6) for v in vals]

    def _score_local_cross_encoder(
        self,
        query: str,
        candidates: Sequence[VectorSearchResult],
    ) -> tuple[list[float], list[float]]:
        """Score (query, passage) pairs using the local cross-encoder model."""
        model = self._get_or_load_model()
        pairs = [(query, _truncate_passage(c.text, self.max_passage_chars)) for c in candidates]
        try:
            try:
                raw_preds = model.predict(pairs, batch_size=self.batch_size)
            except TypeError:
                raw_preds = model.predict(pairs)
            raw_list = [float(x) for x in list(raw_preds)]
        except Exception as exc:
            safe_err = sanitize_error_message(exc)
            raise RerankerInferenceError(f"Cross-encoder inference failed: {safe_err}") from exc

        if len(raw_list) != len(candidates):
            raise RerankerInferenceError(
                f"Reranker score count mismatch: expected {len(candidates)}, got {len(raw_list)}"
            )

        return self._normalize_scores(raw_list), raw_list

    def _score_http_service(
        self,
        query: str,
        candidates: Sequence[VectorSearchResult],
    ) -> tuple[list[float], list[float]]:
        """Score candidates via a validated internal or explicitly approved HTTP reranker service."""
        endpoint = validate_reranker_endpoint(
            endpoint_url=self.endpoint_url,
            allow_external=self.allow_external,
            external_approved=self.external_approved,
            trusted_internal_hosts=self.trusted_internal_hosts,
        )

        passages = [_truncate_passage(c.text, self.max_passage_chars) for c in candidates]
        headers: dict[str, str] = {"Content-Type": "application/json"}
        if self.api_key and str(self.api_key).strip():
            headers["Authorization"] = f"Bearer {str(self.api_key).strip()}"

        if self.http_format == "tei":
            payload: dict[str, Any] = {"query": query, "texts": passages, "truncate": True}
        else:
            payload = {
                "model": self.model_name,
                "query": query,
                "documents": passages,
                "top_n": len(passages),
                "return_documents": False,
            }

        close_after = False
        client = self._http_client
        if client is None:
            client = httpx.Client(timeout=self.timeout)
            close_after = True

        try:
            response = client.post(endpoint, json=payload, headers=headers, timeout=self.timeout)
            response.raise_for_status()
            data = response.json()
        except httpx.TimeoutException as exc:
            raise RerankerInferenceError(f"Reranker HTTP service timed out after {self.timeout}s") from exc
        except httpx.HTTPStatusError as exc:
            status_code = exc.response.status_code if exc.response is not None else "unknown"
            raise RerankerInferenceError(f"Reranker HTTP service returned status {status_code}") from exc
        except Exception as exc:
            safe_err = sanitize_error_message(exc)
            raise RerankerInferenceError(f"Reranker HTTP request failed: {safe_err}") from exc
        finally:
            if close_after:
                client.close()

        items = data.get("results") if isinstance(data, dict) else data
        if not isinstance(items, list):
            raise RerankerInferenceError("Malformed response from HTTP reranker service")

        raw_scores: list[Optional[float]] = [None] * len(candidates)
        for item in items:
            if not isinstance(item, dict):
                continue
            idx = item.get("index")
            score_val = item.get("relevance_score", item.get("score"))
            if isinstance(idx, int) and 0 <= idx < len(candidates) and isinstance(score_val, (int, float)):
                raw_scores[idx] = float(score_val)

        if any(s is None for s in raw_scores):
            raise RerankerInferenceError("HTTP reranker response omitted scores for one or more candidates")

        final_raw = [float(s) for s in raw_scores if s is not None]
        return self._normalize_scores(final_raw), final_raw

    @staticmethod
    def _lexical_interaction_score(query: str, candidate: VectorSearchResult) -> float:
        """
        Compute deterministic pair-interaction score between original query and passage text.

        Combines exact phrase/bigram overlap, keyword coverage (with boost for codes and numbers),
        and sliding-window proximity density, softly calibrated with the candidate's prior
        retrieval signal so high-confidence semantic candidates without literal overlap are not
        harshly penalized while exact focused passages cleanly outrank off-topic distractors.
        """
        q_clean = re.sub(r"\s+", " ", (query or "").strip().lower())
        p_clean = re.sub(r"\s+", " ", (candidate.text or "").strip().lower())
        if not q_clean or not p_clean:
            return 0.0

        q_tokens = tokenize_for_bm25(q_clean)
        p_tokens = tokenize_for_bm25(p_clean)
        if not q_tokens or not p_tokens:
            return 0.0

        q_unique = [t for t in dict.fromkeys(q_tokens) if t not in STOPWORDS] or list(dict.fromkeys(q_tokens))
        p_set = set(p_tokens)

        # Weighted token coverage: codes/numbers/rare long tokens carry higher importance
        matched_weight = 0.0
        total_weight = 0.0
        for tok in q_unique:
            weight = 1.6 if (any(ch.isdigit() for ch in tok) or "-" in tok or "_" in tok or len(tok) >= 7) else 1.0
            total_weight += weight
            if tok in p_set:
                matched_weight += weight
        coverage = matched_weight / max(total_weight, 1e-6)

        # Bigram sequence overlap
        q_bigrams = {f"{q_tokens[i]} {q_tokens[i + 1]}" for i in range(len(q_tokens) - 1)}
        p_bigrams = {f"{p_tokens[i]} {p_tokens[i + 1]}" for i in range(len(p_tokens) - 1)}
        bigram_score = len(q_bigrams & p_bigrams) / len(q_bigrams) if q_bigrams else coverage

        # Contiguous sliding-window density
        q_set = set(q_unique)
        win_size = max(12, len(q_tokens) * 3)
        if len(p_tokens) <= win_size:
            window_density = len(q_set & p_set) / max(len(q_set), 1)
        else:
            best_hits = 0
            for start in range(0, len(p_tokens) - win_size + 1, max(1, win_size // 3)):
                sub_set = set(p_tokens[start : start + win_size])
                hits = len(q_set & sub_set)
                if hits > best_hits:
                    best_hits = hits
                    if best_hits == len(q_set):
                        break
            window_density = best_hits / max(len(q_set), 1)

        # Exact normalized query substring bonus
        phrase_bonus = 0.12 if len(q_unique) >= 2 and q_clean in p_clean else 0.0

        lex_signal = min(1.0, (0.45 * coverage) + (0.25 * bigram_score) + (0.30 * window_density) + phrase_bonus)

        # Calibrated prior confidence from upstream hybrid/dense retrieval
        sparse_min = float(getattr(settings, "HYBRID_SPARSE_MIN_SCORE", 0.2))
        sparse_prior = 0.75 if (candidate.sparse_score is not None and candidate.sparse_score >= sparse_min) else 0.0
        prior = max(
            float(candidate.score or 0.0),
            float(candidate.dense_score or 0.0),
            sparse_prior,
        )
        prior = max(0.0, min(1.0, prior))

        blended = (0.50 * lex_signal) + (0.50 * prior)
        return round(max(0.0, min(1.0, blended)), 6)

    def _score_local_lexical(
        self,
        query: str,
        candidates: Sequence[VectorSearchResult],
    ) -> tuple[list[float], list[float]]:
        scores = [self._lexical_interaction_score(query, c) for c in candidates]
        return scores, list(scores)

    def _build_fallback_response(
        self,
        pool: Sequence[VectorSearchResult],
        eff_top_k: int,
        eff_threshold: float,
        provider_name: str,
        t0: float,
        fallback_reason: str,
    ) -> RerankResponse:
        """Return original candidate retrieval ordering cleanly on fallback."""
        fallback_hits: list[VectorSearchResult] = []
        for idx, hit in enumerate(pool[:eff_top_k], start=1):
            fallback_hits.append(
                hit.model_copy(
                    update={
                        "pre_rerank_score": hit.score,
                        "pre_rerank_rank": idx,
                    }
                )
            )
        latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        return RerankResponse(
            results=fallback_hits,
            metadata=RerankingMetadata(
                enabled=bool(self.enabled),
                model=self.model_name if provider_name != "local_lexical" else "local-cross-lexical-v1",
                provider=provider_name,
                candidates_considered=len(pool),
                candidates_kept=len(fallback_hits),
                candidates_filtered=max(0, len(pool) - len(fallback_hits)),
                score_threshold=eff_threshold,
                latency_ms=latency_ms,
                fallback_used=True,
                fallback_reason=fallback_reason,
            ),
        )

    def rerank(
        self,
        query: str,
        candidates: Sequence[VectorSearchResult],
        top_k: Optional[int] = None,
        candidate_count: Optional[int] = None,
        score_threshold: Optional[float] = None,
        enable_reranking: Optional[bool] = None,
    ) -> RerankResponse:
        """
        Rerank candidate chunks against the original user query.

        Evaluates each passage, filters out candidates below ``score_threshold``, sorts by
        descending relevance, preserves all original document & citation metadata, measures
        execution latency, and falls back smoothly to original retrieval order on errors.
        """
        t0 = time.perf_counter()
        eff_top_k = max(1, int(top_k if top_k is not None else getattr(settings, "RAG_TOP_K", 5)))
        eff_candidate_count = max(eff_top_k, int(candidate_count if candidate_count is not None else self.candidate_count))
        eff_threshold = float(score_threshold if score_threshold is not None else self.score_threshold)
        is_enabled = self.enabled if enable_reranking is None else bool(enable_reranking)
        provider_name = self._resolve_provider() if is_enabled else "none"

        pool = [_coerce_candidate(c, idx) for idx, c in enumerate(candidates[:eff_candidate_count])]
        if not pool:
            return RerankResponse(
                results=[],
                metadata=RerankingMetadata(
                    enabled=is_enabled,
                    model=self.model_name if provider_name != "local_lexical" else "local-cross-lexical-v1",
                    provider=provider_name,
                    candidates_considered=0,
                    candidates_kept=0,
                    candidates_filtered=0,
                    score_threshold=eff_threshold,
                    latency_ms=round((time.perf_counter() - t0) * 1000.0, 2),
                    fallback_used=False,
                ),
            )

        if not is_enabled or provider_name == "none" or not (query or "").strip():
            kept = [
                hit.model_copy(update={"pre_rerank_score": hit.score, "pre_rerank_rank": i})
                for i, hit in enumerate(pool[:eff_top_k], start=1)
            ]
            return RerankResponse(
                results=kept,
                metadata=RerankingMetadata(
                    enabled=False,
                    model=self.model_name,
                    provider="none",
                    candidates_considered=len(pool),
                    candidates_kept=len(kept),
                    candidates_filtered=max(0, len(pool) - len(kept)),
                    score_threshold=eff_threshold,
                    latency_ms=round((time.perf_counter() - t0) * 1000.0, 2),
                    fallback_used=False,
                ),
            )

        clean_query = query.strip()

        try:
            if provider_name == "http_service":
                norm_scores, raw_scores = self._score_http_service(clean_query, pool)
            elif provider_name == "local_cross_encoder":
                norm_scores, raw_scores = self._score_local_cross_encoder(clean_query, pool)
            else:
                norm_scores, raw_scores = self._score_local_lexical(clean_query, pool)
        except (RerankerPolicyError, RerankerModelLoadError, RerankerInferenceError) as exc:
            safe_err = sanitize_error_message(exc)
            logger.warning(
                "Reranking bypassed via fallback (provider=%s, model=%s): %s",
                provider_name,
                self.model_name,
                safe_err,
            )
            return self._build_fallback_response(
                pool=pool,
                eff_top_k=eff_top_k,
                eff_threshold=eff_threshold,
                provider_name=provider_name,
                t0=t0,
                fallback_reason=safe_err,
            )
        except Exception as exc:
            safe_err = sanitize_error_message(exc)
            logger.warning("Unexpected reranker error; falling back safely: %s", safe_err)
            return self._build_fallback_response(
                pool=pool,
                eff_top_k=eff_top_k,
                eff_threshold=eff_threshold,
                provider_name=provider_name,
                t0=t0,
                fallback_reason=safe_err,
            )

        scored_candidates: list[VectorSearchResult] = []
        filtered_out = 0
        for rank_idx, (candidate, norm_s, raw_s) in enumerate(zip(pool, norm_scores, raw_scores), start=1):
            if norm_s < eff_threshold:
                filtered_out += 1
                continue
            scored_candidates.append(
                candidate.model_copy(
                    update={
                        "score": round(norm_s, 6),
                        "rerank_score": round(norm_s, 6),
                        "raw_rerank_score": round(raw_s, 6),
                        "pre_rerank_score": candidate.score,
                        "pre_rerank_rank": rank_idx,
                    }
                )
            )

        scored_candidates.sort(
            key=lambda h: (
                -(h.rerank_score if h.rerank_score is not None else h.score),
                -(h.pre_rerank_score if h.pre_rerank_score is not None else 0.0),
                h.pre_rerank_rank if h.pre_rerank_rank is not None else 999999,
                chunk_dedup_key(h),
            )
        )
        final_results = scored_candidates[:eff_top_k]
        latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)

        effective_model = self.model_name if provider_name != "local_lexical" else "local-cross-lexical-v1"
        logger.info(
            "Reranking completed (provider=%s, model=%s, considered=%d, kept=%d, filtered=%d, latency_ms=%.2f)",
            provider_name,
            effective_model,
            len(pool),
            len(final_results),
            filtered_out,
            latency_ms,
        )

        return RerankResponse(
            results=final_results,
            metadata=RerankingMetadata(
                enabled=True,
                model=effective_model,
                provider=provider_name,
                candidates_considered=len(pool),
                candidates_kept=len(final_results),
                candidates_filtered=filtered_out,
                score_threshold=eff_threshold,
                latency_ms=latency_ms,
                fallback_used=False,
            ),
        )


cross_encoder_reranker_service = CrossEncoderRerankerService()
