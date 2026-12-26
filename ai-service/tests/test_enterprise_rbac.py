from unittest.mock import AsyncMock, MagicMock
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from main import app
from app.core.config import settings
from app.core.security import sign_user_context_token
from app.models.embedding import EmbeddedChunk
from app.models.rag import RagQueryRequest
from app.services.query_understanding.context_processor import ContextAwareQueryProcessor
from app.services.rag_query_service import RagQueryService, normalize_role
from app.services.reranker_service import CrossEncoderRerankerService
from app.services.vector_store import VectorStoreService


def _unit_vec(idx: int, dim: int = 4) -> list[float]:
    vec = [0.0] * dim
    vec[idx] = 1.0
    return vec


def _make_embedded_chunk(chunk_id: str, idx: int, text: str, vec: list[float], **meta) -> EmbeddedChunk:
    return EmbeddedChunk(
        chunk_id=chunk_id,
        chunk_index=idx,
        text=text,
        token_count=max(1, len(text.split())),
        char_count=len(text),
        start_char=0,
        end_char=len(text),
        page_number=meta.get("page_number", 1),
        embedding=vec,
        dimension=len(vec),
        model=getattr(settings, "EMBEDDING_MODEL", "text-embedding-004"),
        content_hash=f"hash_{chunk_id}_{idx}",
        metadata={
            "text": text,
            "organization_id": meta.get("organization_id"),
            "department": meta.get("department"),
            "visibility": meta.get("visibility", "public"),
            "filename": meta.get("filename", f"{chunk_id}.txt"),
        },
    )


def _create_seeded_qdrant_store() -> VectorStoreService:
    vs = VectorStoreService(
        collection_name="test_rbac_enterprise_qdrant",
        dimension=4,
        url=":memory:",
    )
    vs.ensure_collection(allow_recreate=True)

    # Org Alpha Engineering public doc + restricted executive doc
    vs.upsert_chunks(
        chunks=[_make_embedded_chunk("c_eng_pub", 0, "Engineering deployment runbook requires two peer reviewers.", _unit_vec(0))],
        document_id="doc_alpha_eng_public",
        knowledge_base_id="kb_alpha_org",
        organization_id="org_alpha",
        department="Engineering",
        filename="runbook.pdf",
    )
    vs.upsert_chunks(
        chunks=[_make_embedded_chunk("c_exec_secret", 0, "Secret acquisition valuation term sheet is $500M.", _unit_vec(0))],
        document_id="doc_alpha_restricted",
        knowledge_base_id="kb_alpha_org",
        organization_id="org_alpha",
        department="Executive",
        filename="merger.pdf",
    )
    # Org Alpha shared doc where Bob is ACL-granted and Eve is explicitly denied
    vs.upsert_chunks(
        chunks=[_make_embedded_chunk("c_acl_doc", 0, "Q4 bonus pool formula targets 12% operating margin.", _unit_vec(0))],
        document_id="doc_alpha_acl",
        knowledge_base_id="kb_alpha_org",
        organization_id="org_alpha",
        department="Finance",
        filename="bonus_acl.pdf",
    )
    # Org Beta completely separate tenant document inside identical KB shape
    vs.upsert_chunks(
        chunks=[_make_embedded_chunk("c_beta", 0, "Org Beta proprietary encryption key rotation happens every 14 days.", _unit_vec(0))],
        document_id="doc_beta_secret",
        knowledge_base_id="kb_beta_org",
        organization_id="org_beta",
        department="Engineering",
        filename="beta_crypto.pdf",
    )
    return vs


def test_role_normalization_variants():
    assert normalize_role("super_admin") == "super_admin"
    assert normalize_role("admin") == "org_admin"
    assert normalize_role("org_admin") == "org_admin"
    assert normalize_role("organization-admin") == "org_admin"
    assert normalize_role("dept_admin") == "dept_admin"
    assert normalize_role("Department Admin") == "dept_admin"
    assert normalize_role("user") == "user"
    assert normalize_role(None) == "user"


