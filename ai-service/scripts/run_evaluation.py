"""
Command-line runner for the Enterprise Knowledge Intelligence RAG Evaluation Framework.

Examples:
    ..\\venv\\Scripts\\python.exe scripts\\run_evaluation.py --mode offline --output-json evaluation_reports/latest.json --output-md evaluation_reports/latest.md
    ..\\venv\\Scripts\\python.exe -m app.evaluation --mode offline
"""

import argparse
import asyncio
import json
import sys
from pathlib import Path
from typing import Optional, Sequence

AI_SERVICE_DIR = Path(__file__).resolve().parent.parent
if str(AI_SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(AI_SERVICE_DIR))

from app.core.config import settings
from app.evaluation.dataset import load_evaluation_dataset
from app.evaluation.models import EvaluationReport, EvaluationRunConfig
from app.evaluation.ragas_adapter import EvaluationPrivacyError, EvaluationBudgetError
from app.evaluation.runner import (
    RagEvaluator,
    default_retrieval_strategies,
    format_markdown_report,
)
from app.services.embedding_service import sanitize_error_message


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Run comparative RAG evaluation (vector-only vs hybrid vs hybrid + reranking)."
    )
    parser.add_argument(
        "--dataset",
        type=str,
        default=None,
        help="Path to labeled EvaluationDataset JSON file (defaults to built-in enterprise benchmark).",
    )
    parser.add_argument(
        "--mode",
        type=str,
        choices=["offline", "mock", "gemini_judge", "ragas"],
        default=settings.EVAL_MODE if settings.EVAL_MODE in ("offline", "mock", "gemini_judge", "ragas") else "offline",
        help="Evaluation execution mode. 'offline' runs with zero paid API calls.",
    )
    parser.add_argument(
        "--top-k",
        type=int,
        default=settings.EVAL_TOP_K,
        help="Top-k contexts returned by each retrieval strategy.",
    )
    parser.add_argument(
        "--similarity-threshold",
        type=float,
        default=settings.EVAL_SIMILARITY_THRESHOLD,
        help="Dense cosine similarity threshold applied before context assembly.",
    )
    parser.add_argument(
        "--rerank-candidate-count",
        type=int,
        default=settings.EVAL_RERANK_CANDIDATE_COUNT,
        help="Number of retrieval candidates forwarded into cross-encoder reranking.",
    )
    parser.add_argument(
        "--rerank-threshold",
        type=float,
        default=settings.EVAL_RERANK_SCORE_THRESHOLD,
        help="Minimum reranker score required to keep a candidate passage.",
    )
    parser.add_argument(
        "--max-samples",
        type=int,
        default=settings.EVAL_MAX_SAMPLES,
        help="Cost guard capping maximum dataset questions evaluated per strategy.",
    )
    parser.add_argument(
        "--max-api-calls",
        type=int,
        default=settings.EVAL_MAX_API_CALLS,
        help="Maximum allowed external LLM/embedding/judge API calls.",
    )
    parser.add_argument(
        "--allow-external",
        action="store_true",
        default=settings.EVAL_ALLOW_EXTERNAL,
        help="Explicit opt-in allowing non-private external evaluation APIs.",
    )
    parser.add_argument(
        "--external-approved",
        action="store_true",
        default=settings.EVAL_EXTERNAL_APPROVED,
        help="Explicit governance approval flag confirming external evaluation authorization.",
    )
    parser.add_argument(
        "--allow-private-external",
        action="store_true",
        default=settings.EVAL_ALLOW_PRIVATE_EXTERNAL,
        help="Explicit override required before sending private/restricted documents externally.",
    )
    parser.add_argument(
        "--include-query-understanding",
        action="store_true",
        default=False,
        help="Enable Phase 4 Query Understanding during evaluated retrieval runs.",
    )
    parser.add_argument(
        "--disable-ragas",
        action="store_true",
        default=False,
        help="Skip invoking the optional Ragas adapter even if installed.",
    )
    parser.add_argument(
        "--output-json",
        type=str,
        default=None,
        help="Optional path to save full structured JSON EvaluationReport.",
    )
    parser.add_argument(
        "--output-md",
        type=str,
        default=None,
        help="Optional path to save formatted Markdown EvaluationReport.",
    )
    parser.add_argument(
        "--format",
        type=str,
        choices=["markdown", "json"],
        default="markdown",
        help="Stdout summary format.",
    )
    return parser


async def execute_cli_evaluation(
    argv: Optional[Sequence[str]] = None,
    evaluator: Optional[RagEvaluator] = None,
) -> EvaluationReport:
    parser = build_arg_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)

    dataset = load_evaluation_dataset(args.dataset)
    run_cfg = EvaluationRunConfig(
        eval_mode=args.mode,
        allow_external_evaluation=bool(args.allow_external),
        external_evaluation_approved=bool(args.external_approved),
        allow_private_documents_external=bool(args.allow_private_external),
        max_samples=max(1, args.max_samples),
        max_api_calls=max(0, args.max_api_calls),
        include_ragas_when_available=not args.disable_ragas,
    )

    strategies = default_retrieval_strategies(
        top_k=args.top_k,
        similarity_threshold=args.similarity_threshold,
        rerank_candidate_count=args.rerank_candidate_count,
        rerank_score_threshold=args.rerank_threshold,
        include_query_understanding=bool(args.include_query_understanding),
    )

    active_evaluator = evaluator or RagEvaluator()
    report = await active_evaluator.evaluate_dataset(
        dataset=dataset,
        config=run_cfg,
        strategies=strategies,
    )

    if args.output_json:
        json_path = Path(args.output_json)
        json_path.parent.mkdir(parents=True, exist_ok=True)
        json_path.write_text(json.dumps(report.model_dump(), indent=2), encoding="utf-8")

    md_text = format_markdown_report(report)
    if args.output_md:
        md_path = Path(args.output_md)
        md_path.parent.mkdir(parents=True, exist_ok=True)
        md_path.write_text(md_text, encoding="utf-8")

    if args.format == "json":
        print(json.dumps(report.model_dump(), indent=2))
    else:
        print(md_text)

    return report


def main(argv: Optional[Sequence[str]] = None) -> int:
    try:
        asyncio.run(execute_cli_evaluation(argv))
        return 0
    except (EvaluationPrivacyError, EvaluationBudgetError, ValueError, FileNotFoundError) as exc:
        print(f"[Evaluation Error] {sanitize_error_message(exc)}", file=sys.stderr)
        return 2
    except Exception as exc:
        print(f"[Evaluation Failed] {sanitize_error_message(exc)}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
