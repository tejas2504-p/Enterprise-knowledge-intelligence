import importlib.util
import logging
from typing import Any, Callable, Optional, Sequence

from app.evaluation.models import (
    CostSummary,
    EvaluationDataset,
    EvaluationRunConfig,
    QueryEvaluationResult,
    RagasIntegrationStatus,
)
from app.services.embedding_service import sanitize_error_message

logger = logging.getLogger(__name__)


class EvaluationPrivacyError(Exception):
    """Raised when evaluation attempts to send private data to an unauthorized external service."""


class EvaluationBudgetError(Exception):
    """Raised when configured evaluation API call budget is exhausted."""


def dataset_contains_private_documents(dataset: EvaluationDataset) -> bool:
    """Return True if the dataset is marked private or includes any private/restricted documents."""
    if dataset.contains_private_documents:
        return True
    return any(
        doc.contains_private_data or doc.visibility in ("private", "restricted")
        for doc in dataset.documents
    )


def validate_evaluation_privacy(
    dataset: EvaluationDataset,
    config: EvaluationRunConfig,
) -> None:
    """
    Enforce enterprise privacy boundaries before running external LLM/Ragas evaluations.

    - 'offline' and 'mock' runs never transmit document data externally.
    - 'gemini_judge' and 'ragas' require explicit allow_external_evaluation=True AND
      external_evaluation_approved=True.
    - Datasets containing private or restricted documents are strictly blocked from
      external evaluation unless allow_private_documents_external=True is also configured.
    """
    if config.eval_mode in ("offline", "mock"):
        return

    if not (config.allow_external_evaluation and config.external_evaluation_approved):
        raise EvaluationPrivacyError(
            "External evaluation blocked: set BOTH EVAL_ALLOW_EXTERNAL=true and "
            "EVAL_EXTERNAL_APPROVED=true (or --allow-external --external-approved) before "
            f"running eval_mode='{config.eval_mode}'."
        )

    if dataset_contains_private_documents(dataset) and not config.allow_private_documents_external:
        raise EvaluationPrivacyError(
            "Privacy guard blocked external evaluation: dataset contains private or restricted "
            "enterprise documents. Set EVAL_ALLOW_PRIVATE_EXTERNAL=true only with explicit authorization."
        )


class EvaluationCostTracker:
    """Tracks external LLM/embedding/judge/Ragas API usage against configurable budgets."""

    def __init__(self, max_api_calls: int = 100):
        self.summary = CostSummary(max_api_calls=max(0, int(max_api_calls)))

    def can_consume(self, amount: int = 1) -> bool:
        return (self.summary.total_external_api_calls + amount) <= self.summary.max_api_calls

    def record_call(self, kind: str, count: int = 1, enforce_budget: bool = True) -> None:
        if enforce_budget and not self.can_consume(count):
            self.summary.budget_exhausted = True
            raise EvaluationBudgetError(
                f"Evaluation API call budget exceeded (limit={self.summary.max_api_calls})."
            )
        if kind == "embedding":
            self.summary.embedding_calls += count
        elif kind == "generation":
            self.summary.generation_calls += count
        elif kind == "judge":
            self.summary.judge_calls += count
        elif kind == "ragas":
            self.summary.ragas_calls += count
        self.summary.total_external_api_calls += count


