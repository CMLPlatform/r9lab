"""Build the Open Repair Data summary that the product page's repair panel reads.

The input is the Open Repair Alliance's EEE dataset and its fault-coding quests, downloaded
from https://github.com/openrepair/data (CC BY-SA 4.0). The output holds counts per ORDS
product category only, no repair records. It stays CC BY-SA 4.0 and is never merged into
the R9lab dataset release, which is CC BY 4.0.

To reproduce the committed summary, use the Git LFS contents of these paths from
openrepair/data at commit d1b2ab5a7b05c96645f5d4afec7951fc912639e1:

- OpenRepairData_v0.3_aggregate_202607_eee.csv
- quests/mobiles/mobifix.csv
- quests/tablets/tabicat.csv
- quests/computers/compcat_laptops.csv
- quests/computers/compcat_desktops.csv

Run from backend/ with those downloaded files:

    uv run python -m scripts.generate.build_open_repair_summary \
        --aggregate OpenRepairData_v0.3_aggregate_202607_eee.csv \
        --quest Mobile=mobifix.csv --quest Tablet=tabicat.csv \
        --quest Laptop=compcat_laptops.csv --quest "Desktop computer=compcat_desktops.csv" \
        --dataset-version "ORDS v0.3, October 2026 release, records to the end of July 2026"
"""

import argparse
import csv
import json
from collections import Counter, defaultdict
from pathlib import Path

OUTPUT = Path(__file__).resolve().parents[2] / "app/api/application/resources/open_repair_summary.json"
TOP_N = 3
# "Unknown" and "Other" name no fault, so they stay out of the top list (records still counts them).
UNCODED_FAULTS = frozenset({"", "Unknown", "Other"})
QUEST_NAMES = {"mobifix": "MobiFix", "tabicat": "TabiCat", "compcat_laptops": "CompCat", "compcat_desktops": "CompCat"}
END_OF_LIFE = "End of life"
STATUS_KEYS = {"Fixed": "fixed", "Repairable": "repairable", END_OF_LIFE: "end_of_life"}


def _top(counter: Counter[str]) -> list[dict[str, object]]:
    return [{"label": label, "count": count} for label, count in counter.most_common(TOP_N)]


def summarise(aggregate: Path, quests: dict[str, Path]) -> dict[str, dict[str, object]]:
    """Return per-category counts: repair outcomes, end-of-life barriers and coded faults."""
    outcomes: dict[str, Counter[str]] = defaultdict(Counter)
    barriers: dict[str, Counter[str]] = defaultdict(Counter)
    # utf-8-sig: a byte-order mark would otherwise stick to the first column name.
    with aggregate.open(encoding="utf-8-sig", newline="") as handle:
        for row in csv.DictReader(handle):
            category = row["product_category"]
            outcomes[category][STATUS_KEYS.get(row["repair_status"], "unknown")] += 1
            if row["repair_status"] == END_OF_LIFE and row["repair_barrier_if_end_of_life"]:
                barriers[category][row["repair_barrier_if_end_of_life"]] += 1

    categories: dict[str, dict[str, object]] = {}
    for category, counts in sorted(outcomes.items()):
        categories[category] = {
            "records": counts.total(),
            "fixed": counts["fixed"],
            "repairable": counts["repairable"],
            "end_of_life": counts["end_of_life"],
            "top_barriers": _top(barriers[category]),
            "faults": None,
        }

    for category, path in quests.items():
        if category not in categories:
            msg = f"quest category {category!r} is not a product_category in the aggregate"
            raise ValueError(msg)
        with path.open(encoding="utf-8-sig", newline="") as handle:
            rows = list(csv.DictReader(handle))
        faults = Counter(row["fault_type"] for row in rows if row["fault_type"] not in UNCODED_FAULTS)
        categories[category]["faults"] = {
            "source": QUEST_NAMES.get(path.stem, path.stem),
            "records": len(rows),
            "top": _top(faults),
        }
    return categories


def main() -> None:
    """Write the summary JSON next to the service that reads it."""
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--aggregate", type=Path, required=True, help="the ORDS EEE aggregate CSV")
    parser.add_argument("--quest", action="append", default=[], help="CATEGORY=CSV, one per fault-coding quest")
    parser.add_argument("--dataset-version", required=True, help="release and coverage, as the download page says")
    parser.add_argument("--output", type=Path, default=OUTPUT)
    args = parser.parse_args()

    quests: dict[str, Path] = {}
    for item in args.quest:
        name, _, path = item.partition("=")
        if not name or not path:
            parser.error(f"--quest takes CATEGORY=CSV, got {item!r}")
        quests[name] = Path(path)
    summary: dict[str, object] = {
        "source": {
            "name": "Open Repair Data",
            "publisher": "Open Repair Alliance",
            "version": args.dataset_version,
            "url": "https://openrepair.org/open-data/downloads/",
            "licence": "CC BY-SA 4.0",
            "licence_url": "https://creativecommons.org/licenses/by-sa/4.0/",
        },
    }
    try:
        summary["categories"] = summarise(args.aggregate, quests)
    except ValueError as error:
        parser.error(str(error))
    args.output.write_text(json.dumps(summary, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
