"""Unit tests for the mass sense checks: one case per rule, shaped after real entry errors."""

import math
from typing import TYPE_CHECKING

import pytest

from app.api.common.models.enums import Unit
from app.api.data_collection.mass_checks import (
    PARTS_OVER_ERROR_RATIO,
    PARTS_OVER_WARNING_RATIO,
    MassRule,
    MassSeverity,
    _suggested_weight,
    check_product_masses,
)
from app.api.data_collection.models.product import MaterialProductLink, Product
from app.api.data_collection.presentation.product_export import mass_check_tree

if TYPE_CHECKING:
    from typing import Any

# The fixtures are fictional products; their shapes copy the failures found in lab records.


def node(
    node_id: int,
    name: str,
    weight: float | None,
    *children: dict[str, Any],
    amount: int | None = None,
    **fields: Any,  # Any export field: dimensions, bill_of_materials, weight_confirmed.
) -> dict[str, Any]:
    """Build one product or component in the export's JSON shape."""
    return {
        "id": node_id,
        "name": name,
        "weight_g": weight,
        "amount_in_parent": amount,
        "components": list(children),
        **fields,
    }


def part(node_id: int, name: str, weight: float | None, *children: dict[str, Any], **fields: Any) -> dict[str, Any]:
    """A component: amount 1 and a type (so a material) unless given."""
    fields.setdefault("amount", 1)
    fields.setdefault("product_type_id", 7)
    return node(node_id, name, weight, *children, **fields)


# A router whose heat sink was typed 7,450 instead of 74.50: heavier than its board and the whole router.
ROUTER_DECIMAL_SLIP = node(
    1,
    "Hyperion mesh router",
    600,
    part(2, "Board assembly", 280, part(3, "Main board", 150), part(4, "Heat sink", 7450), part(5, "Shield", 50)),
    part(6, "Housing", 318),
)
# A mouse whose bottom shell was typed 204 for 20.4.
MOUSE_SHELL_SLIP = node(10, "Lobster click mouse", 60, part(11, "Bottom shell", 204), part(12, "Top shell", 38))
# A sander with a gear that fits once but not at its amount of two.
SANDER_AMOUNT = node(20, "Orchid palm sander", 100, part(21, "Drive gear", 60, amount=2), part(22, "Motor", 30))
# A laptop recorded lighter than its parts (scale mass too low, no single bad part).
LAPTOP_LIGHT = node(30, "Tarn notebook", 1000, *(part(31 + i, f"Module {i}", 140) for i in range(10)))
# Parts 1.2 times the parent: over the warning line, under the error line.
SPEAKER_SLIGHTLY_OVER = node(40, "Kestrel speaker", 100, part(41, "Cabinet", 70), part(42, "Driver", 50))
# A phone whose display parts were never weighed.
PHONE_UNACCOUNTED = node(50, "Ivy phone", 200, part(51, "Battery", 50), part(52, "Frame", 80))
# Three hinge screws; one typed in milligrams.
HINGE_SCREWS = node(
    60,
    "Pelican lamp",
    310,
    part(61, "Hinge screw 1", 1.2),
    part(62, "Hinge screw 2", 1.3),
    part(63, "Hinge screw 3", 120),
    part(64, "Shade", 185),
)
ZERO_WEIGHT = node(70, "Quokka kettle", 0)
NEGATIVE_WEIGHT = node(71, "Quokka kettle", -5)
INFINITE_WEIGHT = node(72, "Quokka kettle", math.inf)
MICROGRAM_SCREW = node(80, "Wombat remote", 50, part(81, "Case", 49.9), part(82, "Screw", 0.000001))
TONNE_KETTLE = node(83, "Walrus kettle", 2_000_000)
DENSE_MAGNET = node(
    90, "Heron clock", 60, part(91, "Magnet", 50, height_cm=1, width_cm=1, depth_cm=1), part(92, "Case", 10)
)
FLUFFY_SHADE = node(93, "Lantern", 5, height_cm=30, width_cm=30, depth_cm=30)
FILLER_ROWS = node(
    100,
    "Badger toaster",
    900,
    bill_of_materials=[
        {"material_id": 1, "quantity": 42.0, "unit": "g"},
        {"material_id": 1, "quantity": 42.0, "unit": "kg"},
    ],
)


