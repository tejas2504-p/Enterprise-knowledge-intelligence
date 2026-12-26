import hashlib
import json
import math
import re
from pathlib import Path
from typing import Any, Optional, Sequence

from app.evaluation.models import (
    EvaluationCorpusDocument,
    EvaluationDataset,
    EvaluationQuestionItem,
    ExpectedCitationReference,
)
from app.models.embedding import ChunkEmbeddingResponse, EmbeddedChunk, TextEmbeddingResponse
from app.prompts.rag_prompts import INSUFFICIENT_EVIDENCE_RESPONSE
from app.services.embedding_service import compute_content_hash
from app.services.hybrid_search import tokenize_for_bm25

# 6 broad semantic axes:
# [0: Security/Auth, 1: SRE/Incident, 2: HR/Leave, 3: Finance/Expense, 4: Compliance/Audit, 5: Cloud/Infra]
_AXIS_KEYWORDS: list[tuple[str, ...]] = [
    ("oauth", "authentication", "auth", "token", "jwks", "tls", "pki", "certificate", "mfa", "password", "sso", "key"),
    ("incident", "outage", "sre", "uptime", "postmortem", "oncall", "canary", "deployment", "5xx", "handoff", "sla", "pager"),
    ("leave", "parental", "caregiver", "pto", "holiday", "vacation", "remote", "benefits", "handbook", "employee", "country"),
    ("finance", "expense", "hotel", "lodging", "receipt", "procurement", "card", "reimbursement", "revenue", "budget", "forecasting", "travel"),
    ("compliance", "gdpr", "erasure", "audit", "soc", "retention", "log", "backup", "legal", "privacy", "governance"),
    ("cloud", "qdrant", "vector", "snapshot", "mongodb", "kms", "encryption", "vpc", "egress", "cluster", "infrastructure", "container"),
]

_WORD_NUM_RE = re.compile(r"\b(?:[a-z]{2,}-\d+(?:[-_][a-z0-9]+)*|\d+(?:\.\d+)?%?)\b", re.IGNORECASE)


def _normalize_vec(vec: list[float]) -> list[float]:
    norm = math.sqrt(sum(v * v for v in vec))
    if norm <= 1e-12:
        out = [0.0] * len(vec)
        if out:
            out[0] = 1.0
        return out
    return [round(v / norm, 6) for v in vec]


def build_offline_vector(
    text: str,
    topic_vector_6d: Optional[Sequence[float]] = None,
    dimension: int = 64,
) -> list[float]:
    """
    Construct a deterministic, non-API 64-D vector simulating bi-encoder topic clustering
    (dims 0..5) blended with low-amplitude character/token hash projections (dims 6..63).
    """
    vec = [0.0] * dimension
    if topic_vector_6d and len(topic_vector_6d) >= 6:
        for i in range(min(6, dimension)):
            vec[i] = float(topic_vector_6d[i])
    else:
        tokens = set(tokenize_for_bm25(text))
        for axis_idx, kws in enumerate(_AXIS_KEYWORDS):
            if axis_idx >= dimension:
                break
            hits = sum(1 for kw in kws if kw in tokens)
            vec[axis_idx] = 0.25 + float(hits) * 0.45

    # Low-amplitude subword hash tail keeps dimensions valid without letting lexical tricks replace topic drift
    tail_slots = max(1, dimension - 6)
    for tok in tokenize_for_bm25(text):
        digest = hashlib.blake2b(tok.encode("utf-8"), digest_size=4).digest()
        slot = 6 + (int.from_bytes(digest, "big") % tail_slots)
        if slot < dimension:
            vec[slot] += 0.08
    return _normalize_vec(vec)


