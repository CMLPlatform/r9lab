"""Sense checks on the recorded masses of one product tree.

``check_product_masses`` is pure: it reads one product in the export's JSON shape (a mapping
with ``components`` nested to any depth) and returns findings. The read endpoint, the audit
script and the tests all call it; the app mirrors the weight-field subset in
``app/src/features/products/massCheck.ts``, with the same tolerances.

Tolerances come from the 46 lab teardowns in the public export of 3 December 2026: 158
assemblies whose parts all carry a weight. Assemblies not known to hold an entry error sum to
0.43 to 1.113 times their parent; every one above 1.3 holds a known error.
"""

import math
import re
import statistics
from collections.abc import Mapping, Sequence
from enum import StrEnum
from typing import Any

from pydantic import BaseModel, Field

# One count of a 1 g kitchen scale: rounding on gram-sized assemblies stays below it.
SCALE_SLACK_G = 1.0
# Two weighings of one object on different scales; the largest honest part/parent is 1.000.
PART_OVER_PARENT_TOLERANCE = 0.05
# Parts over their parent: honest assemblies end at 1.113, known errors start at 1.3.
PARTS_OVER_WARNING_RATIO = 1.15
PARTS_OVER_ERROR_RATIO = 1.25
# Parts under their parent: lost screws, glue and dust leave honest products at 0.92 and up.
PARTS_UNDER_WARNING_RATIO = 0.8
# Leaves against the weighed product: the closure band of the mass-closure sensitivity run.
LEAF_SUM_BAND = (0.8, 1.25)
# A unit or decimal slip is a factor of 10, 100 or 1,000, give or take a factor of 1.26.
SLIP_POWERS = (1, 2, 3)
SLIP_LOG10_TOLERANCE = 0.1
# A slip is suggested only if exactly one part, divided by 10^k, brings its parent within this band.
SLIP_CLOSES_BAND = (0.9, 1.1)
# Same-name siblings count as a reference only if at least two agree within this factor. Pairs
# ("Frame A", "Frame B") are often different parts, and a pair cannot say which side slipped.
SIBLINGS_MIN_REFERENCES = 2
SIBLINGS_AGREE_FACTOR = 1.5
# Below what a lab scale reads, and above anything a teardown bench holds.
MIN_PLAUSIBLE_WEIGHT_G = 0.001
MAX_PLAUSIBLE_WEIGHT_G = 1_000_000.0
# Weight over bounding box is at most the true density: tungsten (19.3 g/cm3) caps it. Below
# 1 g, dimensions rounded to 0.1 cm dominate the volume, so those parts are skipped.
MAX_DENSITY_G_CM3 = 19.3
MIN_DENSITY_G_CM3 = 0.01
MIN_DENSITY_CHECK_WEIGHT_G = 1.0
# This quantity of material 1 may be a historical stand-in.
FILLER_MATERIAL_ID = 1
FILLER_QUANTITY = 42.0
GRAMS_PER_UNIT = {"g": 1, "kg": 1000}
# Names the app or a hurried contributor leaves behind: "Component 3", "New part", "test", "?".
PLACEHOLDER_NAME = re.compile(
    r"^(?:(?:new\s+)?(?:component|part|product|item|untitled)(?:\s*\d+)?|test\w*|asdf\w*|x+|tbd|todo|unknown|\W*)$"
)
# A leaf's material: a description tag ("Material: ABS", "Keyword: Battery"), its type, or a bill-of-materials row.
MATERIAL_TAG = re.compile(r"^\s*(?:material|keyword)\s*:", re.IGNORECASE | re.MULTILINE)


class MassSeverity(StrEnum):
    """How the app treats a finding: an error blocks a save until confirmed, a warning asks, info shows."""

    ERROR = "error"
    WARNING = "warning"
    INFO = "info"


class MassRule(StrEnum):
    """Which check produced a finding."""

    WEIGHT_NOT_POSITIVE = "weight_not_positive"
    WEIGHT_ZERO = "weight_zero"
    WEIGHT_TOO_SMALL = "weight_too_small"
    WEIGHT_TOO_LARGE = "weight_too_large"
    COMPONENT_HEAVIER_THAN_PARENT = "component_heavier_than_parent"
    AMOUNT_EXCEEDS_PARENT = "amount_exceeds_parent"
    PARTS_EXCEED_PARENT = "parts_exceed_parent"
    PARTS_BELOW_PARENT = "parts_below_parent"
    LEAF_SUM_MISMATCH = "leaf_sum_mismatch"
    UNIT_SLIP_SIBLINGS = "unit_slip_siblings"
    DENSITY_TOO_HIGH = "density_too_high"
    DENSITY_TOO_LOW = "density_too_low"
    FILLER_BOM_ROW = "filler_bom_row"
    LEAF_WITHOUT_WEIGHT = "leaf_without_weight"
    LEAF_WITHOUT_MATERIAL = "leaf_without_material"
    PLACEHOLDER_NAME = "placeholder_name"
    DUPLICATE_SIBLING_NAMES = "duplicate_sibling_names"