@pytest.mark.parametrize(
    ("tree", "rule", "severity", "node_id", "suggested_g"),
    [
        pytest.param(
            ROUTER_DECIMAL_SLIP, MassRule.COMPONENT_HEAVIER_THAN_PARENT, "error", 4, 74.5, id="part-over-parent"
        ),
        pytest.param(ROUTER_DECIMAL_SLIP, MassRule.PARTS_EXCEED_PARENT, "error", 2, 74.5, id="parts-over-parent"),
        pytest.param(ROUTER_DECIMAL_SLIP, MassRule.LEAF_SUM_MISMATCH, "warning", 1, None, id="leaves-over-product"),
        pytest.param(MOUSE_SHELL_SLIP, MassRule.COMPONENT_HEAVIER_THAN_PARENT, "error", 11, 20.4, id="top-level-part"),
        pytest.param(SANDER_AMOUNT, MassRule.AMOUNT_EXCEEDS_PARENT, "error", 21, None, id="amount"),
        pytest.param(LAPTOP_LIGHT, MassRule.PARTS_EXCEED_PARENT, "error", 30, None, id="product-lighter-than-parts"),
        pytest.param(
            SPEAKER_SLIGHTLY_OVER, MassRule.PARTS_EXCEED_PARENT, "warning", 40, None, id="parts-slightly-over"
        ),
        pytest.param(PHONE_UNACCOUNTED, MassRule.PARTS_BELOW_PARENT, "warning", 50, None, id="unaccounted-mass"),
        pytest.param(HINGE_SCREWS, MassRule.UNIT_SLIP_SIBLINGS, "warning", 63, 1.2, id="sibling-slip"),
        pytest.param(ZERO_WEIGHT, MassRule.WEIGHT_ZERO, "warning", 70, None, id="zero-for-missing"),
        pytest.param(NEGATIVE_WEIGHT, MassRule.WEIGHT_NOT_POSITIVE, "error", 71, None, id="negative"),
        pytest.param(INFINITE_WEIGHT, MassRule.WEIGHT_NOT_POSITIVE, "error", 72, None, id="infinite"),
        pytest.param(
            node(110, "Toad toaster", 20, part(111, "Component 3", 20)),
            MassRule.PLACEHOLDER_NAME,
            "warning",
            111,
            None,
            id="placeholder-name",
        ),
        pytest.param(
            node(120, "Toad toaster", 20, part(121, "Screw", 10), part(122, "screw ", 10)),
            MassRule.DUPLICATE_SIBLING_NAMES,
            "info",
            120,
            None,
            id="duplicate-sibling-names",
        ),
        pytest.param(
            node(130, "Toad toaster", 20, part(131, "Element", None), part(132, "Case", 20)),
            MassRule.LEAF_WITHOUT_WEIGHT,
            "info",
            131,
            None,
            id="leaf-without-weight",
        ),
        pytest.param(
            node(140, "Toad toaster", 20, part(141, "Case", 20, product_type_id=None, description="Grey case")),
            MassRule.LEAF_WITHOUT_MATERIAL,
            "info",
            141,
            None,
            id="leaf-without-material",
        ),
        pytest.param(MICROGRAM_SCREW, MassRule.WEIGHT_TOO_SMALL, "warning", 82, None, id="microgram"),
        pytest.param(TONNE_KETTLE, MassRule.WEIGHT_TOO_LARGE, "warning", 83, None, id="tonnes"),
        pytest.param(DENSE_MAGNET, MassRule.DENSITY_TOO_HIGH, "warning", 91, None, id="denser-than-tungsten"),
        pytest.param(FLUFFY_SHADE, MassRule.DENSITY_TOO_LOW, "info", 93, None, id="lighter-than-foam"),
        pytest.param(
            {**FILLER_ROWS, "bill_of_materials": FILLER_ROWS["bill_of_materials"][:1]},
            MassRule.FILLER_BOM_ROW,
            "info",
            100,
            None,
            id="filler-bom-row",
        ),
    ],
)
def test_rule_fires_on_its_failure_shape(
    tree: dict[str, Any], rule: MassRule, severity: str, node_id: int, suggested_g: float | None
) -> None:
    """Each rule reports the node it is about, at its severity, with the slip that would close the parent."""
    findings = [f for f in check_product_masses(tree).findings if f.rule is rule]
    assert [(f.node_id, f.severity) for f in findings] == [(node_id, MassSeverity(severity))]
    assert (
        findings[0].suggested_g == pytest.approx(suggested_g, rel=1e-9)
        if suggested_g
        else findings[0].suggested_g is None
    )


