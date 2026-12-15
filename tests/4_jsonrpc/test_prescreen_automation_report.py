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


def _audit(kind: str, rows: list, settings=None) -> dict:
    entry = {"task_id": f"{kind}-1", "kind": kind, "records": rows}
    if settings is not None:
        entry["prescreen"] = settings
    return entry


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
            "not_screened_count": 2,
        },
        {
            "asreview_version": "3.1.2",
            "model": "elas_u5",
            "stopping_rule": "n_consecutive_irrelevant",
            "stopping_n": 100,
            "not_screened_count": 1,
        },
    ]


def test_no_audit_means_nothing_automatic():
    report = prescreen_automation_report(
        audits=[], record_statuses={"A": EXCLUDED, "B": INCLUDED}
    )
    assert report == {"excluded_count": 1, "not_screened_count": 0, "methods": []}
