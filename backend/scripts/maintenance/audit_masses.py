"""Run the mass sense checks over every product and write a CSV of findings and a Markdown report.

Reads either a JSON export (``/v1/products/export?format=json``, one list of product trees) or,
with ``--database``, every base product in the configured database. Changes nothing.

Run with: python -m scripts.maintenance.audit_masses EXPORT.json --out DIR
      or: python -m scripts.maintenance.audit_masses --database --out DIR
"""

import argparse
import asyncio
import csv
import json
import sys
from collections import Counter
from pathlib import Path
from typing import TYPE_CHECKING, Any

from sqlalchemy import select

from app.api.data_collection.mass_checks import MassCheckRead, MassRule, MassSeverity, check_product_masses
from app.api.data_collection.presentation.csv_export import csv_safe

if TYPE_CHECKING:
    from collections.abc import Iterable, Sequence

CSV_NAME = "mass-audit.csv"
REPORT_NAME = "mass-audit.md"
CSV_COLUMNS = (
    "product_id",
    "product_name",
    "node_id",
    "node_name",
    "rule",
    "severity",
    "category",
    "confirmed",
    "recorded_g",
    "reference_g",
    "suggested_g",
    "message",
)
FILLER_KG_IN_GRAMS = 42_000
# Base products read per query batch in --database mode; each batch loads its trees level by level.
DATABASE_BATCH = 50


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """Parse the command line."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("export", nargs="?", type=Path, help="a JSON export of product trees")
    source.add_argument("--database", action="store_true", help="read every base product from the configured database")
    parser.add_argument("--out", type=Path, required=True, help="directory for the CSV and the report")
    return parser.parse_args(argv)


def audit(products: Iterable[dict[str, Any]]) -> list[tuple[dict[str, Any], MassCheckRead]]:
    """Check each product tree; returns the products with their results, in input order."""
    return [(product, check_product_masses(product)) for product in products]


def write_csv(results: Sequence[tuple[dict[str, Any], MassCheckRead]], path: Path) -> int:
    """Write one row per finding; returns the row count."""
    rows = 0
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=CSV_COLUMNS)
        writer.writeheader()
        for product, result in results:
            for finding in result.findings:
                row = {"product_id": product.get("id"), "product_name": product.get("name")} | finding.model_dump(
                    mode="json", include=set(CSV_COLUMNS)
                )
                writer.writerow({key: csv_safe(value) for key, value in row.items()})
                rows += 1
    return rows


def _g(value: float | None) -> str:
    return "" if value is None else f"{value:.6g}"


def render_report(results: Sequence[tuple[dict[str, Any], MassCheckRead]], source: str) -> str:
    """Summarise the findings: counts per rule and severity, and which products hold errors."""
    by_rule: Counter[tuple[str, str, str]] = Counter()
    products_by_severity: dict[str, set[int]] = {severity.value: set() for severity in MassSeverity}
    filler_units: Counter[str] = Counter()
    for product, result in results:
        for finding in result.findings:
            by_rule[finding.category, finding.rule.value, finding.severity.value] += 1
            if finding.rule is MassRule.FILLER_BOM_ROW:
                filler_units["kg" if finding.recorded_g == FILLER_KG_IN_GRAMS else "g"] += 1
            products_by_severity[finding.severity.value].add(int(product["id"]))
    lines = [
        "# Mass audit",
        "",
        f"Source: {source}. Products checked: {len(results)}.",
        "",
        "| Category | Rule | Severity | Findings |",
        "| --- | --- | --- | --- |",
        *(f"| {c} | `{r}` | {s} | {n} |" for (c, r, s), n in sorted(by_rule.items())),
        "",
    ]
    for severity in MassSeverity:
        ids = sorted(products_by_severity[severity.value])
        lines.append(f"- Products with {severity.value} findings: {len(ids)}: {', '.join(map(str, ids))}")
    if filler_units:
        units = ", ".join(f"{n} in {unit}" for unit, n in sorted(filler_units.items()))
        lines.append(f"- Possible stand-ins (42 g or kg of material 1): {sum(filler_units.values())} ({units})")
    errors = [
        (product.get("id"), finding)
        for product, result in results
        for finding in result.findings
        if finding.severity is MassSeverity.ERROR
    ]
    if errors:
        lines += ["", "## Errors", "", "| Product | Node | Rule | Recorded g | Compared with g | Slip would give g |"]
        lines.append("| --- | --- | --- | --- | --- | --- |")
        lines += [
            f"| {pid} | {f.node_id} | `{f.rule.value}` | {_g(f.recorded_g)} | {_g(f.reference_g)} "
            f"| {_g(f.suggested_g)} |"
            for pid, f in errors
        ]
    return "\n".join(lines) + "\n"


async def load_database_products() -> list[dict[str, Any]]:
    """Every base product in the configured database, as mass-check trees."""
    # Imported here: the export mode must run without database settings.
    from app.api.data_collection.crud.product_tree_queries import (  # noqa: PLC0415
        PRODUCT_MASS_CHECK_RELATIONSHIPS,
        apply_product_detail_loaders,
        load_all_descendants,
    )
    from app.api.data_collection.models.product import Product  # noqa: PLC0415
    from app.api.data_collection.presentation.product_export import mass_check_tree  # noqa: PLC0415
    from app.core.database import async_session_context, close_async_engine  # noqa: PLC0415

    trees: list[dict[str, Any]] = []
    try:
        async with async_session_context() as session:
            last_id = 0
            while True:
                statement = apply_product_detail_loaders(
                    select(Product)
                    .where(Product.parent_id.is_(None), Product.id > last_id)
                    .order_by(Product.id)
                    .limit(DATABASE_BATCH),
                    PRODUCT_MASS_CHECK_RELATIONSHIPS,
                )
                roots = list((await session.execute(statement)).scalars().unique().all())
                if not roots:
                    break
                children = await load_all_descendants(
                    session, [root.id for root in roots], relationships=PRODUCT_MASS_CHECK_RELATIONSHIPS
                )
                trees += [mass_check_tree(root, children) for root in roots]
                last_id = roots[-1].id
    finally:
        await close_async_engine()
    return trees


def run(args: argparse.Namespace) -> int:
    """Load the products, check them and write the two files."""
    if args.database:
        products, source = asyncio.run(load_database_products()), "the configured database"
    else:
        try:
            products = json.loads(args.export.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            sys.stderr.write(f"error: cannot read {args.export}: {error}\n")
            return 1
        if not isinstance(products, list):
            sys.stderr.write(f"error: {args.export} is not a list of products (expected a JSON export)\n")
            return 1
        source = f"`{args.export.name}`"
    results = audit(products)
    args.out.mkdir(parents=True, exist_ok=True)
    rows = write_csv(results, args.out / CSV_NAME)
    (args.out / REPORT_NAME).write_text(render_report(results, source), encoding="utf-8")
    sys.stdout.write(f"{len(results)} products, {rows} findings: {args.out / CSV_NAME}, {args.out / REPORT_NAME}\n")
    return 0


def main() -> None:
    """Run the audit."""
    raise SystemExit(run(parse_args()))


if __name__ == "__main__":
    main()