@pytest.mark.parametrize(
    "tree",
    [
        # Parts within the honest spread of the lab data: 0.92 to 1.11 of their parent.
        pytest.param(node(1, "Otter fan", 100, part(2, "Blade", 50), part(3, "Motor", 61)), id="parts-at-1.11"),
        pytest.param(node(1, "Otter fan", 100, part(2, "Blade", 40), part(3, "Motor", 52)), id="parts-at-0.92"),
        # A one-part assembly weighs the same as its part, give or take the scale.
        pytest.param(node(1, "Otter fan", 100, part(2, "Housing", 102)), id="single-part-within-tolerance"),
        # Gram-sized assemblies: a rounding gram is not an error.
        pytest.param(node(1, "Gnat switch", 1.0, part(2, "Spring", 0.9), part(3, "Pin", 0.9)), id="slack-gram"),
        # Two differently sized parts that happen to share a name: a pair is not a reference.
        pytest.param(
            node(1, "Otter fan", 30.5, part(2, "Frame A", 25), part(3, "Frame B", 2.5), part(4, "Clip", 3)),
            id="pair-of-namesakes",
        ),
        # Screws below a gram with dimensions rounded up: dimension rounding, not a density error.
        pytest.param(node(1, "Gnat switch", 0.5, height_cm=0.1, width_cm=0.1, depth_cm=0.1), id="tiny-dense-part"),
        # A part with no weight: the parts sum is partial, so it cannot say mass is missing.
        pytest.param(node(1, "Otter fan", 100, part(2, "Blade", 40), part(3, "Motor", None)), id="partial-sum"),
        # A bill-of-materials row of 42 g of another material is a measurement.
        pytest.param(
            node(1, "Otter fan", 100, bill_of_materials=[{"material_id": 7, "quantity": 42.0, "unit": "g"}]),
            id="real-42g-row",
        ),
    ],
)
def test_honest_records_raise_nothing(tree: dict[str, Any]) -> None:
    """Records inside the tolerances pass every mass check."""
    assert [f for f in check_product_masses(tree).findings if f.category != "record"] == []


@pytest.mark.parametrize(
    "description",
    ["Bottom shell\n\nMaterial: ABS", "Cell\n\nKeyword: Lithium Battery", "material: steel"],
)
def test_a_material_line_in_the_description_counts_as_a_material(description: str) -> None:
    """The lab tags materials in the description; a leaf with such a line has a material."""
    tree = node(1, "Otter fan", 20, part(2, "Shell", 20, product_type_id=None, description=description))
    assert [f.rule for f in check_product_masses(tree).findings] == []


@pytest.mark.parametrize("unit", ["g", "kg"])
def test_a_possible_stand_in_still_counts_as_material(unit: str) -> None:
    """The recorded amount alone cannot identify how a bill-of-materials row was entered."""
    filler = [{"material_id": 1, "quantity": 42.0, "unit": unit}]
    tree = node(1, "Otter fan", 20, part(2, "Shell", 20, product_type_id=None, bill_of_materials=filler))
    rules = {f.rule for f in check_product_masses(tree).findings}
    assert rules == {MassRule.FILLER_BOM_ROW}


def test_invalid_weight_does_not_hide_possible_stand_in() -> None:
    """The bill of materials can be checked even when the recorded weight is invalid."""
    tree = node(1, "Otter fan", -2, bill_of_materials=[{"material_id": 1, "quantity": 42.0, "unit": "g"}])
    assert {f.rule for f in check_product_masses(tree).findings} == {
        MassRule.WEIGHT_NOT_POSITIVE,
        MassRule.FILLER_BOM_ROW,
    }


def test_a_non_mass_material_row_is_not_the_known_stand_in() -> None:
    """A real material specified by length still counts as a material."""
    row = {"material_id": 1, "quantity": 42.0, "unit": "cm"}
    tree = node(1, "Otter fan", 20, part(2, "Shell", 20, product_type_id=None, bill_of_materials=[row]))
    assert check_product_masses(tree).findings == []


def test_warning_and_error_lines_split_the_parts_ratio() -> None:
    """Parts just over the warning line warn; just over the error line block."""
    over = PARTS_OVER_WARNING_RATIO + 0.02
    worse = PARTS_OVER_ERROR_RATIO + 0.02
    warn = check_product_masses(node(1, "Otter fan", 100, part(2, "Blade", 100 * over))).findings
    block = check_product_masses(node(1, "Otter fan", 100, part(2, "Blade", 50), part(3, "Hub", 100 * worse - 50)))
    assert {(f.rule, f.severity) for f in warn} >= {(MassRule.PARTS_EXCEED_PARENT, MassSeverity.WARNING)}
    assert (MassRule.PARTS_EXCEED_PARENT, MassSeverity.ERROR) in {(f.rule, f.severity) for f in block.findings}