@pytest.mark.anyio
async def test_qdrant_hybrid_and_reranking_respect_rbac_and_document_acls():
    vs = _create_seeded_qdrant_store()

    # Deterministic mock local reranker scoring all surviving candidates smoothly
    mock_reranker = CrossEncoderRerankerService(
        enabled=True,
        provider="local_cross_encoder",
        score_threshold=0.1,
        model_loader=lambda model, device: MagicMock(predict=lambda pairs: [0.95] * len(pairs)),
    )

    mock_embed = MagicMock()
    mock_embed.embed_texts.return_value = MagicMock(embeddings=[_unit_vec(0)])

    mock_llm = MagicMock()
    mock_llm.generate_rag_answer.return_value = "Grounded evidence [Evidence 1]."
    mock_llm.model_name = "gemini-2.5-flash"

    mock_kb_alpha = {
        "_id": "kb_alpha_org",
        "owner": "user_owner",
        "organization": "org_alpha",
        "department": "Engineering",
        "visibility": "organization",
        "status": "active",
    }
    mock_kb_beta = {
        "_id": "kb_beta_org",
        "owner": "user_beta_owner",
        "organization": "org_beta",
        "department": "Engineering",
        "visibility": "organization",
        "status": "active",
    }

    alpha_docs = [
        {
            "_id": "doc_alpha_eng_public",
            "knowledgeBase": "kb_alpha_org",
            "organization": "org_alpha",
            "department": "Engineering",
            "visibility": "public",
            "uploadedBy": "user_owner",
            "indexingStatus": "indexed",
        },
        {
            "_id": "doc_alpha_restricted",
            "knowledgeBase": "kb_alpha_org",
            "organization": "org_alpha",
            "department": "Executive",
            "visibility": "restricted",
            "uploadedBy": "user_owner",
            "indexingStatus": "indexed",
        },
        {
            "_id": "doc_alpha_acl",
            "knowledgeBase": "kb_alpha_org",
            "organization": "org_alpha",
            "department": "Finance",
            "visibility": "restricted",
            "permissions": [{"user": "user_bob", "access": "read"}],
            "deniedUsers": ["user_eve"],
            "uploadedBy": "user_owner",
            "indexingStatus": "indexed",
        },
    ]

    async def find_kb(query):
        target_id = str(query.get("_id"))
        if target_id == "kb_alpha_org":
            return mock_kb_alpha
        if target_id == "kb_beta_org":
            return mock_kb_beta
        return None

    docs_cursor = MagicMock()
    docs_cursor.to_list = AsyncMock(return_value=alpha_docs)

    mock_db = {
        "knowledgebases": MagicMock(find_one=AsyncMock(side_effect=find_kb)),
        "documents": MagicMock(find=MagicMock(return_value=docs_cursor)),
    }

    rag = RagQueryService(
        vector_store=vs,
        embedding_service=mock_embed,
        generation_service=mock_llm,
        reranker_service=mock_reranker,
    )

    # 1. Bob (user_bob) has public doc + ACL-granted doc_alpha_acl, NEVER restricted doc_alpha_restricted
    resp_bob = await rag.execute_query(
        request=RagQueryRequest(
            question="bonus valuation deployment",
            knowledgeBaseId="kb_alpha_org",
            enable_query_understanding=False,
            similarity_threshold=0.0,
        ),
        db=mock_db,
        user_id="user_bob",
        user_role="user",
        user_department="Engineering",
        organization_id="org_alpha",
    )
    bob_cited_docs = {c.document_id for c in resp_bob.citations}
    assert "doc_alpha_restricted" not in bob_cited_docs
    assert "doc_beta_secret" not in bob_cited_docs
    assert "doc_alpha_acl" in bob_cited_docs or "doc_alpha_eng_public" in bob_cited_docs

    # Verify LLM context never saw restricted acquisition text
    llm_evidence = mock_llm.generate_rag_answer.call_args.kwargs["evidence_items"]
    assert all("acquisition valuation" not in item["text"] for item in llm_evidence)

    # 2. Eve (user_eve) is in deniedUsers on doc_alpha_acl -> never retrieves it
    resp_eve = await rag.execute_query(
        request=RagQueryRequest(
            question="bonus pool operating margin",
            knowledgeBaseId="kb_alpha_org",
            enable_query_understanding=False,
            similarity_threshold=0.0,
        ),
        db=mock_db,
        user_id="user_eve",
        user_role="user",
        user_department="Finance",
        organization_id="org_alpha",
    )
    eve_cited_docs = {c.document_id for c in resp_eve.citations}
    assert "doc_alpha_acl" not in eve_cited_docs
    assert "doc_alpha_restricted" not in eve_cited_docs

    # 3. Org Admin of Org Beta guessing Alpha KB ID MUST receive 403
    with pytest.raises(HTTPException) as exc_cross_org:
        await rag.execute_query(
            request=RagQueryRequest(question="What is the bonus?", knowledgeBaseId="kb_alpha_org"),
            db=mock_db,
            user_id="user_beta_admin",
            user_role="org_admin",
            organization_id="org_beta",
        )
    assert exc_cross_org.value.status_code == 403
    assert "organization boundary mismatch" in exc_cross_org.value.detail

    # 4. Super Admin can legitimately query Org Beta KB across organization boundary
    beta_docs_cursor = MagicMock()
    beta_docs_cursor.to_list = AsyncMock(
        return_value=[
            {
                "_id": "doc_beta_secret",
                "knowledgeBase": "kb_beta_org",
                "organization": "org_beta",
                "department": "Engineering",
                "visibility": "restricted",
                "uploadedBy": "user_beta_owner",
                "indexingStatus": "indexed",
            }
        ]
    )
    mock_db_beta = {
        "knowledgebases": MagicMock(find_one=AsyncMock(side_effect=find_kb)),
        "documents": MagicMock(find=MagicMock(return_value=beta_docs_cursor)),
    }
    resp_super = await rag.execute_query(
        request=RagQueryRequest(
            question="encryption key rotation",
            knowledgeBaseId="kb_beta_org",
            enable_query_understanding=False,
            similarity_threshold=0.0,
        ),
        db=mock_db_beta,
        user_id="user_super",
        user_role="super_admin",
        organization_id=None,
    )
    assert [c.document_id for c in resp_super.citations] == ["doc_beta_secret"]


