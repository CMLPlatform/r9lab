"""Guards the mass-check tolerances against drifting between the backend and the app.

The app runs a subset of the backend's mass checks while a weight is typed, so the save can be
held back offline. If the two disagreed on a tolerance, the app would block a weight the product
page then calls fine, or let through one it calls impossible.

Regex rather than a parser: one side is Python and the other TypeScript.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
BACKEND = ROOT / "backend/app/api/data_collection/mass_checks.py"
APP = ROOT / "app/src/features/products/massCheck.ts"

SHARED = (
    "SCALE_SLACK_G",
    "PART_OVER_PARENT_TOLERANCE",
    "PARTS_OVER_WARNING_RATIO",
    "PARTS_OVER_ERROR_RATIO",
    "SLIP_LOG10_TOLERANCE",
    "SLIP_CLOSES_BAND",
    "SIBLINGS_MIN_REFERENCES",
    "SIBLINGS_AGREE_FACTOR",
    "MIN_PLAUSIBLE_WEIGHT_G",
    "MAX_PLAUSIBLE_WEIGHT_G",
)
NUMBER = r"[\d_.e+-]+"


def values(path: Path, name: str, assignment: str) -> tuple[float, ...]:
    """The number, or the numbers of a pair, assigned to ``name`` in ``path``."""
    match = re.search(
        rf"^{assignment}{name}(?::[^=]+)?\s*=\s*\[?\(?({NUMBER}(?:,\s*{NUMBER})*)", path.read_text(), re.MULTILINE
    )
    assert match, f"{path.relative_to(ROOT)}: no {name} assignment found"
    return tuple(float(number.replace("_", "")) for number in match.group(1).split(","))


@pytest.mark.parametrize("name", SHARED)
def test_app_and_backend_tolerances_match(name: str) -> None:
    """Each tolerance the app copies has the backend's value."""
    assert values(APP, name, r"export const ") == values(BACKEND, name, ""), (
        f"{name} differs between {BACKEND.relative_to(ROOT)} and {APP.relative_to(ROOT)}. Change both together."
    )