def test_no_slip_is_suggested_when_several_parts_could_explain_the_excess() -> None:
    """A suggestion names one part; when two would fit equally, it names none."""
    tree = node(1, "Twin speaker", 100, part(2, "Left driver", 450), part(3, "Right driver", 450), part(4, "Box", 50))
    exceed = next(f for f in check_product_masses(tree).findings if f.rule is MassRule.PARTS_EXCEED_PARENT)
    assert exceed.suggested_g is None


def test_summary_reports_recorded_parts_and_gap() -> None:
    """The summary counts parts as weight times amount, and the gap is recorded minus parts."""
    result = check_product_masses(SANDER_AMOUNT)
    assert (result.recorded_g, result.parts_g, result.gap_g, result.parts_missing) == (100, 150, -50, 0)


def test_part_without_weight_counts_through_its_own_parts() -> None:
    """An unweighed assembly adds its parts, times its amount; one with nothing below adds to the missing count."""
    tree = node(1, "Otter fan", 100, part(2, "Motor", None, part(3, "Coil", 20), amount=2), part(4, "Grille", None))
    result = check_product_masses(tree)
    assert (result.parts_g, result.parts_missing) == (40, 1)


@pytest.mark.parametrize(
    ("weight", "amount", "rule"),
    [
        (204, 1, MassRule.COMPONENT_HEAVIER_THAN_PARENT),
        (40, 2, MassRule.AMOUNT_EXCEEDS_PARENT),
        (0, 1, MassRule.WEIGHT_ZERO),
    ],
)
def test_confirmed_measurement_is_marked_but_still_reported(weight: float, amount: int, rule: MassRule) -> None:
    """The report keeps the direct finding and records which measurements the contributor checked."""
    child = part(2, "Bottom shell", weight, amount=amount, weight_confirmed=True)
    tree = node(1, "Lobster click mouse", 60, child)
    assert [(f.rule, f.confirmed) for f in check_product_masses(tree).findings if f.node_id == 2] == [(rule, True)]


def test_new_parts_total_and_missing_material_stay_unconfirmed() -> None:
    """Confirming the parent weight covers neither missing material nor a change in its parts."""
    leaf = part(2, "Shell", 50, product_type_id=None, weight_confirmed=True)
    tree = node(1, "Otter fan", 100, leaf, part(3, "Motor", 50), weight_confirmed=True)
    assert [(f.rule, f.confirmed) for f in check_product_masses(tree).findings] == [
        (MassRule.LEAF_WITHOUT_MATERIAL, False),
    ]

    tree["components"][1]["weight_g"] = 90

    assert {(f.rule, f.confirmed) for f in check_product_masses(tree).findings} == {
        (MassRule.LEAF_WITHOUT_MATERIAL, False),
        (MassRule.PARTS_EXCEED_PARENT, False),
        (MassRule.LEAF_SUM_MISMATCH, False),
    }


def test_filler_rows_are_a_data_quality_class() -> None:
    """The audit flags possible stand-ins for review."""
    findings = check_product_masses(FILLER_ROWS).findings
    assert [(f.category, f.severity) for f in findings] == [("data_quality", MassSeverity.INFO)] * 2


@pytest.mark.parametrize("dimension", [1e-200, 1e200])
def test_unrepresentable_volumes_do_not_break_the_mass_check(dimension: float) -> None:
    """Skip a density check if the measured dimensions do not give a representable volume."""
    report = check_product_masses(node(1, "Otter fan", 10, height_cm=dimension, width_cm=dimension, depth_cm=dimension))
    assert report.recorded_g == 10
    assert report.findings == []


def test_overflowing_totals_have_a_finite_response_and_a_finding() -> None:
    """Report an overlarge total without returning a non-finite value in the response."""
    report = check_product_masses(node(1, "Otter fan", 10, part(2, "Motor", 1e308, amount=10)))
    assert report.parts_g is None
    assert report.gap_g is None
    assert report.parts_missing == 0
    assert any(f.rule is MassRule.PARTS_EXCEED_PARENT and f.reference_g is None for f in report.findings)
    assert all(
        value is None or math.isfinite(value)
        for finding in report.findings
        for value in (finding.recorded_g, finding.reference_g, finding.suggested_g)
    )


