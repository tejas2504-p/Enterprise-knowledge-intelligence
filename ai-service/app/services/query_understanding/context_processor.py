import inspect
import re
from typing import Any, Optional
from bson import ObjectId
from fastapi import HTTPException, status

from app.core.config import settings
from app.models.query_understanding import ConversationTurn


class ContextAwareQueryProcessor:
    """
    Safely prepares bounded conversation history and concise older-turn summaries
    for context-aware query resolution:
    - Enforces user, organization, and knowledge-base boundaries on MongoDB lookups
    - Strips internal reasoning tags and truncates turns cleanly
    - Bounds active window via configurable CONVERSATION_HISTORY_WINDOW / QUERY_MAX_HISTORY_TURNS
    - Summarizes older turns outside the active sliding window when necessary
    """

    def __init__(
        self,
        max_history_turns: Optional[int] = None,
        max_turn_chars: int = 500,
        summary_max_chars: Optional[int] = None,
        summarization_enabled: Optional[bool] = None,
    ):
        default_window = getattr(
            settings,
            "CONVERSATION_HISTORY_WINDOW",
            getattr(settings, "QUERY_MAX_HISTORY_TURNS", 6),
        )
        self.max_history_turns = max(
            1,
            int(max_history_turns if max_history_turns is not None else default_window),
        )
        self.max_turn_chars = max_turn_chars
        self.summary_max_chars = max(
            150,
            int(
                summary_max_chars
                if summary_max_chars is not None
                else getattr(settings, "CONVERSATION_SUMMARY_MAX_CHARS", 600)
            ),
        )
        self.summarization_enabled = (
            summarization_enabled
            if summarization_enabled is not None
            else bool(getattr(settings, "CONVERSATION_SUMMARIZATION_ENABLED", True))
        )

    @staticmethod
    def _clean_turn_content(text: str, max_chars: int) -> str:
        # Remove any hidden reasoning tags and normalize whitespace
        cleaned = re.sub(r"<(thought|thinking)>[\s\S]*?</\1>", "", text or "", flags=re.IGNORECASE)
        cleaned = re.sub(r"\s+", " ", cleaned).strip()
        if len(cleaned) > max_chars:
            cleaned = cleaned[:max_chars].rstrip() + "..."
        return cleaned

    def sanitize_turns(self, turns: list[ConversationTurn]) -> list[ConversationTurn]:
        """Keep at most the most recent N bounded conversation turns."""
        if not turns:
            return []

        bounded = turns[-self.max_history_turns :]
        cleaned: list[ConversationTurn] = []
        for t in bounded:
            txt = self._clean_turn_content(t.content, self.max_turn_chars)
            if txt:
                cleaned.append(ConversationTurn(role=t.role, content=txt))
        return cleaned

    def summarize_older_turns(
        self,
        older_turns: list[ConversationTurn],
        existing_summary: Optional[str] = None,
    ) -> Optional[str]:
        """
        Produce a concise, bounded summary of conversation turns outside the active window.
        """
        clean_existing = self._clean_turn_content(existing_summary or "", self.summary_max_chars)
        if not self.summarization_enabled:
            return clean_existing or None

        if not older_turns:
            return clean_existing or None

        segments: list[str] = []
        pending_q: Optional[str] = None
        for turn in older_turns:
            txt = self._clean_turn_content(turn.content, 130)
            if not txt:
                continue
            if turn.role == "user":
                if pending_q:
                    segments.append(f"Q: {pending_q}")
                pending_q = txt
            else:
                if pending_q:
                    segments.append(f"Q: {pending_q} -> A: {txt}")
                    pending_q = None
                else:
                    segments.append(f"A: {txt}")
        if pending_q:
            segments.append(f"Q: {pending_q}")

        if not segments:
            return clean_existing or None

        body = f"Earlier topics ({len(older_turns)} turns): " + " | ".join(segments)
        if clean_existing and clean_existing not in body:
            body = f"{clean_existing} | {body}"
        if len(body) > self.summary_max_chars:
            body = body[: self.summary_max_chars - 3].rstrip() + "..."
        return body

    def partition_and_summarize(
        self,
        turns: list[ConversationTurn],
        provided_summary: Optional[str] = None,
    ) -> tuple[list[ConversationTurn], Optional[str]]:
        """
        Split turns into the recent sliding window and a concise summary of older context.
        """
        if not turns:
            clean_sum = self._clean_turn_content(provided_summary or "", self.summary_max_chars)
            return [], clean_sum or None

        normalized: list[ConversationTurn] = []
        for t in turns:
            txt = self._clean_turn_content(t.content, self.max_turn_chars)
            if txt:
                normalized.append(ConversationTurn(role=t.role, content=txt))

        if len(normalized) <= self.max_history_turns:
            clean_sum = self._clean_turn_content(provided_summary or "", self.summary_max_chars)
            return normalized, clean_sum or None

        cutoff = len(normalized) - self.max_history_turns
        older_turns = normalized[:cutoff]
        recent_turns = normalized[cutoff:]
        summary = self.summarize_older_turns(older_turns, existing_summary=provided_summary)
        return recent_turns, summary

    async def resolve_context_with_summary(
        self,
        provided_history: Optional[list[ConversationTurn]] = None,
        provided_summary: Optional[str] = None,
        conversation_id: Optional[str] = None,
        db: Any = None,
        user_id: Optional[str] = None,
        user_role: str = "user",
        organization_id: Optional[str] = None,
        knowledge_base_id: Optional[str] = None,
    ) -> tuple[list[ConversationTurn], Optional[str]]:
        """
        Resolve sanitized recent history window and older-turn summary either from
        provided history or authorized MongoDB Conversation lookup.
        """
        if provided_history:
            return self.partition_and_summarize(provided_history, provided_summary=provided_summary)

        if not conversation_id or db is None:
            clean_sum = self._clean_turn_content(provided_summary or "", self.summary_max_chars)
            return [], clean_sum or None

        conv_coll = db["conversations"]
        find_one_fn = getattr(conv_coll, "find_one", None)
        if not callable(find_one_fn):
            clean_sum = self._clean_turn_content(provided_summary or "", self.summary_max_chars)
            return [], clean_sum or None

        query = {"_id": ObjectId(conversation_id)} if ObjectId.is_valid(conversation_id) else {"_id": conversation_id}
        conv_result = find_one_fn(query)
        conv = await conv_result if inspect.isawaitable(conv_result) else conv_result

        if not isinstance(conv, dict):
            clean_sum = self._clean_turn_content(provided_summary or "", self.summary_max_chars)
            return [], clean_sum or None

        conv_owner = str(conv.get("user", ""))
        if user_id and conv_owner and conv_owner != user_id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Not authorized to access conversation context",
            )

        canonical_role = (user_role or "user").strip().lower().replace("-", "_").replace(" ", "_")
        conv_org = conv.get("organization")
        if canonical_role != "super_admin" and organization_id and conv_org and conv_org != organization_id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Not authorized: conversation organization boundary mismatch",
            )

        conv_kb = str(conv.get("knowledgeBase", ""))
        if knowledge_base_id and conv_kb and conv_kb != knowledge_base_id:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Conversation belongs to a different Knowledge Base",
            )

        raw_messages = conv.get("messages") or []
        parsed_turns: list[ConversationTurn] = []
        for msg in raw_messages:
            if not isinstance(msg, dict):
                continue
            role = msg.get("role")
            content = msg.get("content")
            if role in ("user", "assistant") and isinstance(content, str) and content.strip():
                parsed_turns.append(ConversationTurn(role=role, content=content[:2000]))

        persisted_summary = provided_summary or conv.get("contextSummary")
        return self.partition_and_summarize(parsed_turns, provided_summary=persisted_summary)

    async def resolve_context(
        self,
        provided_history: Optional[list[ConversationTurn]] = None,
        conversation_id: Optional[str] = None,
        db: Any = None,
        user_id: Optional[str] = None,
        user_role: str = "user",
        organization_id: Optional[str] = None,
        knowledge_base_id: Optional[str] = None,
    ) -> list[ConversationTurn]:
        """Backward-compatible wrapper returning sanitized recent history turns."""
        recent, _ = await self.resolve_context_with_summary(
            provided_history=provided_history,
            conversation_id=conversation_id,
            db=db,
            user_id=user_id,
            user_role=user_role,
            organization_id=organization_id,
            knowledge_base_id=knowledge_base_id,
        )
        return recent
