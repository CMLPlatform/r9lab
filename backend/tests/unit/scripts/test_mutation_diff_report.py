"""Check that a partial mutation run cannot pass the survivor gate."""

import subprocess
import sys
from typing import TYPE_CHECKING

import pytest

from scripts.mutation_diff_report import selected_results

if TYPE_CHECKING:
    from pathlib import Path

FIRST = "app.example.x_run__mutmut_1"
SECOND = "app.example.x_run__mutmut_2"


def test_only_selected_mutants_count() -> None:
    """The thousands of unselected, unchecked mutants don't make the run incomplete."""
    results = f"    {FIRST}: killed\n    {SECOND}: not checked\n    app.other.x_run__mutmut_1: survived\n"
    assert selected_results({FIRST}, results) == {FIRST: "killed"}


@pytest.mark.parametrize("status", ["killed", "survived", "no tests", "caught by type check"])
def test_conclusive_result(status: str) -> None:
    """An uncovered mutant is a result, and remains visible as such."""
    assert selected_results({FIRST}, f"    {FIRST}: {status}\n") == {FIRST: status}


@pytest.mark.parametrize(
    "results",
    [
        "",
        f"    {FIRST}: not checked",
        f"    {FIRST}: timeout",
        f"    {FIRST}: segfault",
        f"    {FIRST}: suspicious",
        f"    {FIRST}: check was interrupted by user",
        f"    {FIRST}: skipped",
        f"    {FIRST}: killed\n    {FIRST}: survived",
    ],
)
def test_incomplete_result(results: str) -> None:
    """Missing, inconclusive, and contradictory results are not a pass."""
    with pytest.raises(ValueError, match=FIRST):
        selected_results({FIRST}, results)


def test_real_cli_exports_killed_mutants(tmp_path: Path) -> None:
    """Catch CLI or result-format changes on a locked mutmut upgrade."""
    pytest.importorskip("mutmut")
    (tmp_path / "pyproject.toml").write_text('[tool.mutmut]\nsource_paths = ["app"]\n', encoding="utf-8")
    (tmp_path / "app").mkdir()
    (tmp_path / "app" / "example.py").write_text("def run():\n    return 42\n", encoding="utf-8")
    (tmp_path / "tests").mkdir()
    (tmp_path / "tests" / "test_example.py").write_text(
        "from app.example import run\n\ndef test_run():\n    assert run() == 42\n", encoding="utf-8"
    )
    cli = [sys.executable, "-m", "mutmut"]
    subprocess.run(  # noqa: S603  # fixed CLI, disposable local fixture
        [*cli, "run", "--max-children", "1", FIRST], cwd=tmp_path, check=True, capture_output=True, timeout=30
    )
    results = subprocess.run(  # noqa: S603  # fixed CLI, disposable local fixture
        [*cli, "results", "--all", "true"], cwd=tmp_path, check=True, capture_output=True, text=True, timeout=30
    )
    assert selected_results({FIRST}, results.stdout) == {FIRST: "killed"}
