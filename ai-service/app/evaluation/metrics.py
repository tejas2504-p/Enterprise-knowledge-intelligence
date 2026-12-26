import json
import math
import re
from typing import Any, Callable, Optional, Sequence

from app.evaluation.models import (
    ExpectedCitationReference,
    LatencyStats,
)
from app.models.rag import Citation
from app.services.hybrid_search import tokenize_for_bm25

_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+|\n+")
_NUMBER_OR_CODE_RE = re.compile(r"\b(?:[a-z]{2,}-\d+(?:[-_][a-z0-9]+)*|\d+(?:\.\d+)?%?)\b", re.IGNORECASE)
_EVIDENCE_TAG_RE = re.compile(r"\[Evidence\s+\d+\]", re.IGNORECASE)
_INSUFFICIENT_PHRASES = (
    "insufficient evidence",
    "do not have sufficient",
    "cannot be answered based",
    "not mentioned in the provided",
    "no relevant information",
)


def strip_citation_markers(text: str) -> str:
    """Remove inline [Evidence N] markers before evaluating claim/answer similarity."""
    cleaned = _EVIDENCE_TAG_RE.sub("", text or "")
    return re.sub(r"\s{2,}", " ", cleaned).strip()


def contains_insufficient_evidence_phrase(text: str) -> bool:
    lowered = (text or "").lower()
    return any(phrase in lowered for phrase in _INSUFFICIENT_PHRASES)


def _extract_numeric_or_code_tokens(text: str) -> set[str]:
    return {m.group(0).lower() for m in _NUMBER_OR_CODE_RE.finditer(text or "")}


def _passage_token_set(text: str) -> set[str]:
    return set(tokenize_for_bm25(strip_citation_markers(text)))


def is_chunk_relevant(
    document_id: str,
    chunk_text: str,
    relevant_document_ids: Sequence[str],
    expected_passages: Sequence[str],
) -> bool:
    """Determine whether a retrieved chunk matches ground truth by document ID or evidence overlap."""
    if document_id and document_id in relevant_document_ids:
        return True
    if not expected_passages or not chunk_text:
        return False

    chunk_tokens = _passage_token_set(chunk_text)
    if not chunk_tokens:
        return False
    for passage in expected_passages:
        exp_tokens = _passage_token_set(passage)
        exp_codes = _extract_numeric_or_code_tokens(passage)
        if not exp_tokens:
            continue
        overlap = len(chunk_tokens & exp_tokens) / len(exp_tokens)
        codes_ok = not exp_codes or exp_codes.issubset(_extract_numeric_or_code_tokens(chunk_text))
        if overlap >= 0.55 and codes_ok:
            return True
    return False


def compute_retrieval_metrics(
    retrieved_items: Sequence[tuple[str, str]],
    relevant_document_ids: Sequence[str],
    expected_passages: Sequence[str],
    k: int,
    answerable: bool,
) -> dict[str, float]:
    """
    Compute top-k retrieval relevance metrics:
    - hit_at_1
    - hit_at_k
    - mrr_at_k (primary retrieval relevance score)
    - ndcg_at_k
    """
    if not answerable:
        # For unanswerable questions, retrieving nothing above threshold avoids distracting noise
        no_hits = 1.0 if len(retrieved_items) == 0 else 0.0
        return {
            "hit_at_1": no_hits,
            "hit_at_k": no_hits,
            "mrr_at_k": no_hits,
            "ndcg_at_k": no_hits,
        }

    top_items = list(retrieved_items[: max(1, k)])
    rel_flags = [
        1.0 if is_chunk_relevant(doc_id, text, relevant_document_ids, expected_passages) else 0.0
        for doc_id, text in top_items
    ]

    hit_at_1 = 1.0 if (rel_flags and rel_flags[0] > 0.0) else 0.0
    hit_at_k = 1.0 if any(r > 0.0 for r in rel_flags) else 0.0

    mrr_at_k = 0.0
    for idx, rel in enumerate(rel_flags, start=1):
        if rel > 0.0:
            mrr_at_k = 1.0 / idx
            break

    dcg = sum(rel / math.log2(idx + 1) for idx, rel in enumerate(rel_flags, start=1))
    ideal_count = min(max(1, len(relevant_document_ids)), max(1, k))
    idcg = sum(1.0 / math.log2(idx + 1) for idx in range(1, ideal_count + 1))
    ndcg_at_k = (dcg / idcg) if idcg > 0 else 0.0

    return {
        "hit_at_1": round(hit_at_1, 4),
        "hit_at_k": round(hit_at_k, 4),
        "mrr_at_k": round(mrr_at_k, 4),
        "ndcg_at_k": round(min(1.0, ndcg_at_k), 4),
    }