def test_ratios_that_overflow_do_not_break_sibling_checks() -> None:
    """An enormous ratio is not a power-of-ten slip and must not stop sibling checks."""
    tree = node(1, "Otter fan", 100, part(2, "Blade 1", 1e200), part(3, "Blade 2", 1e-200), part(4, "Blade 3", 1e-200))
    report = check_product_masses(tree)
    assert not any(f.rule is MassRule.UNIT_SLIP_SIBLINGS for f in report.findings)


def test_database_mapper_preserves_the_mass_check_inputs() -> None:
    """The endpoint and database audit read the same fields as the JSON audit."""
    product = Product(
        id=1,
        name="Otter fan",
        description="Material: Steel",
        product_type_id=7,
        weight_g=50,
        weight_confirmed=True,
        amount_in_parent=None,
        height_cm=1,
        width_cm=2,
        depth_cm=4,
        bill_of_materials=[MaterialProductLink(material_id=5, quantity=0.05, unit=Unit.KILOGRAM)],
    )
    child = Product(id=2, name="Motor", amount_in_parent=3)
    assert mass_check_tree(product, {1: [child]}) == {
        "id": 1,
        "name": "Otter fan",
        "description": "Material: Steel",
        "product_type_id": 7,
        "weight_g": 50,
        "weight_confirmed": True,
        "amount_in_parent": None,
        "height_cm": 1,
        "width_cm": 2,
        "depth_cm": 4,
        "bill_of_materials": [{"material_id": 5, "quantity": 0.05, "unit": Unit.KILOGRAM}],
        "components": [
            {
                "id": 2,
                "name": "Motor",
                "description": None,
                "product_type_id": None,
                "weight_g": None,
                "weight_confirmed": None,
                "amount_in_parent": 3,
                "height_cm": None,
                "width_cm": None,
                "depth_cm": None,
                "bill_of_materials": [],
                "components": [],
            }
        ],
    }


@pytest.mark.parametrize(
    ("tree", "rule", "recorded", "reference", "message"),
    [
        (
            ROUTER_DECIMAL_SLIP,
            MassRule.COMPONENT_HEAVIER_THAN_PARENT,
            7450,
            280,
            (
                "7,450 g is more than its parent, Board assembly (280 g). "
                "A part cannot weigh more than the whole: one of the two weights is wrong."
            ),
        ),
        (
            ROUTER_DECIMAL_SLIP,
            MassRule.PARTS_EXCEED_PARENT,
            280,
            7650,
            (
                "Its parts add up to 7,650 g, 27.32 times its weight of 280 g. "
                "Heat sink at 74.5 g instead of 7,450 g would fit."
            ),
        ),
        (
            ROUTER_DECIMAL_SLIP,
            MassRule.LEAF_SUM_MISMATCH,
            600,
            7968,
            "Its smallest parts add up to 7,968 g, 13.28 times its weight of 600 g.",
        ),
        (
            SANDER_AMOUNT,
            MassRule.AMOUNT_EXCEEDS_PARENT,
            120,
            100,
            "2 times 60 g is 120 g, more than its parent, Orchid palm sander (100 g). Check the weight or the amount.",
        ),
        (
            SANDER_AMOUNT,
            MassRule.PARTS_EXCEED_PARENT,
            100,
            150,
            "Its parts add up to 150 g, 1.50 times its weight of 100 g.",
        ),
        (
            PHONE_UNACCOUNTED,
            MassRule.PARTS_BELOW_PARENT,
            200,
            130,
            "Its parts add up to 130 g, 70 g short of its weight of 200 g. Are parts missing?",
        ),
        (
            HINGE_SCREWS,
            MassRule.UNIT_SLIP_SIBLINGS,
            120,
            1.25,
            "120 g is about 100 times more than its namesakes (1.25 g). A decimal or unit slip?",
        ),
        (
            ZERO_WEIGHT,
            MassRule.WEIGHT_ZERO,
            0,
            None,
            "A weight of 0 g usually stands for one that was not measured. Leave it empty instead, or weigh it.",
        ),
        (NEGATIVE_WEIGHT, MassRule.WEIGHT_NOT_POSITIVE, -5, None, "The weight must be a positive number."),
        (INFINITE_WEIGHT, MassRule.WEIGHT_NOT_POSITIVE, None, None, "The weight must be a positive number."),
        (
            MICROGRAM_SCREW,
            MassRule.WEIGHT_TOO_SMALL,
            0.000001,
            None,
            "1e-06 g is below what a lab scale reads. Check the unit.",
        ),
        (
            TONNE_KETTLE,
            MassRule.WEIGHT_TOO_LARGE,
            2000000,
            None,
            "2,000,000 g is over a tonne. Check the unit: weights are in grams.",
        ),
        (
            DENSE_MAGNET,
            MassRule.DENSITY_TOO_HIGH,
            50,
            None,
            "Weight and size give 50 g/cm³, denser than tungsten. Check the weight or the dimensions.",
        ),
        (
            FLUFFY_SHADE,
            MassRule.DENSITY_TOO_LOW,
            5,
            None,
            (
                "Weight and size give 0.00019 g/cm³, lighter than foam. Fine for a hollow shape; "
                "otherwise check the weight or the dimensions."
            ),
        ),
        (
            node(1, "Otter fan", 10, part(2, "Motor", 1e308, amount=10)),
            MassRule.PARTS_EXCEED_PARENT,
            10,
            None,
            "The parts exceed the largest weight the system can represent. Check their weights and amounts.",
        ),
    ],
)
def test_mass_finding_explains_the_measurement(
    tree: dict[str, Any],
    rule: MassRule,
    recorded: float | None,
    reference: float | None,
    message: str,
) -> None:
    """Findings include the names and values someone needs to locate and fix the entry."""
    report = check_product_masses(tree)
    assert report.product_id == tree["id"]
    finding = next(f for f in report.findings if f.rule is rule)
    assert finding.category == "mass"
    assert finding.recorded_g == (pytest.approx(recorded, rel=1e-9, abs=1e-12) if recorded is not None else None)
    assert finding.reference_g == (pytest.approx(reference, rel=1e-9, abs=1e-12) if reference is not None else None)
    assert finding.message == message


