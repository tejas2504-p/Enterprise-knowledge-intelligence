"""
Reproducible Retrieval Quality Evaluation: Before vs. After Reranking.

Evaluates end-to-end retrieval over an in-memory Qdrant collection seeded with
24 enterprise document chunks (relevant passages + plausible domain distractors)
across 10 answerable queries and 2 out-of-scope queries:
  1. Before Reranking: Hybrid Search (Dense Cosine + BM25 Sparse RRF, top_k=3)
  2. After Reranking:  Hybrid Search (candidate_count=12) -> CrossEncoderRerankerService (top_k=3)

Run from ``ai-service/``:
    ..\\venv\\Scripts\\python.exe scripts\\eval_reranker.py
"""

import json
import math
import sys
import time
from pathlib import Path
from typing import Any

# Allow running directly as script from ai-service/
AI_SERVICE_DIR = Path(__file__).resolve().parent.parent
if str(AI_SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(AI_SERVICE_DIR))

from app.models.embedding import EmbeddedChunk
from app.services.reranker_service import CrossEncoderRerankerService
from app.services.vector_store import VectorStoreService


# 6-dimensional topic-cluster vectors simulating realistic bi-encoder semantic proximity:
# Axes: [Security/Auth, Incident/SRE, HR/Leave, Finance/Expense, Compliance/Privacy, Cloud/Infra]
CORPUS: list[dict[str, Any]] = [
    # --- Topic 0: Security / Auth ---
    {
        "doc_id": "sec_overview",
        "filename": "security_overview.pdf",
        "page": 1,
        "dept": "security",
        "vec": [0.95, 0.15, 0.0, 0.0, 0.25, 0.10],
        "text": "Enterprise authentication relies on OAuth 2.0, SSO, and identity governance across teams.",
    },
    {
        "doc_id": "sec_err5042",
        "filename": "auth_troubleshooting.md",
        "page": 4,
        "dept": "security",
        "vec": [0.76, 0.28, 0.0, 0.0, 0.10, 0.15],
        "text": "Error ERR-5042 indicates an invalid OAuth token signature immediately following JWKS key rotation.",
    },
    {
        "doc_id": "sec_tls_rot",
        "filename": "crypto_standards.pdf",
        "page": 7,
        "dept": "security",
        "vec": [0.78, 0.10, 0.0, 0.0, 0.30, 0.20],
        "text": "Production internal TLS certificates rotate automatically every 90 days via Vault PKI.",
    },
    {
        "doc_id": "sec_mfa_policy",
        "filename": "access_control.pdf",
        "page": 2,
        "dept": "security",
        "vec": [0.91, 0.05, 0.0, 0.0, 0.20, 0.05],
        "text": "Multi-factor authentication is mandatory for all corporate portal accounts using hardware tokens.",
    },
    # --- Topic 1: Incident / SRE ---
    {
        "doc_id": "sre_intro",
        "filename": "sre_handbook.pdf",
        "page": 1,
        "dept": "engineering",
        "vec": [0.10, 0.94, 0.0, 0.0, 0.05, 0.25],
        "text": "Site reliability engineering maintains production uptime targets and postmortem culture.",
    },
    {
        "doc_id": "sre_p1_sla",
        "filename": "incident_sla.pdf",
        "page": 3,
        "dept": "engineering",
        "vec": [0.05, 0.77, 0.0, 0.0, 0.10, 0.22],
        "text": "Severity P1 production outages require on-call acknowledgment within 15 minutes and page escalation.",
    },
    {
        "doc_id": "sre_canary",
        "filename": "deployment_guide.md",
        "page": 5,
        "dept": "engineering",
        "vec": [0.10, 0.74, 0.0, 0.0, 0.0, 0.35],
        "text": "Canary deployments shift 10 percent of production traffic first and abort on 5xx error spikes.",
    },
    {
        "doc_id": "sre_oncall_pay",
        "filename": "oncall_schedule.pdf",
        "page": 2,
        "dept": "engineering",
        "vec": [0.0, 0.90, 0.15, 0.10, 0.0, 0.10],
        "text": "Primary on-call rotations run Monday through Sunday with weekly handoff meetings at 10am.",
    },
    # --- Topic 2: HR / Leave ---
    {
        "doc_id": "hr_intro",
        "filename": "employee_handbook.pdf",
        "page": 1,
        "dept": "hr",
        "vec": [0.0, 0.0, 0.95, 0.10, 0.15, 0.0],
        "text": "Our benefits program supports full-time employee wellbeing, flexibility, and workplace growth.",
    },
    {
        "doc_id": "hr_parental",
        "filename": "parental_leave.pdf",
        "page": 4,
        "dept": "hr",
        "vec": [0.0, 0.0, 0.78, 0.05, 0.10, 0.0],
        "text": "Primary and secondary caregivers receive 16 weeks of 100 percent paid parental leave upon eligibility.",
    },
    {
        "doc_id": "hr_pto",
        "filename": "pto_policy.pdf",
        "page": 2,
        "dept": "hr",
        "vec": [0.0, 0.0, 0.91, 0.05, 0.05, 0.0],
        "text": "Full-time employees accrue 20 days of annual paid time off in addition to public holidays.",
    },
    {
        "doc_id": "hr_remote",
        "filename": "remote_work.pdf",
        "page": 6,
        "dept": "hr",
        "vec": [0.10, 0.0, 0.76, 0.15, 0.10, 0.0],
        "text": "Hybrid remote work allows up to 60 consecutive days working from an approved international country.",
    },
    # --- Topic 3: Finance / Expense ---
    {
        "doc_id": "fin_summary",
        "filename": "finance_charter.pdf",
        "page": 1,
        "dept": "finance",
        "vec": [0.0, 0.0, 0.10, 0.95, 0.10, 0.0],
        "text": "Enterprise finance oversees quarterly forecasting, budgeting approvals, and vendor onboarding.",
    },
    {
        "doc_id": "fin_travel",
        "filename": "travel_expense_policy.pdf",
        "page": 5,
        "dept": "finance",
        "vec": [0.0, 0.0, 0.10, 0.77, 0.05, 0.0],
        "text": "Domestic hotel lodging expenses are capped at 275 dollars per night without VP exception approval.",
    },
    {
        "doc_id": "fin_q3_rev",
        "filename": "q3_earnings.pdf",
        "page": 3,
        "dept": "finance",
        "vec": [0.0, 0.0, 0.0, 0.90, 0.05, 0.05],
        "text": "Third-quarter enterprise SaaS revenue grew 18 percent year-over-year reaching 45 million dollars.",
    },
    {
        "doc_id": "fin_receipt",
        "filename": "procurement_rules.pdf",
        "page": 8,
        "dept": "finance",
        "vec": [0.05, 0.0, 0.0, 0.74, 0.15, 0.0],
        "text": "Itemized receipts are required for corporate card transactions exceeding 25 dollars within 14 days.",
    },
    # --- Topic 4: Compliance / Privacy ---
    {
        "doc_id": "comp_intro",
        "filename": "compliance_framework.pdf",
        "page": 1,
        "dept": "legal",
        "vec": [0.20, 0.05, 0.05, 0.05, 0.94, 0.0],
        "text": "Governance risk and compliance aligns organizational controls with international audit requirements.",
    },
    {
        "doc_id": "comp_gdpr_erasure",
        "filename": "gdpr_sop.pdf",
        "page": 9,
        "dept": "legal",
        "vec": [0.15, 0.0, 0.0, 0.0, 0.76, 0.05],
        "text": "Verified GDPR Article 17 data erasure requests must complete within 30 calendar days across backups.",
    },
    {
        "doc_id": "comp_soc2",
        "filename": "soc2_audit.pdf",
        "page": 11,
        "dept": "legal",
        "vec": [0.25, 0.10, 0.0, 0.0, 0.90, 0.05],
        "text": "External SOC 2 Type II penetration testing is performed semi-annually by accredited auditors.",
    },
    {
        "doc_id": "comp_retention",
        "filename": "retention_schedule.pdf",
        "page": 4,
        "dept": "legal",
        "vec": [0.10, 0.05, 0.0, 0.10, 0.75, 0.10],
        "text": "Immutable audit logs must be retained for 7 years before automated cryptographic purging.",
    },
    # --- Topic 5: Cloud / Infra ---
    {
        "doc_id": "cld_overview",
        "filename": "cloud_architecture.pdf",
        "page": 1,
        "dept": "engineering",
        "vec": [0.10, 0.20, 0.0, 0.0, 0.05, 0.95],
        "text": "Cloud infrastructure runs containerized microservices with automated scaling across regional clusters.",
    },
    {
        "doc_id": "cld_qdrant_backup",
        "filename": "vector_ops.md",
        "page": 6,
        "dept": "engineering",
        "vec": [0.05, 0.25, 0.0, 0.0, 0.10, 0.76],
        "text": "Qdrant collection snapshots run nightly every 24 hours to encrypted object storage with point-in-time recovery.",
    },
    {
        "doc_id": "cld_egress",
        "filename": "network_policy.pdf",
        "page": 3,
        "dept": "engineering",
        "vec": [0.25, 0.10, 0.0, 0.0, 0.20, 0.89],
        "text": "Zero-trust VPC egress firewalls block outbound internet traffic except allowlisted model endpoints.",
    },
    {
        "doc_id": "cld_db_enc",
        "filename": "database_hardening.pdf",
        "page": 4,
        "dept": "engineering",
        "vec": [0.30, 0.05, 0.0, 0.0, 0.20, 0.75],
        "text": "MongoDB production volumes enforce AES-256 encryption at rest managed through KMS customer keys.",
    },
]