def compute_context_precision(
    retrieved_items: Sequence[tuple[str, str]],
    relevant_document_ids: Sequence[str],
    expected_passages: Sequence[str],
    k: int,
    answerable: bool,
) -> float:
    """
    Ragas-aligned rank-weighted Context Precision@k:
    mean of precision@i across positions i where item i is relevant.
    """
    if not answerable:
        return 1.0 if len(retrieved_items) == 0 else 0.0

    top_items = list(retrieved_items[: max(1, k)])
    if not top_items:
        return 0.0

    rel_hits = 0
    precision_sum = 0.0
    for rank, (doc_id, text) in enumerate(top_items, start=1):
        if is_chunk_relevant(doc_id, text, relevant_document_ids, expected_passages):
            rel_hits += 1
            precision_sum += rel_hits / rank

    if rel_hits == 0:
        return 0.0
    return round(precision_sum / rel_hits, 4)


def compute_context_recall(
    retrieved_items: Sequence[tuple[str, str]],
    relevant_document_ids: Sequence[str],
    expected_passages: Sequence[str],
    answerable: bool,
) -> float:
    """
    Measure fraction of ground-truth evidence passages (and relevant doc IDs) covered
    within the retrieved contexts.
    """
    if not answerable:
        return 1.0

    retrieved_doc_set = {doc_id for doc_id, _ in retrieved_items if doc_id}
    combined_context = "\n".join(text for _, text in retrieved_items if text)
    combined_tokens = _passage_token_set(combined_context)
    combined_codes = _extract_numeric_or_code_tokens(combined_context)

    if expected_passages:
        passage_scores: list[float] = []
        for passage in expected_passages:
            exp_tokens = _passage_token_set(passage)
            exp_codes = _extract_numeric_or_code_tokens(passage)
            if not exp_tokens:
                continue
            token_cov = len(exp_tokens & combined_tokens) / len(exp_tokens)
            code_cov = 1.0 if not exp_codes else len(exp_codes & combined_codes) / len(exp_codes)
            # Strong credit when key concepts and numbers match
            passage_score = 1.0 if (token_cov >= 0.65 and code_cov == 1.0) else (0.7 * token_cov + 0.3 * code_cov)
            passage_scores.append(min(1.0, passage_score))
        if passage_scores:
            return round(sum(passage_scores) / len(passage_scores), 4)

    if not relevant_document_ids:
        return 1.0
    covered = sum(1 for doc_id in relevant_document_ids if doc_id in retrieved_doc_set)
    return round(covered / len(relevant_document_ids), 4)


def compute_answer_faithfulness(
    answer: str,
    retrieved_texts: Sequence[str],
    insufficient_evidence_flag: bool,
    llm_judge: Optional[Callable[[str], str]] = None,
) -> float:
    """
    Evaluate whether every claim made in the generated answer is strictly grounded
    in the retrieved context passages (0 hallucinations).
    Supports optional LLM-as-judge NLI verification and deterministic claim grounding.
    """
    clean_ans = strip_citation_markers(answer)
    if not clean_ans:
        return 0.0

    # Refusing without inventing claims when insufficient evidence is faithfully grounded
    if insufficient_evidence_flag or contains_insufficient_evidence_phrase(clean_ans):
        sentences = [s.strip() for s in _SENTENCE_SPLIT_RE.split(clean_ans) if s.strip()]
        non_refusal_claims = [s for s in sentences if not contains_insufficient_evidence_phrase(s)]
        if not non_refusal_claims:
            return 1.0

    if not retrieved_texts:
        # Claiming facts when zero evidence was retrieved is completely unfaithful
        return 0.0

    if llm_judge is not None:
        judge_score = _run_judge_faithfulness(clean_ans, retrieved_texts, llm_judge)
        if judge_score is not None:
            return round(judge_score, 4)

    evidence_concat = "\n".join(retrieved_texts)
    evidence_tokens = _passage_token_set(evidence_concat)
    evidence_codes = _extract_numeric_or_code_tokens(evidence_concat)

    claims = [
        s.strip()
        for s in _SENTENCE_SPLIT_RE.split(clean_ans)
        if s.strip() and not contains_insufficient_evidence_phrase(s)
    ]
    if not claims:
        return 1.0

    claim_scores: list[float] = []
    for claim in claims:
        c_tokens = _passage_token_set(claim)
        c_codes = _extract_numeric_or_code_tokens(claim)
        if not c_tokens and not c_codes:
            continue
        # Numbers/codes in a claim MUST exist in the evidence; fabricated numbers sharply fail
        if c_codes and not c_codes.issubset(evidence_codes):
            claim_scores.append(0.0)
            continue
        if not c_tokens:
            claim_scores.append(1.0)
            continue
        overlap = len(c_tokens & evidence_tokens) / len(c_tokens)
        if overlap >= 0.6:
            claim_scores.append(1.0)
        elif overlap >= 0.35:
            claim_scores.append(0.5)
        else:
            claim_scores.append(0.0)

    if not claim_scores:
        return 0.0
    return round(sum(claim_scores) / len(claim_scores), 4)