class OfflineEvaluationEmbedder:
    """Deterministic zero-cost embedder backed by local topic/hash projections."""

    def __init__(self, dimension: int = 64, model_name: str = "offline-topic-lexical-64d"):
        self.dimension = dimension
        self.model_name = model_name
        self._doc_vectors: dict[str, list[float]] = {}
        self._query_vectors: dict[str, list[float]] = {}

    def register_dataset(self, dataset: EvaluationDataset) -> None:
        for doc in dataset.documents:
            self._doc_vectors[doc.document_id] = build_offline_vector(
                doc.text, topic_vector_6d=doc.topic_vector, dimension=self.dimension
            )
        for q in dataset.questions:
            self._query_vectors[q.question.strip()] = build_offline_vector(
                q.question, topic_vector_6d=q.query_vector, dimension=self.dimension
            )

    def embed_chunks(
        self,
        chunks: Sequence[Any],
        document_id: Optional[str] = None,
        knowledge_base_id: Optional[str] = None,
        title: Optional[str] = None,
    ) -> ChunkEmbeddingResponse:
        embedded: list[EmbeddedChunk] = []
        for chunk in chunks:
            doc_id = document_id or getattr(chunk, "document_id", None) or chunk.metadata.get("document_id")
            vec = (
                self._doc_vectors.get(doc_id)
                if doc_id and doc_id in self._doc_vectors
                else build_offline_vector(chunk.text, dimension=self.dimension)
            )
            embedded.append(
                EmbeddedChunk(
                    chunk_id=chunk.chunk_id,
                    chunk_index=chunk.chunk_index,
                    text=chunk.text,
                    token_count=chunk.token_count,
                    char_count=chunk.char_count,
                    start_char=chunk.start_char,
                    end_char=chunk.end_char,
                    page_number=chunk.page_number,
                    embedding=vec,
                    dimension=self.dimension,
                    model=self.model_name,
                    content_hash=getattr(chunk, "content_hash", compute_content_hash(chunk.text)),
                    metadata=dict(chunk.metadata or {}),
                )
            )
        resolved_doc_id = document_id or (
            chunks[0].metadata.get("document_id") if chunks else "unknown_doc"
        ) or "unknown_doc"
        return ChunkEmbeddingResponse(
            document_id=str(resolved_doc_id),
            embeddings=embedded,
            model=self.model_name,
            dimension=self.dimension,
            total_chunks=len(embedded),
            cached_chunks=0,
            generated_chunks=len(embedded),
        )

    def embed_texts(
        self,
        texts: Sequence[str],
        task_type: Optional[str] = None,
    ) -> TextEmbeddingResponse:
        vecs = [
            self._query_vectors.get(t.strip()) or build_offline_vector(t, dimension=self.dimension)
            for t in texts
        ]
        return TextEmbeddingResponse(
            embeddings=vecs,
            model=self.model_name,
            dimension=self.dimension,
            count=len(vecs),
        )


class OfflineEvidenceGroundedGenerator:
    """
    Deterministic retrieval-only answer synthesizer used for zero-cost CI/offline runs.

    Reads ONLY the retrieved evidence items passed by RagQueryService (never ground truth),
    so retrieval failures, distractor ranking errors, and threshold misses genuinely affect
    downstream answer relevance, faithfulness, and citation accuracy.
    """

    def __init__(self, model_name: str = "offline-extractive-synthesizer-v1"):
        self.model_name = model_name

    def generate_rag_answer(
        self,
        question: str,
        evidence_items: list[dict[str, Any]],
        system_instruction: Optional[str] = None,
    ) -> str:
        if not evidence_items:
            return INSUFFICIENT_EVIDENCE_RESPONSE

        q_tokens = set(tokenize_for_bm25(question))
        q_codes = {m.group(0).lower() for m in _WORD_NUM_RE.finditer(question)}

        # Rank strictly among the supplied evidence_items without inventing facts outside them
        best_parts: list[tuple[float, int, str]] = []
        for idx, item in enumerate(evidence_items, start=1):
            text = (item.get("text") or "").strip()
            if not text:
                continue
            ev_tokens = set(tokenize_for_bm25(text))
            ev_codes = {m.group(0).lower() for m in _WORD_NUM_RE.finditer(text)}
            tok_overlap = (len(q_tokens & ev_tokens) / max(1, len(q_tokens))) if q_tokens else 0.0
            code_bonus = 0.5 * (len(q_codes & ev_codes) / len(q_codes)) if q_codes else 0.0
            # Include slight rank prior so top-1 distractor hurts answer quality when retriever misranks
            rank_prior = 0.15 / idx
            score = tok_overlap + code_bonus + rank_prior
            best_parts.append((score, idx, text))

        if not best_parts:
            return INSUFFICIENT_EVIDENCE_RESPONSE

        # Check whether the top supplied evidence shares meaningful question substance
        max_lexical_fit = max(
            (len(q_tokens & set(tokenize_for_bm25(item.get("text", "")))) / max(1, len(q_tokens)))
            for item in evidence_items
        )
        if q_tokens and max_lexical_fit < 0.2:
            return INSUFFICIENT_EVIDENCE_RESPONSE

        # Pick Rank #1 passage; also include another passage only if it contributes unseen question terms
        top_score, top_idx, top_text = best_parts[0]
        selected: list[tuple[int, str]] = [(1, evidence_items[0].get("text", "").strip())]
        covered = set(tokenize_for_bm25(selected[0][1]))

        # Check if a second supplied passage covers distinct remaining question terms
        uncovered_q = q_tokens - covered
        if len(evidence_items) > 1 and uncovered_q:
            for idx, item in enumerate(evidence_items[1:], start=2):
                txt = (item.get("text") or "").strip()
                txt_toks = set(tokenize_for_bm25(txt))
                if len(uncovered_q & txt_toks) >= 2:
                    selected.append((idx, txt))
                    uncovered_q -= txt_toks
                    if len(selected) >= 2:
                        break

        return " ".join(f"{txt} [Evidence {idx}]" for idx, txt in selected).strip()


