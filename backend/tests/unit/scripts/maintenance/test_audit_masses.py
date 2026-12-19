"""Unit tests for the mass audit script, run on a fictional export file."""

import csv
import json
from typing import TYPE_CHECKING

from scripts.maintenance import audit_masses

if TYPE_CHECKING:
    from pathlib import Path

    import pytest

FILLER = {"material_id": 1, "quantity": 42.0, "unit": "kg"}
EXPORT = [
    {
        "id": 5,
        "name": "Lobster click mouse",
        "weight_g": 60,
        "components": [
            {"id": 6, "name": "Bottom shell", "weight_g": 204, "amount_in_parent": 1, "product_type_id": 3},
            {
                "id": 7,
                "name": "Top shell",
                "weight_g": 38,
                "amount_in_parent": 1,
                "product_type_id": 3,
                "bill_of_materials": [FILLER],
            },
        ],
    },
    {"id": 8, "name": "Otter fan", "weight_g": 100, "components": []},
]


def test_audit_writes_one_csv_row_per_finding_and_a_report(tmp_path: Path) -> None:
    """The CSV carries every finding with its product; the report counts them and names products with errors."""
    export = tmp_path / "export.json"
    export.write_text(json.dumps(EXPORT))

    assert audit_masses.run(audit_masses.parse_args([str(export), "--out", str(tmp_path / "out")])) == 0

    with (tmp_path / "out" / audit_masses.CSV_NAME).open() as handle:
        rows = list(csv.DictReader(handle))
    assert {(row["product_id"], row["node_id"], row["rule"], row["severity"]) for row in rows} >= {
        ("5", "6", "component_heavier_than_parent", "error"),
        ("5", "5", "parts_exceed_parent", "error"),
        ("5", "7", "filler_bom_row", "info"),
    }
    report = (tmp_path / "out" / audit_masses.REPORT_NAME).read_text()
    assert "Products checked: 2." in report
    assert "- Products with error findings: 1: 5" in report
    assert "- Products with info findings: 1: 5" in report
    assert "- Possible stand-ins (42 g or kg of material 1): 1 (1 in kg)" in report


def test_csv_keeps_names_as_text_and_negative_weights_numeric(tmp_path: Path) -> None:
    """CSV protection applies to both labels and preserves numeric measurements."""
    product = {"id": 9, "name": "+Pump", "components": [{"id": 10, "name": "-Bracket", "weight_g": -2.5}]}
    csv_path = tmp_path / audit_masses.CSV_NAME

    audit_masses.write_csv(audit_masses.audit([product]), csv_path)

    with csv_path.open(newline="") as handle:
        row = next(row for row in csv.DictReader(handle) if row["rule"] == "weight_not_positive")
    assert (row["product_name"], row["node_name"], row["recorded_g"]) == ("'+Pump", "'-Bracket", "-2.5")


def test_audit_refuses_a_file_that_is_not_an_export(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    """A JSON object instead of a list of products exits 1 with a message, writing nothing."""
    export = tmp_path / "export.json"
    export.write_text(json.dumps({"items": EXPORT}))

    assert audit_masses.run(audit_masses.parse_args([str(export), "--out", str(tmp_path / "out")])) == 1
    assert "not a list of products" in capsys.readouterr().err
    assert not (tmp_path / "out").exists()
