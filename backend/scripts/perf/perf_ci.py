"""Perf CI helper: refresh k6 p95 thresholds from the latest summary."""

import argparse
import json
import math
import re
import sys
from pathlib import Path
from typing import Any, cast

SUMMARY_PATH = Path("reports/performance/latest-k6-summary.json")
TARGET_JS = Path("perf/k6-baseline.js")
SCENARIOS = (
    "live_probe",
    "product_list_read",
    "product_search_read",
    "product_detail_read",
    "product_components_read",
    "reference_data_read",
    "bearer_login",
    "media_url_read",
    "product_create_write",
    "image_upload_write",
    "r9cam_ws_connect",
    "r9cam_telemetry_relay",
    "r9cam_hls_relay",
    "r9cam_capture",
    "r9cam_preview_upload",
)
# The latency metric each scenario is thresholded on, when it is not http_req_duration.
SCENARIO_METRICS = {"r9cam_ws_connect": "ws_connecting"}


def _load_metrics() -> dict[str, Any]:
    if not SUMMARY_PATH.exists():
        msg = f"Missing summary export: {SUMMARY_PATH}"
        raise SystemExit(msg)
    data = json.loads(SUMMARY_PATH.read_text())
    return cast("dict[str, Any]", data["metrics"])


def _latency_metric(scenario: str) -> str:
    return SCENARIO_METRICS.get(scenario, "http_req_duration")


def _has_scenario(metrics: dict[str, Any], scenario: str) -> bool:
    return f"{_latency_metric(scenario)}{{scenario:{scenario}}}" in metrics


def _threshold_pattern(scenario: str) -> str:
    # HTTP scenarios set their ceiling through `gate("scenario", N)`; the others assign
    # `thresholds["metric{scenario:...}"] = ["p(95)<N"]` directly.
    if scenario in SCENARIO_METRICS:
        return rf'({SCENARIO_METRICS[scenario]}\{{scenario:{scenario}\}}"\] = \["p\(95\)<)(\d+)("\])'
    return rf'(gate\("{scenario}", )(\d+)(\))'


# --- threshold refresh ------------------------------------------------------


def _scenario_limit(metrics: dict[str, Any], scenario: str, headroom: float) -> int:
    duration = cast("dict[str, Any]", metrics[f"{_latency_metric(scenario)}{{scenario:{scenario}}}"])
    return math.ceil(float(duration["p(95)"]) * headroom / 100) * 100


def apply_thresholds(headroom: float) -> None:
    """Refresh k6 p95 thresholds from the latest summary export."""
    metrics = _load_metrics()
    target_text = TARGET_JS.read_text()

    scenario_limits = {
        scenario: _scenario_limit(metrics, scenario, headroom)
        for scenario in SCENARIOS
        if _has_scenario(metrics, scenario)
    }

    updated = target_text
    for scenario, limit in scenario_limits.items():
        updated = re.sub(_threshold_pattern(scenario), rf"\g<1>{limit}\g<3>", updated)
    TARGET_JS.write_text(updated)

    for scenario, limit in scenario_limits.items():
        sys.stdout.write(f"{scenario}: p95<{limit}\n")


# --- CLI --------------------------------------------------------------------


def main() -> None:
    """Dispatch to the requested perf CI subcommand."""
    parser = argparse.ArgumentParser(prog="perf_ci")
    sub = parser.add_subparsers(dest="command", required=True)

    cmd_apply = "apply-thresholds"

    thresholds = sub.add_parser(cmd_apply, help="Refresh k6 p95 thresholds from the latest summary")
    thresholds.add_argument("headroom", nargs="?", type=float, default=1.15)

    args = parser.parse_args()
    if args.command == cmd_apply:
        apply_thresholds(args.headroom)


if __name__ == "__main__":
    main()
