"""scripts/mutation_diff.py: which mutmut patterns a diff selects."""

import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

# The script imports mutmut, which only the mutation dependency group installs.
pytest.importorskip("mutmut")

SCRIPT = Path(__file__).resolve().parents[3] / "scripts" / "mutation_diff.py"

MODULE = """\
def plain(a):
    return a + 1


def stub():
    pass


@property
def decorated():
    return 2


def below():
    return 3


class Duck:
    def quack(self):
        return "quack" * 2
"""

pytestmark = pytest.mark.skipif(shutil.which("git") is None, reason="needs git")


def _git(repo: Path, *args: str) -> None:
    git = ["git", "-c", "user.name=Ada", "-c", "user.email=ada@example.org", *args]
    subprocess.run(git, cwd=repo, check=True)  # noqa: S603  # fixed arguments, git from PATH


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    """A git repo with one committed module under src/, mutated as pkg.mod."""
    (tmp_path / "pyproject.toml").write_text('[tool.mutmut]\nsource_paths = ["src"]\n', encoding="utf-8")
    (tmp_path / "src" / "pkg").mkdir(parents=True)
    (tmp_path / "src" / "pkg" / "mod.py").write_text(MODULE, encoding="utf-8")
    _git(tmp_path, "init", "-q")
    _git(tmp_path, "add", ".")
    _git(tmp_path, "commit", "-qm", "base", "--no-verify")
    return tmp_path


def _patterns(repo: Path, edit: str, new: str) -> list[str]:
    mod = repo / "src" / "pkg" / "mod.py"
    text = mod.read_text(encoding="utf-8")
    assert edit in text
    mod.write_text(text.replace(edit, new), encoding="utf-8")
    run = subprocess.run(  # noqa: S603  # fixed arguments
        [sys.executable, str(SCRIPT), "HEAD"],
        cwd=repo,
        check=True,
        capture_output=True,
        encoding="utf-8",
        env={**os.environ, "PYTHONIOENCODING": "utf-8"},
    )
    return run.stdout.split()


def test_a_changed_function_selects_its_mutants(repo: Path) -> None:
    """A changed function selects its mutants."""
    assert _patterns(repo, "a + 1", "a + 2") == ["pkg.mod.x_plain__mutmut_*"]


def test_a_changed_method_selects_its_mutants(repo: Path) -> None:
    """A changed method selects its mutants."""
    assert _patterns(repo, '"quack" * 2', '"quack" * 3') == ["pkg.mod.xǁDuckǁquack__mutmut_*"]


def test_a_function_without_mutants_selects_nothing(repo: Path) -> None:
    """A stub or a decorated function prints no pattern."""
    # Given only such a pattern, mutmut run stops with "nothing matches".
    assert _patterns(repo, "    pass\n", "    ...\n") == []
    assert _patterns(repo, "return 2", "return 4") == []


def test_deleting_a_decorator_selects_the_function_below(repo: Path) -> None:
    """Deleting a decorator selects the function it decorated."""
    assert _patterns(repo, "@property\n", "") == ["pkg.mod.x_decorated__mutmut_*"]