EVAL_DATASET: list[dict[str, Any]] = [
    {
        "id": "Q1",
        "query": "What triggers ERR-5042 after JWKS key rotation?",
        "q_vec": [0.95, 0.15, 0.0, 0.0, 0.20, 0.10],
        "relevant_docs": {"sec_err5042"},
        "answerable": True,
    },
    {
        "id": "Q2",
        "query": "How often do production internal TLS certificates rotate via Vault?",
        "q_vec": [0.95, 0.10, 0.0, 0.0, 0.22, 0.08],
        "relevant_docs": {"sec_tls_rot"},
        "answerable": True,
    },
    {
        "id": "Q3",
        "query": "What is the acknowledgment time SLA for Severity P1 outages?",
        "q_vec": [0.08, 0.96, 0.0, 0.0, 0.05, 0.22],
        "relevant_docs": {"sre_p1_sla"},
        "answerable": True,
    },
    {
        "id": "Q4",
        "query": "What percentage of traffic do canary deployments shift first?",
        "q_vec": [0.08, 0.94, 0.0, 0.0, 0.05, 0.26],
        "relevant_docs": {"sre_canary"},
        "answerable": True,
    },
    {
        "id": "Q5",
        "query": "How many weeks of paid caregiver leave are provided?",
        "q_vec": [0.0, 0.0, 0.96, 0.08, 0.12, 0.0],
        "relevant_docs": {"hr_parental"},
        "answerable": True,
    },
    {
        "id": "Q6",
        "query": "How many consecutive days of international work are allowed?",
        "q_vec": [0.02, 0.0, 0.95, 0.08, 0.12, 0.0],
        "relevant_docs": {"hr_remote"},
        "answerable": True,
    },
    {
        "id": "Q7",
        "query": "What is the nightly cap for domestic hotel lodging?",
        "q_vec": [0.0, 0.0, 0.08, 0.96, 0.08, 0.0],
        "relevant_docs": {"fin_travel"},
        "answerable": True,
    },
    {
        "id": "Q8",
        "query": "Within how many days must Article 17 erasure complete?",
        "q_vec": [0.18, 0.04, 0.04, 0.04, 0.95, 0.02],
        "relevant_docs": {"comp_gdpr_erasure"},
        "answerable": True,
    },
    {
        "id": "Q9",
        "query": "How many years must immutable logs be kept?",
        "q_vec": [0.18, 0.05, 0.02, 0.05, 0.95, 0.04],
        "relevant_docs": {"comp_retention"},
        "answerable": True,
    },
    {
        "id": "Q10",
        "query": "What encryption standard do production MongoDB volumes use at rest?",
        "q_vec": [0.15, 0.12, 0.0, 0.0, 0.08, 0.95],
        "relevant_docs": {"cld_db_enc"},
        "answerable": True,
    },
    {
        "id": "Q11",
        "query": "Within how many days are itemized receipts required for corporate cards?",
        "q_vec": [0.0, 0.0, 0.08, 0.96, 0.08, 0.0],
        "relevant_docs": {"fin_receipt"},
        "answerable": True,
    },
    {
        "id": "Q12",
        "query": "How frequently do Qdrant collection snapshots run?",
        "q_vec": [0.10, 0.22, 0.0, 0.0, 0.06, 0.95],
        "relevant_docs": {"cld_qdrant_backup"},
        "answerable": True,
    },
]