_RULE_CATEGORY = {
    MassRule.FILLER_BOM_ROW: "data_quality",
    MassRule.LEAF_WITHOUT_WEIGHT: "record",
    MassRule.LEAF_WITHOUT_MATERIAL: "record",
    MassRule.PLACEHOLDER_NAME: "record",
    MassRule.DUPLICATE_SIBLING_NAMES: "record",
}


# Confirmation records the weight and amount the contributor checked on this node.
_CHECKED_MEASUREMENT_RULES = {
    MassRule.WEIGHT_NOT_POSITIVE,
    MassRule.WEIGHT_ZERO,
    MassRule.WEIGHT_TOO_SMALL,
    MassRule.WEIGHT_TOO_LARGE,
    MassRule.COMPONENT_HEAVIER_THAN_PARENT,
    MassRule.AMOUNT_EXCEEDS_PARENT,
}


class MassFinding(BaseModel):
    """One check that failed on one product or component."""

    rule: MassRule
    severity: MassSeverity
    category: str = Field(
        description="'mass' for weights, 'record' for names, tags and gaps, 'data_quality' for possible stand-ins."
    )
    node_id: int | None = Field(description="The product or component the finding is about.")
    node_name: str
    message: str
    recorded_g: float | None = Field(default=None, description="The recorded value the check read, in grams.")
    reference_g: float | None = Field(default=None, description="What it was compared with, in grams.")
    suggested_g: float | None = Field(
        default=None, description="A weight that would make the parent add up, when a decimal slip would explain it."
    )
    confirmed: bool = Field(
        default=False, description="True for a finding about a recorded weight or amount that the contributor checked."
    )


class MassCheckRead(BaseModel):
    """Recorded mass, parts sum and the findings for one product tree."""

    product_id: int | None
    recorded_g: float | None = Field(description="The product's own recorded weight.")
    parts_g: float | None = Field(
        description="Total component weight in grams, counting the amount at each level. An unweighed component "
        "contributes the total of its own parts. Null when the product has no components."
    )
    parts_missing: int = Field(description="Number of unweighed leaf components reached while adding up the parts.")
    gap_g: float | None = Field(description="Recorded weight minus parts; negative when the parts weigh more.")
    findings: list[MassFinding]


Node = Mapping[str, Any]


def _children(node: Node) -> Sequence[Node]:
    return node.get("components") or []


def _amount(node: Node) -> int:
    return node.get("amount_in_parent") or 1


def _weight(node: Node) -> float | None:
    weight = node.get("weight_g")
    return None if weight is None else float(weight)


def _finite(value: float | None) -> float | None:
    return value if value is not None and math.isfinite(value) else None


def _grams(value: float) -> str:
    if value < 1:
        return f"{value:.3g} g"
    return f"{value:,.2f}".rstrip("0").rstrip(".") + " g"


def parts_sum(node: Node) -> tuple[float, int]:
    """Sum first-level parts as weight times amount; a part without a weight counts through its own parts.

    Returns the grams and how many parts added nothing (no weight anywhere below them).
    """
    total, missing = 0.0, 0
    for child in _children(node):
        weight = _weight(child)
        if weight is not None:
            total += weight * _amount(child)
        elif _children(child):
            sub_total, sub_missing = parts_sum(child)
            total += sub_total * _amount(child)
            missing += sub_missing
        else:
            missing += 1
    return total, missing


def _leaf_sum(node: Node, multiplier: float = 1.0) -> float | None:
    """Sum every leaf's weight times the amounts up its chain; None if a leaf has no weight."""
    children = _children(node)
    if not children:
        weight = _weight(node)
        return None if weight is None else weight * multiplier
    total = 0.0
    for child in children:
        sub = _leaf_sum(child, multiplier * _amount(child))
        if sub is None:
            return None
        total += sub
    return total


