"""scripts/mutation_diff.py: which mutants a diff selects."""

import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

# The script imports mutmut, which only the mutation dependency group installs.
pytest.importorskip("mutmut")
from scripts import mutation_diff

SCRIPT = Path(__file__).resolve().parents[3] / "scripts" / "mutation_diff.py"

MODULE = """\
def plain(a):
    keep = a * 4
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


def combine(a, b, original):
    bar(
        a,
        original,
        b,
    )
    return b + 1


def grouped(a, original):
    bar(
        a,
        a,
        original,
        None,
        None,
        None,
    )


async def cors(app):
    app.add_middleware(
        headers=[
            OLD_HEADER,
        ],
        cache=True,
    )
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


def _patterns(repo: Path, edit: str = "", new: str = "") -> list[str]:
    mod = repo / "src" / "pkg" / "mod.py"
    if edit:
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
    assert _patterns(repo, "a + 1", "a + 2") == ["pkg.mod.x_plain__mutmut_4", "pkg.mod.x_plain__mutmut_5"]


def test_a_changed_method_selects_its_mutants(repo: Path) -> None:
    """A changed method selects its mutants."""
    assert _patterns(repo, '"quack" * 2', '"quack" * 3') == [f"pkg.mod.xǁDuckǁquack__mutmut_{i}" for i in range(1, 5)]


def test_a_function_without_mutants_selects_nothing(repo: Path) -> None:
    """A stub or a decorated function prints no pattern."""
    # Given only such a pattern, mutmut run stops with "nothing matches".
    assert _patterns(repo, "    pass\n", "    ...\n") == []
    assert _patterns(repo, "return 2", "return 4") == []


def test_deleting_a_decorator_selects_the_function_below(repo: Path) -> None:
    """Deleting a decorator selects the function it decorated."""
    assert _patterns(repo, "@property\n", "") == ["pkg.mod.x_decorated__mutmut_1"]


def test_multiline_call_selects_only_mutants_affecting_the_added_header(repo: Path) -> None:
    """Replacing or removing the whole list covers the header inside it."""
    assert _patterns(repo, "            OLD_HEADER,\n", "            OLD_HEADER,\n            NEW_HEADER,\n") == [
        "pkg.mod.x_cors__mutmut_1",
        "pkg.mod.x_cors__mutmut_3",
    ]


def test_body_comment_with_no_mutant_selects_nothing(repo: Path) -> None:
    """An edit outside all mutant changes can yield an empty selection."""
    assert _patterns(repo, "    return a + 1", "    # Count the current item.\n    return a + 1") == []


@pytest.mark.parametrize(("old", "new"), [("plain(a)", "plain(b)"), ("    keep = a * 4\n", "")])
def test_signature_or_pure_deletion_selects_all_remaining_mutants(repo: Path, old: str, new: str) -> None:
    """Signature and deleted-line edits have no narrower reliable location."""
    count = 2 if not new else 5
    assert _patterns(repo, old, new) == [f"pkg.mod.x_plain__mutmut_{i}" for i in range(1, count + 1)]


@pytest.mark.parametrize(
    ("before", "after", "expected"),
    [
        (["pre", "x", "x", "x", "post"], ["pre", "x", "x", "post"], {1, 2, 3}),
        (["pre", "x", "y", "x", "y", "post", "same"], ["pre", "x", "y", "post", "same"], {1, 2, 3, 4}),
        (["pre", "x", "post", "same"], ["pre", "x", "x", "post", "same"], {0, 1, 2}),
        (["pre", "post", "same"], ["pre", "new", "post", "same"], {0, 1}),
        (["pre", "a", "same", "b", "post"], ["pre", "A", "same", "B", "post"], {1, 3}),
    ],
)
def test_mutant_offsets(before: list[str], after: list[str], expected: set[int]) -> None:
    """Bound insertions and ambiguous deletions, preserving unchanged context."""
    assert {i for i in range(len(before)) if mutation_diff.touches(before, after, {i})} == expected


def test_untracked_modules_respect_mutmut_source_paths(repo: Path) -> None:
    """Only configured sources contribute IDs, including untracked async functions."""
    for module in (repo / "src/pkg/new.py", repo / "outside.py"):
        module.write_text("async def count():\n    return 3\n", encoding="utf-8")
    assert _patterns(repo) == ["pkg.new.x_count__mutmut_1"]


def test_identifiers_keep_mutmuts_original_spelling(repo: Path) -> None:
    """The AST normalizes identifiers, but mutmut addresses them by source spelling."""
    name = "cafe\u0301"
    (repo / "src/pkg/new.py").write_text(f"def {name}(x):\n    return x + 1\n", encoding="utf-8")
    assert _patterns(repo) == [f"pkg.new.x_{name}__mutmut_{i}" for i in (1, 2)]


def test_second_identical_argument_selects_both_possible_deletions(repo: Path) -> None:
    """Removing either adjacent argument generates the same mutant body."""
    assert _patterns(repo, "        original,\n        b,", "        a,\n        b,") == [
        "pkg.mod.x_combine__mutmut_2",
        "pkg.mod.x_combine__mutmut_4",
        "pkg.mod.x_combine__mutmut_5",
    ]


def test_replacing_last_of_three_identical_arguments(repo: Path) -> None:
    """The third argument can become None even when its neighbours already are None."""
    patterns = _patterns(repo, "        original,\n        None,", "        a,\n        None,")
    assert "pkg.mod.x_grouped__mutmut_3" in patterns
