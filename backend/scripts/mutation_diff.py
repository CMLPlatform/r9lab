# ruff: noqa: S603, S607, T201
"""Print the exact mutmut IDs affected by a git diff, one per line.

Mutmut numbers mutations within the full function. Compare the generated copies with
the original to keep those IDs and locate edits to multiline expressions.
"""

import ast
import re
import subprocess
import sys
import unicodedata
from collections import defaultdict
from difflib import SequenceMatcher
from pathlib import Path
from typing import TYPE_CHECKING

from mutmut.mutation.file_mutation import mutate_file_contents
from mutmut.utils.file_utils import walk_mutatable_files
from mutmut.utils.format_utils import get_mutant_name, make_mutant_key

if TYPE_CHECKING:
    from collections.abc import Iterator

    from mutmut.mutation.file_mutation import MutatedFile

HUNK = re.compile(r"^@@ -\S+ \+(\d+)(?:,(\d+))? @@", re.MULTILINE)


def changed_lines(path: str, base: str, *, untracked: bool) -> tuple[set[int], set[int]]:
    """Return edited lines and the lines bordering pure deletions in the working tree."""
    if untracked:
        return set(range(1, len(Path(path).read_text(encoding="utf-8").splitlines()) + 1)), set()
    diff = subprocess.run(
        ["git", "diff", "-U0", "--relative", base, "--", path],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    lines: set[int] = set()
    deletions: set[int] = set()
    for start, count in HUNK.findall(diff):
        # A pure deletion has count 0 and sits after line `start`: mark both neighbours, so
        # deleting a decorator selects the function below it.
        first, size = int(start), int(count or 1)
        if size:
            lines.update(range(first, first + size))
        else:
            deletions.update((first, first + 1))
    return lines, deletions


def functions(tree: ast.Module) -> Iterator[tuple[str, ast.FunctionDef | ast.AsyncFunctionDef]]:
    """Yield the mangled name and source location of each function mutmut can copy."""
    funcs = (ast.FunctionDef, ast.AsyncFunctionDef)
    for node in tree.body:
        if isinstance(node, funcs):
            yield make_mutant_key(node.name), node
        elif isinstance(node, ast.ClassDef):
            for member in node.body:
                if isinstance(member, funcs):
                    yield make_mutant_key(member.name, node.name), member


def movable_span(lines: list[str], start: int, end: int) -> tuple[int, int]:
    """Bound all equivalent placements of a block of inserted or deleted lines."""
    width = end - start
    while start > 0 and lines[start - 1] == lines[start - 1 + width]:
        start -= 1
    while end < len(lines) and lines[end] == lines[end - width]:
        end += 1
    return start, end


def edit_offsets(before: list[str], after: list[str]) -> set[int]:
    """Original line offsets changed by a mutant. An insertion touches both neighbours."""
    result: set[int] = set()
    for tag, start, end, new_start, new_end in SequenceMatcher(None, before, after, autojunk=False).get_opcodes():
        match tag:
            case "insert":
                first, last = movable_span(after, new_start, new_end)
                result.update(
                    range(max(0, start - (new_start - first) - 1), min(len(before), end + (last - new_end) + 1))
                )
            case "delete":
                first, last = movable_span(before, start, end)
                result.update(range(first, last))
            case "replace":
                result.update(range(start, end))
    return result


def touches(before: list[str], after: list[str], offsets: set[int]) -> bool:
    """Include every plausible position when repeated lines make alignment ambiguous."""
    if len(before) == len(after) and any(before[i] != after[i] for i in offsets):
        return True
    forward = edit_offsets(before, after)
    if forward & offsets:
        return True
    # Git and difflib can place the same deletion at either end of repeated lines.
    reverse = {len(before) - 1 - i for i in edit_offsets(before[::-1], after[::-1])}
    if reverse == forward:
        return False
    possible = forward | reverse
    return any(min(possible) <= index <= max(possible) for index in offsets)


def generated_function(lines: list[str], mutations: MutatedFile, name: str, original: str) -> list[str]:
    """Read from the def onward, restoring the original name for line comparison."""
    span = mutations.line_span_by_function_name.get(name)
    if span and 1 <= span.start <= span.end <= len(lines):
        for i in range(span.start - 1, span.end):
            if re.match(r"\s*(?:async\s+)?def\s+" + re.escape(name) + r"\b", lines[i]):
                return [lines[i].replace(name, original, 1), *lines[i + 1 : span.end]]
    return []


def selected_mutants(name: str, code: str, touched: set[int], deletions: set[int]) -> Iterator[str]:
    """Yield full-run mutant IDs whose edits overlap the changed source."""
    mutations = mutate_file_contents(name, code)
    names: dict[str, list[str]] = defaultdict(list)
    for mutant in mutations.mutant_names:
        # AST identifiers are normalized, but mutmut IDs keep the source spelling.
        key = unicodedata.normalize("NFKC", mutant.rsplit("__mutmut_", 1)[0])
        names[key].append(mutant)
    generated = mutations.code.splitlines()
    source = code.splitlines()
    for key, func in functions(ast.parse(code)):
        first = min([func.lineno, *(d.lineno for d in func.decorator_list)])
        extent = range(first, (func.end_lineno or func.lineno) + 1)
        if not (touched | deletions).intersection(extent):
            continue
        if not names[key]:
            print(f"no mutants: {name} {func.name}", file=sys.stderr)
            continue
        signature = range(first, max(func.lineno + 1, func.body[0].lineno))
        if deletions.intersection(extent) or touched.intersection(signature):
            yield from names[key]
            continue
        start = func.lineno - 1
        before = generated_function(generated, mutations, f"{key}__mutmut_orig", func.name)
        if len(before) < extent.stop - func.lineno or before != source[start : start + len(before)]:
            # If a generated copy no longer maps back to the file, keep its whole function.
            yield from names[key]
            continue
        offsets = {line - func.lineno for line in touched.intersection(extent)}
        for mutant in names[key]:
            after = generated_function(generated, mutations, mutant, func.name)
            if not after or touches(before, after, offsets):
                yield mutant


def main(base: str) -> None:
    """Print one fully qualified ID per selected mutant."""
    names = subprocess.run(
        ["git", "diff", "--relative", "--name-only", "-z", base, "--", "*.py"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.split("\0")
    untracked = subprocess.run(
        ["git", "ls-files", "--others", "--exclude-standard", "-z", "--", "*.py"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.split("\0")
    candidates = set(names) | set(untracked)
    for path in sorted(walk_mutatable_files()):
        name = str(path)
        if name not in candidates:
            continue
        touched, deletions = changed_lines(name, base, untracked=name in untracked)
        for mutant in selected_mutants(name, path.read_text(encoding="utf-8"), touched, deletions):
            print(get_mutant_name(path, mutant))


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "origin/main")