def _slip_power(ratio: float) -> int | None:
    """The power of ten a ratio sits at (signed), if it is a clean 10, 100 or 1,000 apart."""
    if not math.isfinite(ratio) or ratio <= 0:
        return None
    log = math.log10(ratio)
    power = round(log)
    if abs(power) in SLIP_POWERS and abs(log - power) <= SLIP_LOG10_TOLERANCE:
        return power
    return None


def _suggested_weight(weight: float) -> float | None:
    return (round(weight, 6) or weight) if weight > 0 else None


def _decimal_slip(node: Node, parent_weight: float, total: float) -> tuple[Node, float] | None:
    """The one part whose weight divided by 10, 100 or 1,000 makes the parts match the parent, if only one does.

    A part heavier than the parent on its own is the likelier slip, so when one of those fits it
    is preferred over parts that would fit only by arithmetic.
    """
    low, high = SLIP_CLOSES_BAND
    fits = []
    for child in _children(node):
        weight = _weight(child)
        if weight is None:
            continue
        for power in SLIP_POWERS:
            fixed = weight / 10**power
            ratio = (total - (weight - fixed) * _amount(child)) / parent_weight
            suggestion = _suggested_weight(fixed)
            if suggestion is not None and low <= ratio <= high:
                fits.append((abs(ratio - 1), weight > parent_weight, child, suggestion))
    candidates = [fit for fit in fits if fit[1]] or fits
    if len({id(fit[2]) for fit in candidates}) != 1:
        return None
    _, _, child, fixed = min(candidates, key=lambda fit: fit[0])
    return child, fixed


def _unit(row: Mapping[str, Any]) -> str:
    unit = row.get("unit", "")
    return str(getattr(unit, "value", unit))


def _is_possible_stand_in(row: Mapping[str, Any]) -> bool:
    return (
        row.get("material_id") == FILLER_MATERIAL_ID
        and row.get("quantity") == FILLER_QUANTITY
        and _unit(row) in GRAMS_PER_UNIT
    )


def _normalized_name(name: str) -> str:
    """Drop a trailing index ("Frame A", "Screw 2") so numbered copies of a part group together."""
    return re.sub(r"[\s_#-]+(?:[a-z]|\d+)$", "", name.strip().lower())


