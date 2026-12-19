"""Unit tests for product export CSV rendering."""

import pytest

from app.api.data_collection.presentation.csv_export import csv_safe
from app.api.data_collection.presentation.product_export import CSV_COLUMNS, render_products_csv


@pytest.mark.parametrize("prefix", ["=", "+", "-", "@", "\t", "\r", "\n", "\uff1d", "\uff0b", "\uff0d", "\uff20"])
def test_csv_protects_labels_with_spreadsheet_prefixes(prefix: str) -> None:
    """Preserve the label as text when a spreadsheet could interpret the first character."""
    label = prefix + "Kettle"
    assert csv_safe(label) == "'" + label


def test_csv_keeps_plain_labels_and_nontext_values() -> None:
    """Ordinary labels, empty cells and negative measurements retain their values."""
    assert csv_safe("Kettle") == "Kettle"
    assert csv_safe(-1.5) == -1.5
    assert csv_safe(None) is None


def test_csv_starts_with_utf8_bom() -> None:
    """Excel reads a CSV without a BOM in the legacy code page, garbling non-ASCII names."""
    assert render_products_csv([]) == "\ufeff" + ",".join(CSV_COLUMNS) + "\r\n"
