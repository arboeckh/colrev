#!/usr/bin/env python
"""The count of prescreen exclusions nobody made, from the reconciliation audit.

PRISMA 2020 reports "records marked as ineligible by automation tools" apart
from the exclusions people decided. After an ASReview-ranked prescreen, those
are the records excluded as "not screened" (``exclusion_source``), see
``plans/asreview-prescreen.md`` §6.9.
"""
from __future__ import annotations

import sys
import types

docker_module = types.ModuleType("docker")
docker_errors_module = types.ModuleType("docker.errors")
docker_errors_module.DockerException = Exception
docker_module.errors = docker_errors_module
sys.modules.setdefault("docker", docker_module)
sys.modules.setdefault("docker.errors", docker_errors_module)

from colrev.ui_jsonrpc.managed_review import prescreen_automation_report

INCLUDED = "rev_prescreen_included"
EXCLUDED = "rev_prescreen_excluded"


def _settings(version: str, n: int) -> dict:
    return {
        "ranking": "asreview",
        "model": "elas_u5",
        "stopping": {"rule": "n_consecutive_irrelevant", "n": n},
        "asreview_version": version,
        "seeds": {"reviewer_a": 1},
    }


def _row(record_id: str, status: str, source) -> dict:
    row = {"record_id": record_id, "resolved_status": status}
    if source != "missing":
        row["exclusion_source"] = source
    return row


def _audit(kind: str, rows: list, settings=None, stops=None) -> dict:
    entry = {"task_id": f"{kind}-1", "kind": kind, "records": rows}
    if settings is not None:
        entry["prescreen"] = settings
    if stops is not None:
        entry["screening"] = {
            role: {"github_login": role, "stop": stop, "log": []}
            for role, stop in stops.items()
        }
    return entry


def _stop(consecutive: int, n: int, **extra) -> dict:
    return {
        "stopped": True,
        "rule": {"rule": "n_consecutive_irrelevant", "n": n},
        "consecutive_irrelevant": consecutive,
        "not_screened_count": 5,
        "at": "2026-12-16T00:00:00+00:00",
        **extra,
    }


def test_counts_only_not_screened_exclusions_still_excluded():
    audits = [
        # An audit from before exclusion_source: none of it is automatic.
        _audit("prescreen", [_row("OLD1", EXCLUDED, "missing")]),
        _audit(
            "prescreen",
            [
                _row("A1", INCLUDED, None),
                _row("A2", EXCLUDED, "person"),
                _row("A3", EXCLUDED, "not_screened"),
                _row("A4", EXCLUDED, "not_screened"),
                # Included by a person since: no longer an exclusion.
                _row("A5", EXCLUDED, "not_screened"),
                # Re-resolved in the later round below.
                _row("A6", EXCLUDED, "not_screened"),
            ],
            _settings("3.1.2", 50),
        ),
        _audit(
            "prescreen",
            [
                _row("B1", EXCLUDED, "not_screened"),
                _row("A6", EXCLUDED, "person"),
            ],
            _settings("3.1.2", 100),
        ),
        # A screen audit says nothing about the prescreen.
        _audit("screen", [_row("A2", "rev_excluded", "person")]),
    ]
    statuses = {
        "OLD1": EXCLUDED,
        "A1": INCLUDED,
        "A2": "rev_excluded",
        "A3": EXCLUDED,
        "A4": EXCLUDED,
        "A5": INCLUDED,
        "A6": EXCLUDED,
        "B1": EXCLUDED,
        # Excluded at prescreen outside any managed round.
        "C1": EXCLUDED,
    }

    report = prescreen_automation_report(audits=audits, record_statuses=statuses)

    assert report["excluded_count"] == 6
    assert report["not_screened_count"] == 3
    assert report["methods"] == [
        {
            "asreview_version": "3.1.2",
            "model": "elas_u5",
            "stopping_rule": "n_consecutive_irrelevant",
            "stopping_n": 50,
            "stopped_early": False,
            "not_screened_count": 2,
        },
        {
            "asreview_version": "3.1.2",
            "model": "elas_u5",
            "stopping_rule": "n_consecutive_irrelevant",
            "stopping_n": 100,
            "stopped_early": False,
            "not_screened_count": 1,
        },
    ]


def test_no_audit_means_nothing_automatic():
    report = prescreen_automation_report(
        audits=[], record_statuses={"A": EXCLUDED, "B": INCLUDED}
    )
    assert report == {"excluded_count": 1, "not_screened_count": 0, "methods": []}


def test_a_round_where_a_reviewer_stopped_before_the_rule_fired_says_so():
    audits = [
        # Both stopped once the rule fired (a stop line from before
        # ``rule_fired`` existed: derived from the count).
        _audit(
            "prescreen",
            [_row("A1", EXCLUDED, "not_screened")],
            _settings("3.1.2", 50),
            stops={"reviewer_a": _stop(50, 50), "reviewer_b": _stop(61, 50)},
        ),
        # Bob stopped early; Alice stopped when the rule fired.
        _audit(
            "prescreen",
            [_row("B1", EXCLUDED, "not_screened"), _row("B2", EXCLUDED, "not_screened")],
            _settings("3.1.2", 50),
            stops={
                "reviewer_a": _stop(50, 50, rule_fired=True),
                "reviewer_b": _stop(12, 50, rule_fired=False),
            },
        ),
    ]
    statuses = {"A1": EXCLUDED, "B1": EXCLUDED, "B2": EXCLUDED}

    report = prescreen_automation_report(audits=audits, record_statuses=statuses)

    assert report["not_screened_count"] == 3
    assert [(m["stopped_early"], m["not_screened_count"]) for m in report["methods"]] == [
        (False, 1),
        (True, 2),
    ]
