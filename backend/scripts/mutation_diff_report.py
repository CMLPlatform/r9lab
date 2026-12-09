"""Check that mutmut produced a verdict for every mutant selected by the PR diff."""

import sys
from pathlib import Path

CONCLUSIVE = {"killed", "survived", "no tests", "caught by type check"}


def selected_results(selected: set[str], results: str) -> dict[str, str]:
    """Read `mutmut results --all true`, rejecting incomplete selected results."""
    found: dict[str, str] = {}
    for line in results.splitlines():
        name, _, status = line.strip().partition(": ")
        if name not in selected:
            continue
        if name in found:
            msg = f"duplicate result for {name}"
            raise ValueError(msg)
        if status not in CONCLUSIVE:
            msg = f"{name}: {status or 'missing verdict'}"
            raise ValueError(msg)
        found[name] = status
    if missing := selected - found.keys():
        msg = f"missing verdict for {min(missing)} ({len(missing)} absent)"
        raise ValueError(msg)
    return found


def main() -> None:
    """Write the selected outcomes or report why verdicts are incomplete."""
    report = Path("reports/mutation/diff")
    selected = set((report / "selected.txt").read_text(encoding="utf-8").splitlines())
    raw = (report / "all-results.txt").read_text(encoding="utf-8")
    try:
        outcomes = selected_results(selected, raw)
    except ValueError as exc:
        sys.exit(f"Mutation diff incomplete: {exc}")
    (report / "selected-results.txt").write_text(
        "".join(f"{name}: {outcomes[name]}\n" for name in sorted(outcomes)), encoding="utf-8"
    )


if __name__ == "__main__":
    main()