def test_record_findings_explain_how_to_fill_missing_data() -> None:
    """Ignore nameless duplicates but distinguish missing weights, names, and materials."""
    tree = node(
        1,
        "Otter fan",
        20,
        part(2, "Screw", None, product_type_id=None),
        part(3, " screw ", 5),
        part(4, "", 5),
        part(5, "", 5),
        part(6, "IR", 5),
    )
    report = check_product_masses(tree)
    assert [(f.rule, f.node_name, f.message) for f in report.findings if f.category == "record"] == [
        (
            MassRule.DUPLICATE_SIBLING_NAMES,
            "Otter fan",
            (
                "2 of its parts are called 'screw'. Copies of one part can be one part with an "
                "amount; different parts are easier to check with names that tell them apart."
            ),
        ),
        (MassRule.LEAF_WITHOUT_WEIGHT, "Screw", "Not weighed: totals above it are partial."),
        (
            MassRule.LEAF_WITHOUT_MATERIAL,
            "Screw",
            "No material: no type, no bill of materials and no 'Material:' line in the description.",
        ),
        (MassRule.PLACEHOLDER_NAME, "", "'' looks like a placeholder name."),
        (MassRule.PLACEHOLDER_NAME, "", "'' looks like a placeholder name."),
    ]


@pytest.mark.parametrize(("unit", "display", "recorded"), [("g", "g", 42), (Unit.KILOGRAM, "kg", 42000)])
def test_stand_in_finding_shows_grams_and_original_unit(unit: str | Unit, display: str, recorded: float) -> None:
    """Show the recorded unit and why the contributor should check the entry."""
    tree = node(1, "Otter fan", 500, bill_of_materials=[{"material_id": 1, "quantity": 42.0, "unit": unit}])
    [finding] = check_product_masses(tree).findings
    assert finding.recorded_g == recorded
    assert finding.message == (
        f"The 42 {display} entry for material 1 may be a stand-in. Check it against the original measurement."
    )