class RagasEvaluationAdapter:
    """
    Adapter integrating Ragas metrics where compatible with our pipeline and privacy policy.

    Converts retrieved contexts, citations, answers, and expected references into
    Ragas-compatible records (`user_input`, `response`, `retrieved_contexts`, `reference`).
    Supports:
    - Real `ragas` package execution when installed, compatible, and authorized
    - Mocked Ragas evaluator injection for automated tests
    - Safe structured reporting without crashing when `ragas` is not installed
    """

    def __init__(
        self,
        custom_runner: Optional[Callable[[list[dict[str, Any]]], dict[str, Any]]] = None,
    ):
        self.custom_runner = custom_runner

    @staticmethod
    def is_ragas_installed() -> bool:
        return importlib.util.find_spec("ragas") is not None

    @staticmethod
    def build_ragas_samples(
        samples: Sequence[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        """
        Convert pipeline evaluation outputs to canonical Ragas SingleTurnSample / EvaluationDataset dicts.
        Each item expects: question, answer, retrieved_contexts (list[str]), expected_answer.
        """
        formatted: list[dict[str, Any]] = []
        for s in samples:
            formatted.append(
                {
                    "user_input": s["question"],
                    "response": s["answer"],
                    "retrieved_contexts": list(s.get("retrieved_contexts") or []),
                    "reference": s.get("expected_answer") or "",
                }
            )
        return formatted

    def evaluate_strategy(
        self,
        samples: Sequence[dict[str, Any]],
        query_results: Sequence[QueryEvaluationResult],
        dataset: EvaluationDataset,
        config: EvaluationRunConfig,
        cost_tracker: EvaluationCostTracker,
        llm: Any = None,
        embeddings: Any = None,
    ) -> RagasIntegrationStatus:
        """
        Attempt Ragas evaluation if enabled and permitted; populate per-sample ragas_scores
        when executed or return transparent fallback status when skipped.
        """
        if not config.include_ragas_when_available:
            return RagasIntegrationStatus(
                package_installed=self.is_ragas_installed(),
                compatible=False,
                executed=False,
                reason="Ragas evaluation disabled in run configuration (include_ragas_when_available=False).",
            )

        if dataset_contains_private_documents(dataset) and not (
            config.allow_external_evaluation
            and config.external_evaluation_approved
            and config.allow_private_documents_external
        ):
            return RagasIntegrationStatus(
                package_installed=self.is_ragas_installed(),
                compatible=False,
                executed=False,
                blocked_by_privacy_policy=True,
                reason="Blocked sending private/restricted documents to Ragas without explicit external authorization.",
            )

        if not samples:
            return RagasIntegrationStatus(
                package_installed=self.is_ragas_installed(),
                compatible=True,
                executed=False,
                reason="No evaluation samples to score.",
            )

        ragas_rows = self.build_ragas_samples(samples)

        # Path 1: Injected Ragas runner (mocked tests or custom harness)
        if self.custom_runner is not None:
            if config.eval_mode not in ("offline", "mock"):
                try:
                    cost_tracker.record_call("ragas", count=len(ragas_rows))
                except EvaluationBudgetError as exc:
                    return RagasIntegrationStatus(
                        package_installed=self.is_ragas_installed(),
                        compatible=True,
                        executed=False,
                        reason=sanitize_error_message(exc),
                    )
            try:
                raw_out = self.custom_runner(ragas_rows)
                per_sample = list(raw_out.get("per_sample") or [])
                agg = dict(raw_out.get("aggregate") or {})
                for idx, qr in enumerate(query_results):
                    if idx < len(per_sample) and isinstance(per_sample[idx], dict):
                        qr.ragas_scores = {
                            k: (round(float(v), 4) if isinstance(v, (int, float)) else None)
                            for k, v in per_sample[idx].items()
                        }
                return RagasIntegrationStatus(
                    package_installed=self.is_ragas_installed(),
                    compatible=True,
                    executed=True,
                    reason="Executed via configured Ragas evaluator.",
                    aggregate_scores={
                        k: (round(float(v), 4) if isinstance(v, (int, float)) else None)
                        for k, v in agg.items()
                    },
                )
            except Exception as exc:
                safe_err = sanitize_error_message(exc)
                logger.warning("Ragas runner failed cleanly: %s", safe_err)
                return RagasIntegrationStatus(
                    package_installed=self.is_ragas_installed(),
                    compatible=False,
                    executed=False,
                    reason=f"Ragas execution error (custom metrics preserved): {safe_err}",
                )

        # Path 2: Native installed `ragas` package (only runs externally when privacy + budget permit)
        if not self.is_ragas_installed():
            return RagasIntegrationStatus(
                package_installed=False,
                compatible=False,
                executed=False,
                reason="Optional 'ragas' package is not installed; scored with built-in Ragas-aligned + custom evaluators.",
            )

        if config.eval_mode in ("offline", "mock"):
            return RagasIntegrationStatus(
                package_installed=True,
                compatible=True,
                executed=False,
                reason=f"Skipped live external Ragas calls in eval_mode='{config.eval_mode}' to keep zero paid API cost.",
            )

        if not (config.allow_external_evaluation and config.external_evaluation_approved):
            return RagasIntegrationStatus(
                package_installed=True,
                compatible=False,
                executed=False,
                blocked_by_privacy_policy=True,
                reason="Blocked external Ragas evaluation without allow_external_evaluation & external_evaluation_approved.",
            )

        try:
            cost_tracker.record_call("ragas", count=len(ragas_rows))
            from ragas import EvaluationDataset as RagasDataset, SingleTurnSample, evaluate
            from ragas.metrics import (
                answer_relevancy,
                context_precision,
                context_recall,
                faithfulness,
            )

            ragas_samples = [SingleTurnSample(**row) for row in ragas_rows]
            dataset_obj = RagasDataset(samples=ragas_samples)
            metrics = [faithfulness, answer_relevancy, context_precision, context_recall]
            eval_kwargs: dict[str, Any] = {"dataset": dataset_obj, "metrics": metrics}
            if llm is not None:
                eval_kwargs["llm"] = llm
            if embeddings is not None:
                eval_kwargs["embeddings"] = embeddings

            result = evaluate(**eval_kwargs)
            df = result.to_pandas()
            metric_cols = [c for c in ("faithfulness", "answer_relevancy", "context_precision", "context_recall") if c in df.columns]
            agg_scores: dict[str, Optional[float]] = {}
            for col in metric_cols:
                vals = [float(x) for x in df[col].dropna().tolist()]
                agg_scores[col] = round(sum(vals) / len(vals), 4) if vals else None

            for idx, qr in enumerate(query_results):
                if idx < len(df):
                    row_dict: dict[str, Optional[float]] = {}
                    for col in metric_cols:
                        raw_val = df.iloc[idx][col]
                        row_dict[col] = round(float(raw_val), 4) if raw_val == raw_val else None
                    qr.ragas_scores = row_dict

            return RagasIntegrationStatus(
                package_installed=True,
                compatible=True,
                executed=True,
                reason="Executed native Ragas EvaluationDataset scoring.",
                aggregate_scores=agg_scores,
            )
        except Exception as exc:
            safe_err = sanitize_error_message(exc)
            logger.warning("Native Ragas integration fallback triggered: %s", safe_err)
            return RagasIntegrationStatus(
                package_installed=True,
                compatible=False,
                executed=False,
                reason=f"Ragas compatibility fallback (custom metrics preserved): {safe_err}",
            )