@pytest.mark.anyio
async def test_department_kb_allowed_departments_and_private_doc_inheritance():
    rag = RagQueryService()

    dept_kb = {
        "_id": "kb_hr_dept",
        "owner": "hr_lead",
        "organization": "org_alpha",
        "department": "HR",
        "allowedDepartments": ["Legal"],
        "visibility": "department",
        "permissions": [{"user": "eng_guest", "role": "viewer"}],
        "status": "active",
    }
    mock_db = {"knowledgebases": MagicMock(find_one=AsyncMock(return_value=dept_kb))}

    # Engineering user NOT in HR/Legal/ACL -> 403
    with pytest.raises(HTTPException) as exc_eng:
        await rag.verify_kb_access(
            knowledge_base_id="kb_hr_dept",
            db=mock_db,
            user_id="random_eng",
            user_role="user",
            user_department="Engineering",
            organization_id="org_alpha",
        )
    assert exc_eng.value.status_code == 403

    # Legal user allowed via allowedDepartments
    legal_ctx = await rag.verify_kb_access(
        knowledge_base_id="kb_hr_dept",
        db=mock_db,
        user_id="legal_user",
        user_role="dept_admin",
        user_department="Legal",
        organization_id="org_alpha",
    )
    assert legal_ctx["knowledge_base_id"] == "kb_hr_dept"

    # Engineering user with explicit KB 'viewer' ACL allowed
    guest_ctx = await rag.verify_kb_access(
        knowledge_base_id="kb_hr_dept",
        db=mock_db,
        user_id="eng_guest",
        user_role="user",
        user_department="Engineering",
        organization_id="org_alpha",
    )
    assert guest_ctx["kb_acl_role"] == "viewer"

    # Invited KB viewer inherits read access to public HR docs, blocked from uninherited private & restricted docs
    hr_docs_cursor = MagicMock()
    hr_docs_cursor.to_list = AsyncMock(
        return_value=[
            {
                "_id": "doc_hr_pub",
                "knowledgeBase": "kb_hr_dept",
                "organization": "org_alpha",
                "department": "HR",
                "visibility": "public",
                "uploadedBy": "hr_lead",
                "indexingStatus": "indexed",
            },
            {
                "_id": "doc_hr_uninherited_priv",
                "knowledgeBase": "kb_hr_dept",
                "organization": "org_alpha",
                "department": "HR",
                "visibility": "private",
                "inheritKbPermissions": False,
                "uploadedBy": "hr_lead",
                "indexingStatus": "indexed",
            },
            {
                "_id": "doc_hr_restricted",
                "knowledgeBase": "kb_hr_dept",
                "organization": "org_alpha",
                "department": "HR",
                "visibility": "restricted",
                "uploadedBy": "hr_lead",
                "indexingStatus": "indexed",
            },
        ]
    )
    allowed_ids, _ = await rag.get_authorized_document_ids(
        knowledge_base_id="kb_hr_dept",
        kb_context=guest_ctx,
        db={"documents": MagicMock(find=MagicMock(return_value=hr_docs_cursor))},
        user_id="eng_guest",
        user_role="user",
        user_department="Engineering",
        organization_id="org_alpha",
    )
    assert allowed_ids == ["doc_hr_pub"]