class _Checker:
    def __init__(self) -> None:
        self.findings: list[MassFinding] = []

    def add(self, rule: MassRule, severity: MassSeverity, node: Node, message: str, **values: float | None) -> None:
        self.findings.append(
            MassFinding(
                rule=rule,
                severity=severity,
                category=_RULE_CATEGORY.get(rule, "mass"),
                node_id=node.get("id"),
                node_name=node.get("name") or "",
                message=message,
                confirmed=rule in _CHECKED_MEASUREMENT_RULES and bool(node.get("weight_confirmed")),
                **{key: _finite(value) for key, value in values.items()},
            )
        )

    def value_checks(self, node: Node) -> None:
        weight = _weight(node)
        if weight == 0:
            self.add(
                MassRule.WEIGHT_ZERO,
                MassSeverity.WARNING,
                node,
                "A weight of 0 g usually stands for one that was not measured. Leave it empty instead, or weigh it.",
                recorded_g=0.0,
            )
        elif weight is not None:
            if not math.isfinite(weight) or weight < 0:
                self.add(
                    MassRule.WEIGHT_NOT_POSITIVE,
                    MassSeverity.ERROR,
                    node,
                    "The weight must be a positive number.",
                    recorded_g=weight if math.isfinite(weight) else None,
                )
                return
            if weight < MIN_PLAUSIBLE_WEIGHT_G:
                self.add(
                    MassRule.WEIGHT_TOO_SMALL,
                    MassSeverity.WARNING,
                    node,
                    f"{_grams(weight)} is below what a lab scale reads. Check the unit.",
                    recorded_g=weight,
                )
            elif weight > MAX_PLAUSIBLE_WEIGHT_G:
                self.add(
                    MassRule.WEIGHT_TOO_LARGE,
                    MassSeverity.WARNING,
                    node,
                    f"{_grams(weight)} is over a tonne. Check the unit: weights are in grams.",
                    recorded_g=weight,
                )
            self.density_check(node, weight)

    def density_check(self, node: Node, weight: float) -> None:
        dims = [float(node.get(key) or 0) for key in ("height_cm", "width_cm", "depth_cm")]
        if weight < MIN_DENSITY_CHECK_WEIGHT_G or min(dims) <= 0:
            return
        volume = math.prod(dims)
        if not math.isfinite(volume) or volume <= 0:
            return
        density = weight / volume
        if density > MAX_DENSITY_G_CM3:
            self.add(
                MassRule.DENSITY_TOO_HIGH,
                MassSeverity.WARNING,
                node,
                f"Weight and size give {density:.3g} g/cm³, denser than tungsten. Check the weight or the dimensions.",
                recorded_g=weight,
            )
        elif density < MIN_DENSITY_G_CM3:
            self.add(
                MassRule.DENSITY_TOO_LOW,
                MassSeverity.INFO,
                node,
                f"Weight and size give {density:.2g} g/cm³, lighter than foam. Fine for a hollow shape; "
                "otherwise check the weight or the dimensions.",
                recorded_g=weight,
            )

    def part_checks(self, node: Node) -> None:
        parent_weight = _finite(_weight(node))
        children = _children(node)
        if not children or parent_weight is None or parent_weight <= 0:
            return
        limit = parent_weight * (1 + PART_OVER_PARENT_TOLERANCE) + SCALE_SLACK_G
        for child in children:
            weight = _finite(_weight(child))
            if weight is None or weight <= 0:
                continue
            amount = _amount(child)
            if weight > limit:
                self.add(
                    MassRule.COMPONENT_HEAVIER_THAN_PARENT,
                    MassSeverity.ERROR,
                    child,
                    f"{_grams(weight)} is more than its parent, {node.get('name')} ({_grams(parent_weight)}). "
                    "A part cannot weigh more than the whole: one of the two weights is wrong.",
                    recorded_g=weight,
                    reference_g=parent_weight,
                    suggested_g=self._closing_fix(node, child, parent_weight),
                )
            elif weight * amount > limit:
                self.add(
                    MassRule.AMOUNT_EXCEEDS_PARENT,
                    MassSeverity.ERROR,
                    child,
                    f"{amount} times {_grams(weight)} is {_grams(weight * amount)}, more than its parent, "
                    f"{node.get('name')} ({_grams(parent_weight)}). Check the weight or the amount.",
                    recorded_g=weight * amount,
                    reference_g=parent_weight,
                )
        self.sum_checks(node, parent_weight)

    @staticmethod
    def _closing_fix(node: Node, child: Node, parent_weight: float) -> float | None:
        total, missing = parts_sum(node)
        if missing or not math.isfinite(total):
            return None
        slip = _decimal_slip(node, parent_weight, total)
        return slip[1] if slip is not None and slip[0] is child else None

    def sum_checks(self, node: Node, parent_weight: float) -> None:
        total, missing = parts_sum(node)
        if not math.isfinite(total):
            if total > 0:
                self.add(
                    MassRule.PARTS_EXCEED_PARENT,
                    MassSeverity.ERROR,
                    node,
                    "The parts exceed the largest weight the system can represent. Check their weights and amounts.",
                    recorded_g=parent_weight,
                )
            return
        # A partial sum is a lower bound: it can show too much, never too little.
        ratio = total / parent_weight
        over = total - parent_weight
        if ratio > PARTS_OVER_WARNING_RATIO and over > SCALE_SLACK_G:
            severity = MassSeverity.ERROR if ratio > PARTS_OVER_ERROR_RATIO else MassSeverity.WARNING
            slip = None if missing else _decimal_slip(node, parent_weight, total)
            hint = ""
            if slip is not None:
                hint = (
                    f" {slip[0].get('name')} at {_grams(slip[1])} instead of {_grams(_weight(slip[0]) or 0)} would fit."
                )
            self.add(
                MassRule.PARTS_EXCEED_PARENT,
                severity,
                node,
                f"Its parts add up to {_grams(total)}, {ratio:.2f} times its weight of {_grams(parent_weight)}.{hint}",
                recorded_g=parent_weight,
                reference_g=total,
                suggested_g=slip[1] if slip is not None else None,
            )
        elif not missing and ratio < PARTS_UNDER_WARNING_RATIO and -over > SCALE_SLACK_G:
            self.add(
                MassRule.PARTS_BELOW_PARENT,
                MassSeverity.WARNING,
                node,
                f"Its parts add up to {_grams(total)}, {_grams(-over)} short of its weight of "
                f"{_grams(parent_weight)}. Are parts missing?",
                recorded_g=parent_weight,
                reference_g=total,
            )

    def sibling_checks(self, node: Node) -> None:
        groups: dict[str, list[tuple[Node, float]]] = {}
        for child in _children(node):
            weight = _finite(_weight(child))
            if weight is not None and weight > 0:
                groups.setdefault(_normalized_name(child.get("name") or ""), []).append((child, weight))
        for members in groups.values():
            for index, (child, weight) in enumerate(members):
                others = [w for i, (_, w) in enumerate(members) if i != index]
                if len(others) < SIBLINGS_MIN_REFERENCES or max(others) / min(others) > SIBLINGS_AGREE_FACTOR:
                    continue
                reference = statistics.median(others)
                power = _slip_power(weight / reference)
                if power is None:
                    continue
                self.add(
                    MassRule.UNIT_SLIP_SIBLINGS,
                    MassSeverity.WARNING,
                    child,
                    f"{_grams(weight)} is about {10 ** abs(power):,} times "
                    f"{'more' if power > 0 else 'less'} than its namesakes ({_grams(reference)}). "
                    "A decimal or unit slip?",
                    recorded_g=weight,
                    reference_g=reference,
                    suggested_g=_suggested_weight(weight / 10**power),
                )

    def record_checks(self, node: Node, *, is_part: bool) -> None:
        for row in node.get("bill_of_materials") or []:
            if _is_possible_stand_in(row):
                self.add(
                    MassRule.FILLER_BOM_ROW,
                    MassSeverity.INFO,
                    node,
                    f"The 42 {_unit(row)} entry for material 1 may be a stand-in. "
                    "Check it against the original measurement.",
                    recorded_g=FILLER_QUANTITY * GRAMS_PER_UNIT[_unit(row)],
                )
        name = (node.get("name") or "").strip()
        if PLACEHOLDER_NAME.match(name.lower()) or len(name) < 2:  # The API's minimum name length.
            self.add(MassRule.PLACEHOLDER_NAME, MassSeverity.WARNING, node, f"'{name}' looks like a placeholder name.")
        if _children(node):
            counts: dict[str, int] = {}
            for child in _children(node):
                key = (child.get("name") or "").strip().lower()
                counts[key] = counts.get(key, 0) + 1
            for key, count in counts.items():
                if count > 1 and key:
                    self.add(
                        MassRule.DUPLICATE_SIBLING_NAMES,
                        MassSeverity.INFO,
                        node,
                        f"{count} of its parts are called '{key}'. Copies of one part can be one part with an "
                        "amount; different parts are easier to check with names that tell them apart.",
                    )
            return
        if node.get("weight_g") is None:
            self.add(MassRule.LEAF_WITHOUT_WEIGHT, MassSeverity.INFO, node, "Not weighed: totals above it are partial.")
        if is_part and not (
            node.get("product_type_id")
            or node.get("bill_of_materials")
            or MATERIAL_TAG.search(node.get("description") or "")
        ):
            self.add(
                MassRule.LEAF_WITHOUT_MATERIAL,
                MassSeverity.INFO,
                node,
                "No material: no type, no bill of materials and no 'Material:' line in the description.",
            )

    def walk(self, node: Node, *, is_part: bool = False) -> None:
        self.value_checks(node)
        self.record_checks(node, is_part=is_part)
        self.part_checks(node)
        self.sibling_checks(node)
        for child in _children(node):
            self.walk(child, is_part=True)


def check_product_masses(product: Node) -> MassCheckRead:
    """Run every mass check on one product tree in the export's JSON shape."""
    checker = _Checker()
    checker.walk(product)
    recorded = _finite(_weight(product))
    leaves = _finite(_leaf_sum(product)) if _children(product) else None
    if recorded and recorded > 0 and leaves is not None:
        ratio = leaves / recorded
        low, high = LEAF_SUM_BAND
        if not low <= ratio <= high and abs(leaves - recorded) > SCALE_SLACK_G:
            checker.add(
                MassRule.LEAF_SUM_MISMATCH,
                MassSeverity.WARNING,
                product,
                f"Its smallest parts add up to {_grams(leaves)}, {ratio:.2f} times its weight of {_grams(recorded)}.",
                recorded_g=recorded,
                reference_g=leaves,
            )
    parts, missing = parts_sum(product) if _children(product) else (None, 0)
    parts = _finite(parts)
    return MassCheckRead(
        product_id=product.get("id"),
        recorded_g=recorded,
        parts_g=parts,
        parts_missing=missing,
        gap_g=None if recorded is None or parts is None else _finite(recorded - parts),
        findings=checker.findings,
    )
