"""Allow `python -m app.evaluation` invocation directly."""

from scripts.run_evaluation import main

if __name__ == "__main__":
    raise SystemExit(main())