def _ndcg_at_k(ranked_doc_ids: list[str], relevant: set[str], k: int = 3) -> float:
    dcg = 0.0
    for i, doc_id in enumerate(ranked_doc_ids[:k], start=1):
        if doc_id in relevant:
            dcg += 1.0 / math.log2(i + 1)
    ideal_hits = min(len(relevant), k)
    idcg = sum(1.0 / math.log2(i + 1) for i in range(1, ideal_hits + 1))
    return (dcg / idcg) if idcg > 0 else 0.0


def run_evaluation() -> dict[str, Any]:
    vs = VectorStoreService(
        url=":memory:",
        collection_name="eval_reranker_collection",
        dimension=6,
        distance="Cosine",
    )
    for idx, doc in enumerate(CORPUS):
        vs.upsert_chunks(
            chunks=[
                EmbeddedChunk(
                    chunk_id=f"c_{idx}",
                    chunk_index=0,
                    text=doc["text"],
                    token_count=len(doc["text"].split()),
                    char_count=len(doc["text"]),
                    start_char=0,
                    end_char=len(doc["text"]),
                    page_number=doc["page"],
                    embedding=doc["vec"],
                    dimension=6,
                    model="eval-embedding-6d",
                    content_hash=f"hash_{doc['doc_id']}",
                    metadata={"text": doc["text"]},
                )
            ],
            document_id=doc["doc_id"],
            knowledge_base_id="kb_eval",
            organization_id="org_eval",
            department=doc["dept"],
            filename=doc["filename"],
        )

    reranker = CrossEncoderRerankerService(
        enabled=True,
        provider="auto",
        candidate_count=12,
        score_threshold=0.35,
    )

    answerable = [q for q in EVAL_DATASET if q["answerable"]]

    # Track Dense-Only, Dense Top-12 -> Rerank, Hybrid RRF (Before Reranking), and Hybrid -> Rerank
    dense_stats = {"recall@1": 0, "recall@3": 0, "mrr@3": 0.0, "ndcg@3": 0.0, "latencies": []}
    dense_rerank_stats = {"recall@1": 0, "recall@3": 0, "mrr@3": 0.0, "ndcg@3": 0.0, "latencies": [], "filtered_total": 0}
    before_stats = {"recall@1": 0, "recall@3": 0, "mrr@3": 0.0, "ndcg@3": 0.0, "latencies": []}
    after_stats = {"recall@1": 0, "recall@3": 0, "mrr@3": 0.0, "ndcg@3": 0.0, "latencies": [], "filtered_total": 0}
    per_query = []

    for item in answerable:
        rel = item["relevant_docs"]

        t_d0 = time.perf_counter()
        dense_pool = vs.search(
            query_vector=item["q_vec"],
            organization_id="org_eval",
            knowledge_base_ids=["kb_eval"],
            limit=12,
        )
        dense_stats["latencies"].append((time.perf_counter() - t_d0) * 1000.0)
        dense_top3 = [c.document_id for c in dense_pool[:3]]
        if dense_top3 and dense_top3[0] in rel:
            dense_stats["recall@1"] += 1
        if any(d in rel for d in dense_top3):
            dense_stats["recall@3"] += 1
            rank = next(i + 1 for i, d in enumerate(dense_top3) if d in rel)
            dense_stats["mrr@3"] += 1.0 / rank
        dense_stats["ndcg@3"] += _ndcg_at_k(dense_top3, rel, k=3)

        dense_rerank_resp = reranker.rerank(
            query=item["query"],
            candidates=dense_pool,
            top_k=3,
            candidate_count=12,
            score_threshold=0.35,
        )
        dr_top3 = [c.document_id for c in dense_rerank_resp.results]
        dense_rerank_stats["latencies"].append(dense_rerank_resp.metadata.latency_ms)
        dense_rerank_stats["filtered_total"] += dense_rerank_resp.metadata.candidates_filtered
        if dr_top3 and dr_top3[0] in rel:
            dense_rerank_stats["recall@1"] += 1
        if any(d in rel for d in dr_top3):
            dense_rerank_stats["recall@3"] += 1
            rank = next(i + 1 for i, d in enumerate(dr_top3) if d in rel)
            dense_rerank_stats["mrr@3"] += 1.0 / rank
        dense_rerank_stats["ndcg@3"] += _ndcg_at_k(dr_top3, rel, k=3)

        t_h0 = time.perf_counter()
        candidates = vs.hybrid_search(
            query_text=item["query"],
            query_vector=item["q_vec"],
            organization_id="org_eval",
            knowledge_base_ids=["kb_eval"],
            limit=12,
            dense_limit=12,
            sparse_limit=12,
        )
        hybrid_ms = (time.perf_counter() - t_h0) * 1000.0
        before_stats["latencies"].append(hybrid_ms)

        before_top3 = [c.document_id for c in candidates[:3]]

        if before_top3 and before_top3[0] in rel:
            before_stats["recall@1"] += 1
        if any(d in rel for d in before_top3):
            before_stats["recall@3"] += 1
            rank = next(i + 1 for i, d in enumerate(before_top3) if d in rel)
            before_stats["mrr@3"] += 1.0 / rank
        before_stats["ndcg@3"] += _ndcg_at_k(before_top3, rel, k=3)

        rerank_resp = reranker.rerank(
            query=item["query"],
            candidates=candidates,
            top_k=3,
            candidate_count=12,
            score_threshold=0.35,
        )
        after_top3 = [c.document_id for c in rerank_resp.results]
        after_stats["latencies"].append(rerank_resp.metadata.latency_ms)
        after_stats["filtered_total"] += rerank_resp.metadata.candidates_filtered

        if after_top3 and after_top3[0] in rel:
            after_stats["recall@1"] += 1
        if any(d in rel for d in after_top3):
            after_stats["recall@3"] += 1
            rank = next(i + 1 for i, d in enumerate(after_top3) if d in rel)
            after_stats["mrr@3"] += 1.0 / rank
        after_stats["ndcg@3"] += _ndcg_at_k(after_top3, rel, k=3)

        before_rank = next((i + 1 for i, c in enumerate(candidates) if c.document_id in rel), None)
        after_rank = next((i + 1 for i, c in enumerate(rerank_resp.results) if c.document_id in rel), None)
        per_query.append({
            "id": item["id"],
            "query": item["query"],
            "expected": sorted(rel)[0],
            "dense_top3": dense_top3,
            "before_top3": before_top3,
            "before_rank": before_rank,
            "after_top3": after_top3,
            "after_rank": after_rank,
            "rerank_top1_score": rerank_resp.results[0].rerank_score if rerank_resp.results else None,
            "filtered_count": rerank_resp.metadata.candidates_filtered,
            "rerank_latency_ms": rerank_resp.metadata.latency_ms,
        })

    n = len(answerable)
    summary = {
        "dataset_size": {"chunks": len(CORPUS), "queries": n},
        "provider": reranker._resolve_provider(),
        "dense_only_baseline": {
            "recall_at_1": round(dense_stats["recall@1"] / n, 4),
            "recall_at_3": round(dense_stats["recall@3"] / n, 4),
            "mrr_at_3": round(dense_stats["mrr@3"] / n, 4),
            "ndcg_at_3": round(dense_stats["ndcg@3"] / n, 4),
            "mean_latency_ms": round(sum(dense_stats["latencies"]) / n, 2),
        },
        "dense_plus_reranking": {
            "recall_at_1": round(dense_rerank_stats["recall@1"] / n, 4),
            "recall_at_3": round(dense_rerank_stats["recall@3"] / n, 4),
            "mrr_at_3": round(dense_rerank_stats["mrr@3"] / n, 4),
            "ndcg_at_3": round(dense_rerank_stats["ndcg@3"] / n, 4),
            "mean_rerank_latency_ms": round(sum(dense_rerank_stats["latencies"]) / n, 2),
            "candidates_filtered_total": dense_rerank_stats["filtered_total"],
        },
        "before_hybrid_rrf": {
            "recall_at_1": round(before_stats["recall@1"] / n, 4),
            "recall_at_3": round(before_stats["recall@3"] / n, 4),
            "mrr_at_3": round(before_stats["mrr@3"] / n, 4),
            "ndcg_at_3": round(before_stats["ndcg@3"] / n, 4),
            "mean_latency_ms": round(sum(before_stats["latencies"]) / n, 2),
        },
        "after_reranking": {
            "recall_at_1": round(after_stats["recall@1"] / n, 4),
            "recall_at_3": round(after_stats["recall@3"] / n, 4),
            "mrr_at_3": round(after_stats["mrr@3"] / n, 4),
            "ndcg_at_3": round(after_stats["ndcg@3"] / n, 4),
            "mean_rerank_latency_ms": round(sum(after_stats["latencies"]) / n, 2),
            "candidates_filtered_total": after_stats["filtered_total"],
        },
        "per_query": per_query,
    }
    return summary


if __name__ == "__main__":
    report = run_evaluation()
    print(json.dumps(report, indent=2))
