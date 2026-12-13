"""Tests for the pure formatting helpers of the tree view (no hardware access)."""

from __future__ import annotations

from mft167x.cli import _format_parameters, _result_line


def test_result_line_includes_value_limit_and_status() -> None:
    result = {
        "name": "t trip",
        "value": "28.4",
        "unit": "s",
        "unitPrefix": "m",
        "limit": "≤ 400 ms",
        "resultStatus": "Pass",
    }
    line = _result_line(result)
    assert line == "t trip: 28.4ms  (Limit: ≤ 400 ms, Status: Pass)"


def test_result_line_without_limit_or_status() -> None:
    result = {"name": "U fault", "value": "1", "unit": "V", "unitPrefix": ""}
    assert _result_line(result) == "U fault: 1V"


def test_format_parameters_renders_rcd_test_classification() -> None:
    # These parameters define WHICH RCD sub-test was run.
    result = {
        "parameters": [
            {"name": "RCD Type", "value": "B"},
            {"name": "RCD Current", "value": "30 mA"},
            {"name": "RCD Polarity", "value": "0°"},
            {"name": "RCD Current Multiplier", "value": "x1"},
        ]
    }
    assert _format_parameters(result) == "RCD Type=B, RCD Current=30 mA, RCD Polarity=0°, RCD Current Multiplier=x1"


def test_format_parameters_empty_when_absent() -> None:
    assert _format_parameters({}) == ""
