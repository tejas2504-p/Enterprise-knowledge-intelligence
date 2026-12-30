from unittest.mock import AsyncMock
from bson import ObjectId
from fastapi import HTTPException
import pytest

from app.services.rag_query_service import rag_query_service


@pytest.mark.asyncio
async def test_verify_kb_access_blocks_suspended_organization():
    kb_id = ObjectId()
    org_id = ObjectId()
    user_id = str(ObjectId())

    db = {
        "knowledgebases": AsyncMock(),
        "organizations": AsyncMock(),
    }
    db["knowledgebases"].find_one.return_value = {
        "_id": kb_id,
        "owner": user_id,
        "visibility": "organization",
        "organization": "org-a",
        "organizationRef": org_id,
        "status": "active",
    }
    db["organizations"].find_one.return_value = {
        "_id": org_id,
        "slug": "org-a",
        "status": "suspended",
        "isActive": False,
    }

    with pytest.raises(HTTPException) as exc:
        await rag_query_service.verify_kb_access(
            knowledge_base_id=str(kb_id),
            db=db,
            user_id=user_id,
            user_role="user",
            organization_id="org-a",
        )

    assert exc.value.status_code == 403
    assert "suspended or archived" in exc.value.detail.lower()


@pytest.mark.asyncio
async def test_verify_kb_access_accepts_organization_ref_or_slug_and_rejects_mismatch():
    kb_id = ObjectId()
    org_id = ObjectId()
    other_org_id = ObjectId()
    user_id = str(ObjectId())

    db = {
        "knowledgebases": AsyncMock(),
        "organizations": AsyncMock(),
    }
    db["knowledgebases"].find_one.return_value = {
        "_id": kb_id,
        "owner": user_id,
        "visibility": "organization",
        "organization": "org-a",
        "organizationRef": org_id,
        "status": "active",
    }
    db["organizations"].find_one.return_value = {
        "_id": org_id,
        "slug": "org-a",
        "status": "active",
        "isActive": True,
    }

    allowed_ctx = await rag_query_service.verify_kb_access(
        knowledge_base_id=str(kb_id),
        db=db,
        user_id=user_id,
        user_role="user",
        organization_id=str(org_id),
    )
    assert allowed_ctx["organization_id"] == "org-a"

    with pytest.raises(HTTPException) as exc:
        await rag_query_service.verify_kb_access(
            knowledge_base_id=str(kb_id),
            db=db,
            user_id=user_id,
            user_role="user",
            organization_id=str(other_org_id),
        )
    assert exc.value.status_code == 403