@pytest.mark.anyio
async def test_context_processor_blocks_cross_user_and_cross_org_even_for_admins():
    processor = ContextAwareQueryProcessor(max_history_turns=6)
    mock_db = {
        "conversations": MagicMock(
            find_one=AsyncMock(
                return_value={
                    "_id": "6741b0000000000000000099",
                    "user": "user_alice",
                    "organization": "org_alpha",
                    "knowledgeBase": "kb_alpha_org",
                    "messages": [{"role": "user", "content": "Alice private query"}],
                }
            )
        )
    }

    # Even an org_admin or super_admin cannot read another user's private conversation memory
    with pytest.raises(HTTPException) as exc_admin:
        await processor.resolve_context_with_summary(
            conversation_id="6741b0000000000000000099",
            db=mock_db,
            user_id="admin_other",
            user_role="org_admin",
            organization_id="org_alpha",
        )
    assert exc_admin.value.status_code == 403


def test_api_rejects_forged_role_or_org_claims_in_context_token():
    client = TestClient(app)

    # Forged signature claiming super_admin
    forged_token = sign_user_context_token(
        user_id="attacker_1",
        role="super_admin",
        organization_id="org_alpha",
        secret="wrong_secret_key",
    )
    res_forged = client.post(
        "/api/rag/query",
        json={"question": "Any secrets?", "knowledgeBaseId": "kb_alpha_org"},
        headers={
            "x-api-key": settings.SERVICE_API_KEY,
            "x-user-context-token": forged_token,
        },
    )
    assert res_forged.status_code == 401

    # Expired token rejected
    expired_token = sign_user_context_token(
        user_id="attacker_1",
        role="user",
        organization_id="org_alpha",
        secret=settings.SERVICE_API_KEY,
        ttl_seconds=-10,
    )
    res_expired = client.post(
        "/api/rag/query",
        json={"question": "Any secrets?", "knowledgeBaseId": "kb_alpha_org"},
        headers={
            "x-api-key": settings.SERVICE_API_KEY,
            "x-user-context-token": expired_token,
        },
    )
    assert res_expired.status_code == 401

    # Mismatched x-user-id header against validly signed user context rejected
    valid_token = sign_user_context_token(
        user_id="user_bob",
        role="user",
        organization_id="org_alpha",
        secret=settings.SERVICE_API_KEY,
    )
    res_mismatch = client.post(
        "/api/rag/analyze-query",
        json={"question": "Analyze?", "knowledgeBaseId": "kb_alpha_org"},
        headers={
            "x-api-key": settings.SERVICE_API_KEY,
            "x-user-context-token": valid_token,
            "x-user-id": "user_admin_spoofed",
        },
    )
    assert res_mismatch.status_code == 401