def build_default_eval_dataset() -> EvaluationDataset:
    """
    Create a labeled synthetic enterprise benchmark dataset (zero confidential customer data)
    covering semantic, exact-identifier, domain-distractor, multi-document, and unanswerable queries.
    """
    documents = [
        # --- Security / Auth ---
        EvaluationCorpusDocument(
            document_id="sec_overview",
            filename="security_overview.pdf",
            department="Security",
            page_number=1,
            topic_vector=[0.95, 0.15, 0.0, 0.0, 0.25, 0.10],
            text="Enterprise authentication relies on OAuth 2.0, SSO, and identity governance controls across corporate systems.",
        ),
        EvaluationCorpusDocument(
            document_id="sec_err5042",
            filename="auth_troubleshooting.md",
            department="Security",
            page_number=4,
            topic_vector=[0.74, 0.28, 0.0, 0.0, 0.10, 0.15],
            text="Error code ERR-5042 indicates a rejected OAuth token signature immediately after JWKS key rotation.",
        ),
        EvaluationCorpusDocument(
            document_id="sec_tls_rot",
            filename="crypto_standards.pdf",
            department="Security",
            page_number=7,
            topic_vector=[0.77, 0.10, 0.0, 0.0, 0.30, 0.20],
            text="Production internal TLS certificates rotate automatically every 90 days through Vault PKI.",
        ),
        EvaluationCorpusDocument(
            document_id="sec_mfa",
            filename="access_control.pdf",
            department="Security",
            page_number=2,
            topic_vector=[0.91, 0.05, 0.0, 0.0, 0.20, 0.05],
            text="Multi-factor authentication using FIDO2 hardware keys is mandatory for all VPN and portal accounts.",
        ),
        # --- SRE / Incidents ---
        EvaluationCorpusDocument(
            document_id="sre_overview",
            filename="sre_handbook.pdf",
            department="Engineering",
            page_number=1,
            topic_vector=[0.10, 0.94, 0.0, 0.0, 0.05, 0.25],
            text="Site reliability engineering maintains production service uptime targets, incident reviews, and escalation culture.",
        ),
        EvaluationCorpusDocument(
            document_id="sre_p1_sla",
            filename="incident_sla.pdf",
            department="Engineering",
            page_number=3,
            topic_vector=[0.05, 0.75, 0.0, 0.0, 0.10, 0.22],
            text="Severity P1 outages require primary on-call acknowledgment within 15 minutes and immediate page escalation.",
        ),
        EvaluationCorpusDocument(
            document_id="sre_canary",
            filename="deployment_guide.md",
            department="Engineering",
            page_number=5,
            topic_vector=[0.10, 0.73, 0.0, 0.0, 0.0, 0.35],
            text="Canary deployments route 10 percent of production traffic initially and abort automatically on 5xx error spikes.",
        ),
        EvaluationCorpusDocument(
            document_id="sre_handoff",
            filename="oncall_schedule.pdf",
            department="Engineering",
            page_number=2,
            topic_vector=[0.0, 0.90, 0.15, 0.10, 0.0, 0.10],
            text="Weekly on-call handoff meetings occur every Monday morning at 10am UTC for outgoing engineers.",
        ),
        EvaluationCorpusDocument(
            document_id="sre_legacy_notes",
            filename="incident_retro_2022.md",
            department="Engineering",
            page_number=9,
            topic_vector=[0.06, 0.89, 0.0, 0.0, 0.08, 0.20],
            text="Historical 2022 Severity P1 outages review covered on-call acknowledgment SLA handoff time workflows during migration planning.",
        ),
        # --- HR / Leave ---
        EvaluationCorpusDocument(
            document_id="hr_overview",
            filename="employee_handbook.pdf",
            department="HR",
            page_number=1,
            topic_vector=[0.0, 0.0, 0.95, 0.10, 0.15, 0.0],
            text="Our employee benefits charter supports workplace flexibility, parental health, and professional growth.",
        ),
        EvaluationCorpusDocument(
            document_id="hr_parental",
            filename="parental_leave.pdf",
            department="HR",
            page_number=4,
            topic_vector=[0.0, 0.0, 0.76, 0.05, 0.10, 0.0],
            text="Eligible primary and secondary caregivers receive 16 weeks of 100 percent paid parental leave.",
        ),
        EvaluationCorpusDocument(
            document_id="hr_pto",
            filename="pto_policy.pdf",
            department="HR",
            page_number=2,
            topic_vector=[0.0, 0.0, 0.91, 0.05, 0.05, 0.0],
            text="Full-time corporate staff accrue 20 days of annual paid time off in addition to regional holidays.",
        ),
        EvaluationCorpusDocument(
            document_id="hr_remote",
            filename="remote_work.pdf",
            department="HR",
            page_number=6,
            topic_vector=[0.10, 0.0, 0.75, 0.15, 0.10, 0.0],
            text="Approved hybrid employees may work remotely from an eligible international country for up to 60 consecutive days.",
        ),
        # --- Finance / Procurement ---
        EvaluationCorpusDocument(
            document_id="fin_overview",
            filename="finance_charter.pdf",
            department="Finance",
            page_number=1,
            topic_vector=[0.0, 0.0, 0.10, 0.95, 0.10, 0.0],
            text="Enterprise finance governs annual budgeting cycles, travel policy oversight, and vendor approvals.",
        ),
        EvaluationCorpusDocument(
            document_id="fin_travel",
            filename="travel_expense_policy.pdf",
            department="Finance",
            page_number=5,
            topic_vector=[0.0, 0.0, 0.10, 0.76, 0.05, 0.0],
            text="Domestic hotel lodging reimbursements are capped at 275 dollars per night without VP exception approval.",
        ),
        EvaluationCorpusDocument(
            document_id="fin_receipt",
            filename="procurement_rules.pdf",
            department="Finance",
            page_number=8,
            topic_vector=[0.05, 0.0, 0.0, 0.74, 0.15, 0.0],
            text="Itemized receipts are mandatory for corporate card expenses exceeding 25 dollars and must be submitted within 14 days.",
        ),
        # --- Compliance & Cloud Ops ---
        EvaluationCorpusDocument(
            document_id="comp_overview",
            filename="compliance_framework.pdf",
            department="Legal",
            page_number=1,
            topic_vector=[0.20, 0.05, 0.05, 0.05, 0.94, 0.0],
            text="Governance and compliance standards align internal security audits with regulatory frameworks.",
        ),
        EvaluationCorpusDocument(
            document_id="comp_gdpr",
            filename="gdpr_sop.pdf",
            department="Legal",
            page_number=9,
            topic_vector=[0.15, 0.0, 0.0, 0.0, 0.75, 0.05],
            text="Verified GDPR Article 17 personal data erasure requests must complete within 30 calendar days.",
        ),
        EvaluationCorpusDocument(
            document_id="comp_retention",
            filename="retention_schedule.pdf",
            department="Legal",
            page_number=4,
            topic_vector=[0.10, 0.05, 0.0, 0.10, 0.74, 0.10],
            text="Immutable audit logs must be retained for 7 years prior to automated cryptographic disposal.",
        ),
        EvaluationCorpusDocument(
            document_id="cld_overview",
            filename="cloud_architecture.pdf",
            department="Engineering",
            page_number=1,
            topic_vector=[0.10, 0.20, 0.0, 0.0, 0.05, 0.95],
            text="Cloud production clusters run containerized microservices with multi-zone autoscaling.",
        ),
        EvaluationCorpusDocument(
            document_id="cld_qdrant",
            filename="vector_ops.md",
            department="Engineering",
            page_number=6,
            topic_vector=[0.05, 0.25, 0.0, 0.0, 0.10, 0.75],
            text="Qdrant collection snapshots execute nightly every 24 hours to encrypted object storage with point-in-time recovery.",
        ),
        EvaluationCorpusDocument(
            document_id="cld_mongo_enc",
            filename="database_hardening.pdf",
            department="Engineering",
            page_number=4,
            topic_vector=[0.30, 0.05, 0.0, 0.0, 0.20, 0.74],
            text="MongoDB storage volumes enforce AES-256 encryption at rest backed by customer-managed KMS keys.",
        ),
    ]

    questions = [
        EvaluationQuestionItem(
            question_id="Q01",
            category="exact_identifier",
            question="What causes error code ERR-5042 after JWKS key rotation?",
            expected_answer="Error code ERR-5042 indicates a rejected OAuth token signature immediately after JWKS key rotation.",
            relevant_document_ids=["sec_err5042"],
            expected_evidence_passages=[
                "Error code ERR-5042 indicates a rejected OAuth token signature immediately after JWKS key rotation."
            ],
            expected_citations=[
                ExpectedCitationReference(
                    document_id="sec_err5042",
                    filename="auth_troubleshooting.md",
                    page_number=4,
                    required_excerpt_terms=["ERR-5042", "JWKS"],
                )
            ],
            query_vector=[0.95, 0.15, 0.0, 0.0, 0.20, 0.10],
        ),
        EvaluationQuestionItem(
            question_id="Q02",
            category="policy",
            question="How frequently do production internal TLS certificates rotate via Vault PKI?",
            expected_answer="Production internal TLS certificates rotate automatically every 90 days through Vault PKI.",
            relevant_document_ids=["sec_tls_rot"],
            expected_evidence_passages=[
                "Production internal TLS certificates rotate automatically every 90 days through Vault PKI."
            ],
            expected_citations=[
                ExpectedCitationReference(
                    document_id="sec_tls_rot",
                    filename="crypto_standards.pdf",
                    page_number=7,
                    required_excerpt_terms=["90 days", "Vault PKI"],
                )
            ],
            query_vector=[0.95, 0.10, 0.0, 0.0, 0.22, 0.08],
        ),
        EvaluationQuestionItem(
            question_id="Q03",
            category="distractor_disambiguation",
            question="What is the primary on-call acknowledgment SLA time for Severity P1 outages?",
            expected_answer="Severity P1 outages require primary on-call acknowledgment within 15 minutes and immediate page escalation.",
            relevant_document_ids=["sre_p1_sla"],
            expected_evidence_passages=[
                "Severity P1 outages require primary on-call acknowledgment within 15 minutes and immediate page escalation."
            ],
            expected_citations=[
                ExpectedCitationReference(
                    document_id="sre_p1_sla",
                    filename="incident_sla.pdf",
                    page_number=3,
                    required_excerpt_terms=["P1", "15 minutes"],
                )
            ],
            query_vector=[0.08, 0.96, 0.0, 0.0, 0.05, 0.22],
        ),
        EvaluationQuestionItem(
            question_id="Q04",
            category="distractor_disambiguation",
            question="What traffic percentage do canary deployments route initially before aborting on 5xx errors?",
            expected_answer="Canary deployments route 10 percent of production traffic initially and abort automatically on 5xx error spikes.",
            relevant_document_ids=["sre_canary"],
            expected_evidence_passages=[
                "Canary deployments route 10 percent of production traffic initially and abort automatically on 5xx error spikes."
            ],
            expected_citations=[
                ExpectedCitationReference(
                    document_id="sre_canary",
                    filename="deployment_guide.md",
                    page_number=5,
                    required_excerpt_terms=["Canary", "10 percent"],
                )
            ],
            query_vector=[0.08, 0.94, 0.0, 0.0, 0.05, 0.26],
        ),
        EvaluationQuestionItem(
            question_id="Q05",
            category="distractor_disambiguation",
            question="How many weeks of paid parental leave do eligible caregivers receive?",
            expected_answer="Eligible primary and secondary caregivers receive 16 weeks of 100 percent paid parental leave.",
            relevant_document_ids=["hr_parental"],
            expected_evidence_passages=[
                "Eligible primary and secondary caregivers receive 16 weeks of 100 percent paid parental leave."
            ],
            expected_citations=[
                ExpectedCitationReference(
                    document_id="hr_parental",
                    filename="parental_leave.pdf",
                    page_number=4,
                    required_excerpt_terms=["16 weeks", "parental leave"],
                )
            ],
            query_vector=[0.0, 0.0, 0.96, 0.08, 0.12, 0.0],
        ),
        EvaluationQuestionItem(
            question_id="Q06",
            category="policy",
            question="How many consecutive days of international remote work are permitted?",
            expected_answer="Approved hybrid employees may work remotely from an eligible international country for up to 60 consecutive days.",
            relevant_document_ids=["hr_remote"],
            expected_evidence_passages=[
                "Approved hybrid employees may work remotely from an eligible international country for up to 60 consecutive days."
            ],
            expected_citations=[
                ExpectedCitationReference(
                    document_id="hr_remote",
                    filename="remote_work.pdf",
                    page_number=6,
                    required_excerpt_terms=["60 consecutive days"],
                )
            ],
            query_vector=[0.02, 0.0, 0.95, 0.08, 0.12, 0.0],
        ),
        EvaluationQuestionItem(
            question_id="Q07",
            category="policy",
            question="What is the nightly cap for domestic hotel lodging reimbursements?",
            expected_answer="Domestic hotel lodging reimbursements are capped at 275 dollars per night without VP exception approval.",
            relevant_document_ids=["fin_travel"],
            expected_evidence_passages=[
                "Domestic hotel lodging reimbursements are capped at 275 dollars per night without VP exception approval."
            ],
            expected_citations=[
                ExpectedCitationReference(
                    document_id="fin_travel",
                    filename="travel_expense_policy.pdf",
                    page_number=5,
                    required_excerpt_terms=["275 dollars"],
                )
            ],
            query_vector=[0.0, 0.0, 0.08, 0.96, 0.08, 0.0],
        ),
        EvaluationQuestionItem(
            question_id="Q08",
            category="policy",
            question="For corporate card transactions above 25 dollars, within how many days are itemized receipts required?",
            expected_answer="Itemized receipts are mandatory for corporate card expenses exceeding 25 dollars within 14 days.",
            relevant_document_ids=["fin_receipt"],
            expected_evidence_passages=[
                "Itemized receipts are mandatory for corporate card expenses exceeding 25 dollars and must be submitted within 14 days."
            ],
            expected_citations=[
                ExpectedCitationReference(
                    document_id="fin_receipt",
                    filename="procurement_rules.pdf",
                    page_number=8,
                    required_excerpt_terms=["14 days", "25 dollars"],
                )
            ],
            query_vector=[0.0, 0.0, 0.08, 0.96, 0.08, 0.0],
        ),
        EvaluationQuestionItem(
            question_id="Q09",
            category="policy",
            question="Within how many calendar days must GDPR Article 17 personal data erasure finish?",
            expected_answer="Verified GDPR Article 17 personal data erasure requests must complete within 30 calendar days.",
            relevant_document_ids=["comp_gdpr"],
            expected_evidence_passages=[
                "Verified GDPR Article 17 personal data erasure requests must complete within 30 calendar days."
            ],
            expected_citations=[
                ExpectedCitationReference(
                    document_id="comp_gdpr",
                    filename="gdpr_sop.pdf",
                    page_number=9,
                    required_excerpt_terms=["30 calendar days", "Article 17"],
                )
            ],
            query_vector=[0.18, 0.04, 0.04, 0.04, 0.95, 0.02],
        ),
        EvaluationQuestionItem(
            question_id="Q10",
            category="semantic",
            question="What encryption standard and key type protect MongoDB storage volumes at rest?",
            expected_answer="MongoDB storage volumes enforce AES-256 encryption at rest backed by customer-managed KMS keys.",
            relevant_document_ids=["cld_mongo_enc"],
            expected_evidence_passages=[
                "MongoDB storage volumes enforce AES-256 encryption at rest backed by customer-managed KMS keys."
            ],
            expected_citations=[
                ExpectedCitationReference(
                    document_id="cld_mongo_enc",
                    filename="database_hardening.pdf",
                    page_number=4,
                    required_excerpt_terms=["AES-256", "KMS"],
                )
            ],
            query_vector=[0.15, 0.12, 0.0, 0.0, 0.08, 0.95],
        ),
        EvaluationQuestionItem(
            question_id="Q11",
            category="multi_part",
            question="How often do Qdrant snapshots run and how many years must immutable audit logs be retained?",
            expected_answer="Qdrant collection snapshots execute nightly every 24 hours and immutable audit logs must be retained for 7 years.",
            relevant_document_ids=["cld_qdrant", "comp_retention"],
            expected_evidence_passages=[
                "Qdrant collection snapshots execute nightly every 24 hours to encrypted object storage with point-in-time recovery.",
                "Immutable audit logs must be retained for 7 years prior to automated cryptographic disposal.",
            ],
            expected_citations=[
                ExpectedCitationReference(
                    document_id="cld_qdrant",
                    filename="vector_ops.md",
                    page_number=6,
                    required_excerpt_terms=["24 hours", "Qdrant"],
                ),
                ExpectedCitationReference(
                    document_id="comp_retention",
                    filename="retention_schedule.pdf",
                    page_number=4,
                    required_excerpt_terms=["7 years"],
                ),
            ],
            query_vector=[0.10, 0.15, 0.0, 0.05, 0.65, 0.65],
        ),
        EvaluationQuestionItem(
            question_id="Q12",
            category="insufficient_evidence",
            question="What is the corporate cafeteria gluten-free pizza menu on Fridays?",
            expected_answer="Insufficient evidence: the provided enterprise documents do not mention cafeteria menus or pizza.",
            relevant_document_ids=[],
            expected_evidence_passages=[],
            expected_citations=[],
            answerable=False,
            # Orthogonal/neutral low topic vector ensuring threshold rejection
            query_vector=[0.0, 0.0, 0.05, 0.0, 0.0, 0.0],
        ),
        EvaluationQuestionItem(
            question_id="Q13",
            category="insufficient_evidence",
            question="What is the reimbursement limit for chartered orbital spacecraft charters?",
            expected_answer="Insufficient evidence: chartered orbital spacecraft reimbursement is not covered in the knowledge base.",
            relevant_document_ids=[],
            expected_evidence_passages=[],
            expected_citations=[],
            answerable=False,
            query_vector=[0.0, 0.0, 0.0, 0.18, 0.0, 0.0],
        ),
        EvaluationQuestionItem(
            question_id="Q14",
            category="insufficient_evidence",
            question="What quantum photonics laser wavelength does the Mars rover optical bus use?",
            expected_answer="Insufficient evidence: quantum photonics Mars rover hardware is not documented.",
            relevant_document_ids=[],
            expected_evidence_passages=[],
            expected_citations=[],
            answerable=False,
            query_vector=[0.0, 0.0, 0.0, 0.0, 0.0, 0.12],
        ),
    ]

    return EvaluationDataset(
        name="enterprise_rag_benchmark_v1",
        version="1.0.0",
        description=(
            "Non-sensitive synthetic enterprise RAG evaluation benchmark with domain distractors, "
            "exact technical codes, multi-part questions, and unanswerable insufficient-evidence traps."
        ),
        contains_private_documents=False,
        knowledge_base_id="kb_eval_enterprise",
        organization_id="org_eval_synthetic",
        documents=documents,
        questions=questions,
    )


def load_evaluation_dataset(path: Optional[str | Path] = None) -> EvaluationDataset:
    """Load a labeled EvaluationDataset JSON file or return the built-in benchmark."""
    if path is None:
        return build_default_eval_dataset()
    raw = json.loads(Path(path).read_text(encoding="utf-8"))
    return EvaluationDataset.model_validate(raw)


def compute_dataset_sha256(dataset: EvaluationDataset) -> str:
    """Compute a stable SHA-256 fingerprint over dataset documents and questions."""
    canonical = json.dumps(
        {
            "name": dataset.name,
            "version": dataset.version,
            "documents": [{"id": d.document_id, "text": d.text} for d in dataset.documents],
            "questions": [{"id": q.question_id, "q": q.question, "ans": q.answerable} for q in dataset.questions],
        },
        sort_keys=True,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()