@pytest.mark.parametrize(
    ("weight", "parts", "rules"),
    [
        (100, [80], []),
        (100, [55, 60], []),
        (100, [60, 65], [MassRule.PARTS_EXCEED_PARENT]),
        (100, [106], []),
        (0.25, [0.625, 0.625], []),
        (1.25, [0.25], []),
        (0.125, [0.5, 0.75], [MassRule.PARTS_EXCEED_PARENT, MassRule.LEAF_SUM_MISMATCH]),
        (0, [10], [MassRule.WEIGHT_ZERO]),
        (0.5, [0.9, 0.9], [MassRule.PARTS_EXCEED_PARENT, MassRule.LEAF_SUM_MISMATCH]),
    ],
)
def test_assembly_thresholds(weight: float, parts: list[float], rules: list[MassRule]) -> None:
    """Check the exact tolerance and rounding boundaries, not only large outliers."""
    tree = node(1, "Otter fan", weight, *(part(i + 2, f"Blade {i}", g) for i, g in enumerate(parts)))
    findings = check_product_masses(tree).findings
    assert [f.rule for f in findings] == rules
    if rules == [MassRule.PARTS_EXCEED_PARENT]:
        assert findings[0].severity == MassSeverity.WARNING


def test_part_total_reaches_unweighed_branches_without_losing_earlier_parts() -> None:
    """A recursion adds to both the running subtotal and the missing count."""
    tree = node(
        1,
        "Otter fan",
        100,
        part(2, "Case", 20, amount=None),
        part(3, "Fastener", None),
        part(4, "Motor", None, part(5, "Rotor", 10), part(6, "Shield", None), amount=2),
        part(7, "Cord", None),
    )
    result = check_product_masses(tree)
    assert (result.parts_g, result.parts_missing, result.gap_g) == (40, 3, 60)
    assert all(f.category == "record" for f in result.findings)


def test_leaf_total_multiplies_amounts_at_every_level() -> None:
    """A part repeated in a repeated assembly contributes its full multiplicity."""
    tree = node(1, "Otter fan", 30, part(2, "Assembly", 10, part(3, "Rotor", 15, amount=3), amount=2))
    finding = next(f for f in check_product_masses(tree).findings if f.rule is MassRule.LEAF_SUM_MISMATCH)
    assert finding.reference_g == 90


def test_a_standalone_record_has_no_parts_total() -> None:
    """No parts is different from parts adding up to zero."""
    result = check_product_masses(node(1, "Otter fan", 1))
    assert (result.product_id, result.recorded_g, result.parts_g, result.parts_missing, result.gap_g) == (
        1,
        1,
        None,
        0,
        None,
    )


def test_does_not_skip_heavy_parts_or_suggest_a_correction_from_partial_weights() -> None:
    """Unweighed parts do not hide an error or justify a correction."""
    tree = node(1, "Otter fan", 100, part(2, "Housing", None), part(3, "Motor", 1000))
    findings = check_product_masses(tree).findings
    assert [(f.rule, f.suggested_g) for f in findings if f.category == "mass"] == [
        (MassRule.COMPONENT_HEAVIER_THAN_PARENT, None),
        (MassRule.PARTS_EXCEED_PARENT, None),
    ]


@pytest.mark.parametrize(
    ("children", "suggestion"),
    [
        ([part(2, "Clip", 450, amount=2)], 45),
        ([part(2, "Rotor", 900)], 90),
        ([part(2, "Rotor", 1100)], 110),
        ([part(2, "Housing", 79), part(3, "Clip", 210.123456)], 21.012346),
        ([part(2, "Housing", 100), part(3, "Rotor", 105)], 0.105),
        ([part(2, "Housing", 97), part(3, "Rotor", 450)], 4.5),
        ([part(2, "Housing", None, part(4, "Shell", 90)), part(3, "Rotor", 1000)], 10),
    ],
)
def test_decimal_suggestion_picks_the_best_unambiguous_fit(
    children: list[dict[str, Any]],
    suggestion: float | None,
) -> None:
    """Use the amount and prefer plausible corrections from a complete sum."""
    tree = node(1, "Otter fan", 100, *children)
    finding = next(f for f in check_product_masses(tree).findings if f.rule is MassRule.PARTS_EXCEED_PARENT)
    assert finding.suggested_g == (pytest.approx(suggestion, rel=1e-9, abs=1e-12) if suggestion is not None else None)