def compute_answer_relevance(
    question: str,
    answer: str,
    expected_answer: str,
    answerable: bool,
    insufficient_evidence_flag: bool,
    llm_judge: Optional[Callable[[str], str]] = None,
) -> float:
    """
    Evaluate whether the answer directly and accurately addresses the user's question
    without false refusals on answerable queries or hallucinated answers on unanswerable ones.
    """
    clean_ans = strip_citation_markers(answer)
    is_refusal = bool(insufficient_evidence_flag or contains_insufficient_evidence_phrase(clean_ans))

    if not answerable:
        return 1.0 if is_refusal else 0.0

    if is_refusal or not clean_ans:
        return 0.0

    if llm_judge is not None:
        judge_score = _run_judge_relevance(question, clean_ans, expected_answer, llm_judge)
        if judge_score is not None:
            return round(judge_score, 4)

    ans_tokens = _passage_token_set(clean_ans)
    exp_tokens = _passage_token_set(expected_answer)
    ans_codes = _extract_numeric_or_code_tokens(clean_ans)
    exp_codes = _extract_numeric_or_code_tokens(expected_answer)
    q_tokens = _passage_token_set(question)

    if not exp_tokens:
        return 1.0 if (ans_tokens & q_tokens) else 0.0

    exp_recall = len(ans_tokens & exp_tokens) / len(exp_tokens)
    code_match = 1.0 if not exp_codes else len(ans_codes & exp_codes) / len(exp_codes)
    if exp_codes and code_match == 0.0:
        # Missing critical expected number/code signals the wrong passage/fact was used
        return round(min(0.35, 0.35 * exp_recall), 4)

    q_alignment = (len(ans_tokens & q_tokens) / len(q_tokens)) if q_tokens else 1.0
    score = 0.55 * exp_recall + 0.30 * code_match + 0.15 * min(1.0, q_alignment * 1.5)
    return round(min(1.0, score), 4)


def compute_citation_accuracy(
    citations: Sequence[Citation],
    expected_citations: Sequence[ExpectedCitationReference],
    relevant_document_ids: Sequence[str],
    retrieved_document_ids: Sequence[str],
    answerable: bool,
) -> dict[str, Any]:
    """
    Evaluate citation precision, recall, F1 accuracy, and fabricated citation guard.
    Verifies document_id, filename, page_number, and grounded excerpt presence.
    """
    if not answerable:
        has_fab = len(citations) > 0
        acc = 0.0 if citations else 1.0
        return {
            "accuracy": acc,
            "precision": acc,
            "recall": acc,
            "has_fabricated_citation": has_fab,
        }

    if not citations:
        return {
            "accuracy": 0.0,
            "precision": 0.0,
            "recall": 0.0,
            "has_fabricated_citation": False,
        }

    retrieved_set = set(retrieved_document_ids)
    expected_map: dict[str, ExpectedCitationReference] = {
        ref.document_id: ref for ref in expected_citations
    }
    if not expected_map:
        expected_map = {doc_id: ExpectedCitationReference(document_id=doc_id) for doc_id in relevant_document_ids}

    has_fabricated = False
    citation_credits: list[float] = []
    matched_expected_docs: set[str] = set()

    for cit in citations:
        if not cit.document_id or not (cit.excerpt and cit.excerpt.strip()):
            has_fabricated = True
            citation_credits.append(0.0)
            continue
        if retrieved_set and cit.document_id not in retrieved_set:
            has_fabricated = True
            citation_credits.append(0.0)
            continue

        ref = expected_map.get(cit.document_id)
        if ref is None:
            citation_credits.append(0.0)
            continue

        matched_expected_docs.add(cit.document_id)
        credit = 1.0
        if ref.filename and cit.filename and ref.filename != cit.filename:
            credit -= 0.25
        if ref.page_number is not None and cit.page_number is not None and ref.page_number != cit.page_number:
            credit -= 0.25
        if ref.required_excerpt_terms:
            lowered_exc = cit.excerpt.lower()
            term_hits = sum(1 for t in ref.required_excerpt_terms if t.lower() in lowered_exc)
            if term_hits == 0:
                credit -= 0.25
        citation_credits.append(max(0.0, credit))

    precision = sum(citation_credits) / len(citations)
    recall = (len(matched_expected_docs) / len(expected_map)) if expected_map else 0.0
    if has_fabricated:
        return {
            "accuracy": 0.0,
            "precision": 0.0,
            "recall": round(recall, 4),
            "has_fabricated_citation": True,
        }

    f1 = (2 * precision * recall / (precision + recall)) if (precision + recall) > 0 else 0.0
    return {
        "accuracy": round(f1, 4),
        "precision": round(precision, 4),
        "recall": round(recall, 4),
        "has_fabricated_citation": False,
    }


