# ruff: noqa: S603, S607, T201
"""Print the mutmut patterns for the functions a diff changes, one per line.

Used by `just mutation-diff`. Takes the git ref to diff against (default origin/main)
and reads [tool.mutmut] from pyproject.toml in the current directory. Only functions and
methods in the mutated modules count: mutmut names a function `<module>.x_<name>__mutmut_<n>`
and a method `<module>.xǁ<Class>ǁ<name>__mutmut_<n>`. A changed function that mutmut makes no
mutant for (a decorated one, a `pass` body) prints nothing: given only such patterns, `mutmut
run` stops with "Filtered for specific mutants, but nothing matches".
"""

import ast
import fnmatch
import re
import subprocess
import sys
import tomllib
from pathlib import Path

from mutmut.mutation.file_mutation import mutate_file_contents

HUNK = re.compile(r"^@@ -\S+ \+(\d+)(?:,(\d+))? @@", re.MULTILINE)


def changed_lines(path: str, base: str, *, untracked: bool) -> set[int]:
    """Line numbers in the new file that the diff adds or touches; all of them when untracked."""
    if untracked:
        return set(range(1, len(Path(path).read_text(encoding="utf-8").splitlines()) + 1))
    diff = subprocess.run(
        ["git", "diff", "-U0", "--relative", base, "--", path],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    lines: set[int] = set()
    for start, count in HUNK.findall(diff):
        # A pure deletion has count 0 and sits after line `start`: mark both neighbours, so
        # deleting a decorator selects the function below it.
        first, size = int(start), int(count or 1)
        lines.update(range(first, first + size) if size else (first, first + 1))
    return lines


def functions(tree: ast.Module) -> list[tuple[range, str]]:
    """Line range and mutmut name (`x_f`, `xǁCǁm`) of each top-level function and method."""
    found: list[tuple[range, str]] = []
    funcs = (ast.FunctionDef, ast.AsyncFunctionDef)
    for node in tree.body:
        members = [(None, node)] if isinstance(node, funcs) else []
        if isinstance(node, ast.ClassDef):
            members = [(node.name, m) for m in node.body if isinstance(m, funcs)]
        for owner, func in members:
            first = min([func.lineno, *(d.lineno for d in func.decorator_list)])
            lines = range(first, (func.end_lineno or func.lineno) + 1)
            found.append((lines, f"xǁ{owner}ǁ{func.name}" if owner else f"x_{func.name}"))
    return found


def main(base: str) -> None:
    """Print one pattern per changed function."""
    config = tomllib.loads(Path("pyproject.toml").read_text(encoding="utf-8")).get("tool", {}).get("mutmut", {})
    roots = config.get("source_paths") or ["app"]
    only = config.get("only_mutate")
    skip = config.get("do_not_mutate", [])
    names = subprocess.run(
        ["git", "diff", "--relative", "--name-only", base, "--", "*.py"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.split()
    untracked = subprocess.run(
        ["git", "ls-files", "--others", "--exclude-standard", "--", "*.py"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.split()
    for name in [*names, *untracked]:
        path = Path(name)
        if not path.exists() or not any(path.is_relative_to(r) for r in roots):
            continue
        # mutmut matches both lists as globs on the path.
        if only and not any(fnmatch.fnmatch(name, p) for p in only):
            continue
        if any(fnmatch.fnmatch(name, p) for p in skip):
            continue
        # app/core/x.py is module app.core.x: mutmut strips only a leading "src".
        parts = path.with_suffix("").parts
        module = ".".join(parts[1:] if parts[:1] == ("src",) else parts).removesuffix(".__init__")
        touched = changed_lines(name, base, untracked=name in untracked)
        code = path.read_text(encoding="utf-8")
        mutated = {m.rsplit("__mutmut_", 1)[0] for m in mutate_file_contents(name, code).mutant_names}
        for lines, func in functions(ast.parse(code)):
            if not touched & set(lines):
                continue
            if func in mutated:
                print(f"{module}.{func}__mutmut_*")
            else:
                print(f"no mutants: {module}.{func}", file=sys.stderr)


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "origin/main")