@pytest.mark.parametrize(
    ("weights", "names", "matches"),
    [
        ([10, 15, 125], ["Clip", "CLIP B", "clip C"], [(4, 125, 12.5, "10 times more")]),
        (
            [0, 0.5, 0.5, 0.0500123456],
            ["Clip 0", "Clip 1", "Clip 2", "Clip 3"],
            [(5, 0.0500123456, 0.500123, "10 times less")],
        ),
        ([1, 1, 16], ["Clip 1", "Clip 2", "Clip 3"], []),
        ([1, 1, 10000], ["Clip 1", "Clip 2", "Clip 3"], []),
        ([10, 10, 100], ["", "", "XXXX"], []),
        ([1e100, 1e100, 1e-310], ["Clip 1", "Clip 2", "Clip 3"], []),
    ],
)
def test_sibling_slip_needs_two_agreeing_references_and_a_power_of_ten(
    weights: list[float],
    names: list[str],
    matches: list[tuple[int, float, float, str]],
) -> None:
    """Mixed case and indices group names, not different part sizes or arbitrary ratios."""
    tree = node(
        1,
        "Otter fan",
        1000,
        *(part(i + 2, name, weight) for i, (name, weight) in enumerate(zip(names, weights, strict=True))),
    )
    findings = [f for f in check_product_masses(tree).findings if f.rule is MassRule.UNIT_SLIP_SIBLINGS]
    assert len(findings) == len(matches)
    for finding, (node_id, weight, suggested, direction) in zip(findings, matches, strict=True):
        assert finding.node_id == node_id
        assert finding.recorded_g == weight
        assert finding.suggested_g == pytest.approx(suggested, rel=1e-9, abs=1e-12)
        assert direction in finding.message


def test_a_sub_microgram_sibling_suggestion_does_not_round_to_zero() -> None:
    """Preserve positive decimal-slip suggestions below the display precision."""
    tree = node(
        1,
        "Otter fan",
        1000,
        part(2, "Clip 1", 1e-8),
        part(3, "Clip 2", 1e-8),
        part(4, "Clip 3", 1e-7),
    )
    finding = next(f for f in check_product_masses(tree).findings if f.rule is MassRule.UNIT_SLIP_SIBLINGS)
    # The correction is a division by ten. Preserve positive precision at this scale.
    assert finding.suggested_g == pytest.approx(1e-8, rel=1e-12, abs=0)


@pytest.mark.parametrize(
    ("weight", "suggestion"),
    [(74.5000004, 74.5), (1e-8, 1e-8), (0, None), (0.0, None), (-12.5, None)],
)
def test_a_suggested_weight_is_rounded_and_only_ever_positive(weight: float, suggestion: float | None) -> None:
    """Round to the display precision, keep sub-precision values, and never suggest zero or less."""
    assert _suggested_weight(weight) == suggestion


@pytest.mark.parametrize(
    ("weight", "dimensions", "rule"),
    [
        (0.001, {}, None),
        (1_000_000, {}, None),
        (1, {"height_cm": 0.1, "width_cm": 0.1, "depth_cm": 0.1}, MassRule.DENSITY_TOO_HIGH),
        (19.3, {"height_cm": 1, "width_cm": 1, "depth_cm": 1}, None),
        (1, {"height_cm": 10, "width_cm": 10, "depth_cm": 1}, None),
        (5, {"height_cm": 0, "width_cm": 1, "depth_cm": 1}, None),
    ],
)
def test_mass_and_density_limits_accept_the_exact_bounds(
    weight: float,
    dimensions: dict[str, float],
    rule: MassRule | None,
) -> None:
    """Boundary measurements are accepted unless the density check just became applicable."""
    report = check_product_masses(node(1, "Otter fan", weight) | dimensions)
    assert [f.rule for f in report.findings] == ([rule] if rule else [])


def test_decimal_suggestion_prefers_the_smaller_adjustment_if_candidates_tie() -> None:
    """With equally close totals, prefer the smaller correction to the recorded weight."""
    tree = node(1, "Otter fan", 144, part(2, "Housing", 138.5), part(3, "Rotor", 100))
    finding = next(f for f in check_product_masses(tree).findings if f.rule is MassRule.PARTS_EXCEED_PARENT)
    assert finding.suggested_g == 10


@pytest.mark.parametrize(
    ("weight", "parts", "amount", "overage"),
    [(100, 53, 2, None), (0.5, 0.5, 4, 2)],
)
def test_amount_check_covers_small_parts_and_tolerates_the_exact_limit(
    weight: float,
    parts: float,
    amount: int,
    overage: int | None,
) -> None:
    """Apply the amount even to sub-gram parts, without warning at the exact limit."""
    tree = node(1, "Otter fan", weight, part(2, "Clip", parts, amount=amount))
    findings = [f for f in check_product_masses(tree).findings if f.rule is MassRule.AMOUNT_EXCEEDS_PARENT]
    assert [f.recorded_g for f in findings] == ([overage] if overage is not None else [])