def evaluate_insufficient_evidence_compliance(
    answer: str,
    insufficient_evidence_flag: bool,
    citations_count: int,
    answerable: bool,
) -> bool:
    """Verify proper refusal on unanswerable questions and non-refusal on answerable ones."""
    clean_ans = strip_citation_markers(answer)
    refused = bool(insufficient_evidence_flag or contains_insufficient_evidence_phrase(clean_ans))
    if not answerable:
        return refused and citations_count == 0
    return (not refused) and citations_count > 0


def compute_latency_stats(values_ms: Sequence[float]) -> LatencyStats:
    """Compute mean, p50, p95, min, and max latencies in milliseconds."""
    if not values_ms:
        return LatencyStats()
    sorted_vals = sorted(float(v) for v in values_ms)
    n = len(sorted_vals)
    p50_idx = min(n - 1, int(round(0.50 * (n - 1))))
    p95_idx = min(n - 1, int(math.ceil(0.95 * n)) - 1)
    return LatencyStats(
        mean_ms=round(sum(sorted_vals) / n, 2),
        p50_ms=round(sorted_vals[p50_idx], 2),
        p95_ms=round(sorted_vals[p95_idx], 2),
        min_ms=round(sorted_vals[0], 2),
        max_ms=round(sorted_vals[-1], 2),
    )


def _extract_json_score(raw_response: str) -> Optional[float]:
    if not raw_response or not isinstance(raw_response, str):
        return None
    try:
        parsed = json.loads(raw_response.strip())
        if isinstance(parsed, dict) and isinstance(parsed.get("score"), (int, float)):
            return max(0.0, min(1.0, float(parsed["score"])))
    except Exception:
        pass
    match = re.search(r'"score"\s*:\s*([01](?:\.\d+)?)', raw_response)
    if match:
        return max(0.0, min(1.0, float(match.group(1))))
    return None


def _run_judge_faithfulness(
    answer: str,
    retrieved_texts: Sequence[str],
    llm_judge: Callable[[str], str],
) -> Optional[float]:
    context_block = "\n---\n".join(retrieved_texts)
    prompt = (
        "Score faithfulness in [0.0, 1.0] for whether every factual statement in ANSWER is "
        "supported solely by CONTEXT. Return strict JSON: {\"score\": <float>}.\n"
        f"CONTEXT:\n{context_block}\n\nANSWER:\n{answer}"
    )
    try:
        return _extract_json_score(llm_judge(prompt))
    except Exception:
        return None


def _run_judge_relevance(
    question: str,
    answer: str,
    expected_answer: str,
    llm_judge: Callable[[str], str],
) -> Optional[float]:
    prompt = (
        "Score answer relevance in [0.0, 1.0] measuring whether ANSWER directly and accurately "
        "answers QUESTION relative to EXPECTED_ANSWER. Return strict JSON: {\"score\": <float>}.\n"
        f"QUESTION: {question}\nEXPECTED_ANSWER: {expected_answer}\nANSWER: {answer}"
    )
    try:
        return _extract_json_score(llm_judge(prompt))
    except Exception:
        return None
