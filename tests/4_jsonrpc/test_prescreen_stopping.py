#!/usr/bin/env python
"""Stopping an ASReview-ranked prescreen early, and reconciling what nobody read.

``stop_prescreen`` appends a stop line to the reviewer's screening log: once the
stopping rule has fired, or before that when the reviewer says so (``early``,
decision D2). The reconciliation then reads each reviewer's log from
their branch: an undecided record of a reviewer who stopped is "not screened"
(``plans/asreview-prescreen.md`` §6.7–6.8).

The launch of an ASReview task builds its features in the ranking worker, so
these tests need asreview installed, like ``test_prescreen_ranking.py``.
"""
from __future__ import annotations

import csv
import importlib.util
import io
import json
import os
import sys
import types

import git
import pytest

docker_module = types.ModuleType("docker")
docker_errors_module = types.ModuleType("docker.errors")
docker_errors_module.DockerException = Exception
docker_module.errors = docker_errors_module
sys.modules.setdefault("docker", docker_module)
sys.modules.setdefault("docker.errors", docker_errors_module)

import colrev.constants
import colrev.ops.init
from colrev.ui_jsonrpc import prescreen_ranking
from colrev.ui_jsonrpc.handler import JSONRPCHandler

pytestmark = pytest.mark.skipif(
    importlib.util.find_spec("asreview") is None,
    reason="asreview is not installed (scripts/agentixxx/install-asreview.sh)",
)

RECORD_IDS = [f"R{i:02d}" for i in range(1, 13)]
INCLUDED = "rev_prescreen_included"
EXCLUDED = "rev_prescreen_excluded"
NOT_SCREENED = "not_screened"


def _records_bib() -> str:
    out = []
    for record_id in RECORD_IDS:
        out.append(
            "\n".join(
                [
                    f"@article{{{record_id},",
                    f"   colrev_origin                 = {{import.bib/{record_id}}},",
                    "   colrev_status                 = {md_processed},",
                    f"   title                         = {{Study number {record_id}}},",
                    "   author                        = {Doe, Jane},",
                    "   year                          = {2021},",
                    "   journal                       = {Journal A},",
                    f"   abstract                      = {{Abstract of {record_id}.}},",
                    "}",
                ]
            )
        )
    return "\n\n".join(out) + "\n"


class TestPrescreenStopping:
    @pytest.fixture(autouse=True)
    def setup_project(self, tmp_path, mocker, monkeypatch):
        self.base_path = tmp_path
        self.project_id = "stopped_prescreen_project"
        self.test_dir = self.base_path / self.project_id
        self.test_dir.mkdir()
        monkeypatch.setenv(prescreen_ranking.CACHE_DIR_ENV, str(tmp_path / "app-cache"))

        mocker.patch(
            "colrev.env.environment_manager.EnvironmentManager.get_name_mail_from_git",
            return_value=("Test User", "test@example.com"),
        )
        mocker.patch.object(
            colrev.constants.Filepaths, "REGISTRY_FILE", self.test_dir / "reg.json"
        )

        original_cwd = os.getcwd()
        os.chdir(self.test_dir)
        try:
            colrev.ops.init.Initializer(
                review_type="literature_review", target_path=self.test_dir, light=True
            )
        finally:
            os.chdir(original_cwd)

        self.repo = git.Repo(self.test_dir)
        remote_dir = self.base_path / "remote.git"
        git.Repo.init(remote_dir, bare=True)
        self.repo.create_remote("origin", str(remote_dir))
        self.repo.git.checkout("-b", "dev")
        self.repo.git.push("--set-upstream", "origin", "dev")

        (self.test_dir / "data" / "records.bib").write_text(_records_bib(), encoding="utf-8")
        self.repo.git.add("data/records.bib")
        self.repo.git.commit("-m", "Add prescreen records")
        self.repo.git.push()
        yield
        prescreen_ranking.WORKER.stop()

    # -- helpers ----------------------------------------------------------------

    def _call(self, method: str, **params) -> dict:
        return JSONRPCHandler().handle_request(
            {
                "jsonrpc": "2.0",
                "method": method,
                "params": {
                    "project_id": self.project_id,
                    "base_path": str(self.base_path),
                    **params,
                },
                "id": 1,
            }
        )

    def _rpc(self, method: str, **params) -> dict:
        response = self._call(method, **params)
        assert "error" not in response, response.get("error")
        return response["result"]

    def _rpc_error(self, method: str, **params) -> dict:
        response = self._call(method, **params)
        assert "error" in response, response.get("result")
        return response["error"]

    def _launch(self, reviewers=("alice", "bob"), ranking: str = "asreview") -> dict:
        result = self._rpc(
            "create_managed_review_task",
            kind="prescreen",
            reviewer_logins=list(reviewers),
            created_by=reviewers[0],
            prescreen={"ranking": ranking, "stopping": {"n": 3}},
        )
        for reviewer in result["task"]["reviewers"]:
            self.repo.git.branch(reviewer["branch_name"], result["launch_ref"])
        return result["task"]

    def _checkout(self, task: dict, role: str) -> None:
        branch = next(
            r["branch_name"] for r in task["reviewers"] if r["role"] == role
        )
        self.repo.git.checkout(branch)

    def _decide(self, task: dict, record_id: str, decision: str) -> None:
        self._rpc(
            "prescreen_record", task_id=task["id"], record_id=record_id, decision=decision
        )

    def _stop(self, task: dict, **params) -> dict:
        return self._rpc("stop_prescreen", task_id=task["id"], **params)

    def _screen(
        self, task: dict, role: str, decisions: list[tuple[str, str]], *, stop: bool
    ) -> None:
        """Screen as ``role`` on their branch, save, and go back to dev."""
        self._checkout(task, role)
        for record_id, decision in decisions:
            self._decide(task, record_id, decision)
        if stop:
            self._stop(task)
        self._rpc("commit_changes", message=f"{role} decisions")
        self.repo.git.checkout("dev")

    def _preview(self, task: dict) -> dict:
        return self._rpc("get_reconciliation_preview", task_id=task["id"])

    @staticmethod
    def _by_id(preview: dict) -> dict:
        return {item["id"]: item for item in preview["items"]}

    @staticmethod
    def _statuses(item: dict) -> list[str]:
        return [reviewer["status"] for reviewer in item["reviewers"]]

    # Alice and Bob both stop after three exclusions in a row (n = 3).
    ALICE = [
        ("R01", "include"),
        ("R02", "include"),
        ("R03", "exclude"),
        ("R04", "exclude"),
        ("R05", "include"),
        ("R06", "exclude"),
        ("R07", "exclude"),
        ("R08", "exclude"),
    ]
    BOB = [
        ("R01", "include"),
        ("R02", "exclude"),
        ("R03", "exclude"),
        ("R10", "include"),
        ("R06", "exclude"),
        ("R07", "exclude"),
        ("R08", "exclude"),
    ]

    # -- stop_prescreen ---------------------------------------------------------

    def test_stop_is_refused_before_the_rule_fires(self):
        task = self._launch(("alice",))
        self._checkout(task, "reviewer_a")
        self._decide(task, "R01", "include")
        self._decide(task, "R02", "exclude")
        self._decide(task, "R03", "exclude")

        error = self._rpc_error("stop_prescreen", task_id=task["id"])
        assert "has not fired yet: 2 of 3 irrelevant in a row" in error["message"]
        assert "early" in error["message"]
        assert not any(
            entry.get("stopped")
            for entry in prescreen_ranking.read_log(
                project_path=self.test_dir, task_id=task["id"], login="alice"
            )
        )

        self._decide(task, "R04", "exclude")
        stopped = self._stop(task)
        assert stopped["already_stopped"] is False
        assert stopped["rule_fired"] is True
        assert stopped["not_screened_count"] == 8
        log = prescreen_ranking.read_log(
            project_path=self.test_dir, task_id=task["id"], login="alice"
        )
        assert log[-1]["stopped"] is True
        assert log[-1]["rule"] == {"rule": "n_consecutive_irrelevant", "n": 3}
        assert log[-1]["consecutive_irrelevant"] == 3
        assert log[-1]["rule_fired"] is True
        assert log[-1]["at"] == stopped["stopped_at"]
        # Staged with the decisions, for the reviewer's next save.
        staged = self.repo.git.diff("--cached", "--name-only").splitlines()
        assert f"data/prescreen/{task['id']}/alice.jsonl" in staged

        # Stopping twice writes nothing more.
        again = self._stop(task)
        assert again["already_stopped"] is True
        assert again["rule_fired"] is True
        assert again["stopped_at"] == stopped["stopped_at"]
        assert len(
            prescreen_ranking.read_log(
                project_path=self.test_dir, task_id=task["id"], login="alice"
            )
        ) == len(log)

    def test_a_reviewer_can_stop_before_the_rule_fires_when_they_say_so(self):
        task = self._launch(("alice",))
        self._checkout(task, "reviewer_a")
        self._decide(task, "R01", "include")
        self._decide(task, "R02", "exclude")

        stopped = self._stop(task, early=True)
        assert stopped["already_stopped"] is False
        assert stopped["rule_fired"] is False
        assert stopped["not_screened_count"] == 10
        log = prescreen_ranking.read_log(
            project_path=self.test_dir, task_id=task["id"], login="alice"
        )
        assert log[-1]["stopped"] is True
        assert log[-1]["consecutive_irrelevant"] == 1
        assert log[-1]["rule_fired"] is False

        queue = self._rpc("get_prescreen_queue", task_id=task["id"], limit=100)
        assert queue["ranking"]["stopped"] is True
        assert queue["ranking"]["stopped_early"] is True
        self._rpc("commit_changes", message="Alice stops early")
        self.repo.git.checkout("dev")

        progress = self._progress(task)["reviewer_a"]
        assert progress["stopped"] is True
        assert progress["stopped_early"] is True
        assert progress["not_screened_count"] == 10

        preview = self._preview(task)
        assert preview["summary"]["pending_count"] == 0
        assert preview["summary"]["not_screened_count"] == 10
        assert preview["screening"][0]["stop"]["rule_fired"] is False

        self._rpc("apply_reconciliation", task_id=task["id"], resolved_by="alice")
        report = self._rpc("get_prescreen_automation_report")
        assert report["not_screened_count"] == 10
        assert report["methods"] == [
            {
                "asreview_version": prescreen_ranking.asreview_version(),
                "model": "elas_u5",
                "stopping_rule": "n_consecutive_irrelevant",
                "stopping_n": 3,
                "stopped_early": True,
                "not_screened_count": 10,
            }
        ]

    def test_a_stop_line_from_before_early_stops_reads_as_fired(self):
        # Stop lines written before ``rule_fired`` existed were only allowed
        # once the rule fired.
        old = {
            "stopped": True,
            "rule": {"rule": "n_consecutive_irrelevant", "n": 3},
            "consecutive_irrelevant": 3,
            "not_screened_count": 4,
            "at": "2026-12-15T00:00:00+00:00",
        }
        log = [{"record_id": "R01", "label": 0}, old]
        assert prescreen_ranking.active_stop(log)["rule_fired"] is True
        assert prescreen_ranking.stop_fired_rule({**old, "consecutive_irrelevant": 1}) is False
        assert prescreen_ranking.stop_fired_rule({**old, "rule_fired": False}) is False

    def test_stop_is_refused_for_a_task_in_dataset_order(self):
        task = self._launch(("alice",), ranking="dataset_order")
        self._checkout(task, "reviewer_a")
        error = self._rpc_error("stop_prescreen", task_id=task["id"])
        assert "Only a prescreen ranked with ASReview" in error["message"]

    def test_stop_is_refused_off_the_reviewer_branch(self):
        task = self._launch(("alice",))
        error = self._rpc_error("stop_prescreen", task_id=task["id"])
        assert "assigned reviewer branch" in error["message"]

    def test_screening_on_after_a_stop_undoes_it(self):
        task = self._launch(("alice",))
        self._checkout(task, "reviewer_a")
        for record_id, decision in [
            ("R01", "include"),
            ("R02", "exclude"),
            ("R03", "exclude"),
            ("R04", "exclude"),
        ]:
            self._decide(task, record_id, decision)
        self._stop(task)
        queue = self._rpc("get_prescreen_queue", task_id=task["id"], limit=100)
        assert queue["ranking"]["stopped"] is True

        # Revising an earlier decision reads nothing new: the stop holds.
        self._rpc(
            "update_prescreen_decisions",
            changes=[{"record_id": "R02", "decision": "include"}],
        )
        queue = self._rpc("get_prescreen_queue", task_id=task["id"], limit=100)
        assert queue["ranking"]["stopped"] is True

        # Screening a record left unread undoes it.
        self._decide(task, "R05", "exclude")
        queue = self._rpc("get_prescreen_queue", task_id=task["id"], limit=100)
        assert queue["ranking"]["stopped"] is False
        self._rpc("commit_changes", message="Alice decisions")
        self.repo.git.checkout("dev")

        preview = self._preview(task)
        assert preview["summary"]["pending_count"] == 7
        assert preview["summary"]["not_screened_count"] == 0
        assert preview["screening"] == [
            {
                "role": "reviewer_a",
                "github_login": "alice",
                "stopped": False,
                "stop": None,
            }
        ]

        # Once the rule fires again, the reviewer can stop again.
        self._checkout(task, "reviewer_a")
        self._decide(task, "R06", "exclude")
        self._decide(task, "R07", "exclude")
        assert self._stop(task)["already_stopped"] is False
        self._rpc("commit_changes", message="Alice stops")
        self.repo.git.checkout("dev")
        preview = self._preview(task)
        assert preview["summary"]["pending_count"] == 0
        assert preview["summary"]["not_screened_count"] == 5

    # -- the reconciliation preview ---------------------------------------------

    def test_every_outcome_of_two_reviewers_who_stopped(self):
        task = self._launch()
        self._screen(task, "reviewer_a", self.ALICE, stop=True)
        self._screen(task, "reviewer_b", self.BOB, stop=True)

        preview = self._preview(task)
        items = self._by_id(preview)

        # include | include -> auto: include
        assert self._statuses(items["R01"]) == [INCLUDED, INCLUDED]
        assert items["R01"]["status"] == "auto"
        assert items["R01"]["auto_resolution"]["status"] == INCLUDED
        # exclude | exclude -> auto: exclude
        assert self._statuses(items["R03"]) == [EXCLUDED, EXCLUDED]
        assert items["R03"]["status"] == "auto"
        assert items["R03"]["auto_resolution"]["status"] == EXCLUDED
        assert items["R03"]["auto_resolution"]["not_screened"] is False
        # include | exclude -> conflict
        assert self._statuses(items["R02"]) == [INCLUDED, EXCLUDED]
        assert items["R02"]["status"] == "conflict"
        # exclude | not screened -> auto: exclude, by the reviewer who excluded
        assert self._statuses(items["R04"]) == [EXCLUDED, NOT_SCREENED]
        assert items["R04"]["status"] == "auto"
        assert items["R04"]["auto_resolution"]["status"] == EXCLUDED
        assert items["R04"]["auto_resolution"]["selected_reviewer"] == "reviewer_a"
        assert items["R04"]["auto_resolution"]["not_screened"] is False
        # not screened | not screened -> auto: exclude, marked
        for record_id in ("R09", "R11", "R12"):
            assert self._statuses(items[record_id]) == [NOT_SCREENED, NOT_SCREENED]
            assert items[record_id]["status"] == "auto"
            resolution = items[record_id]["auto_resolution"]
            assert resolution["status"] == EXCLUDED
            assert resolution["not_screened"] is True
            assert resolution["reason"] == (
                "not screened by either reviewer (ASReview stopping rule)"
            )
        # include | not screened -> conflict, either way round
        assert self._statuses(items["R05"]) == [INCLUDED, NOT_SCREENED]
        assert items["R05"]["status"] == "conflict"
        assert self._statuses(items["R10"]) == [NOT_SCREENED, INCLUDED]
        assert items["R10"]["status"] == "conflict"

        assert preview["summary"] == {
            "auto_resolved_count": 9,
            "manual_conflict_count": 3,
            "pending_count": 0,
            "blocked_count": 0,
            "not_screened_count": 3,
            "total_count": 12,
        }
        assert [s["role"] for s in preview["screening"]] == ["reviewer_a", "reviewer_b"]
        assert all(s["stopped"] for s in preview["screening"])
        assert preview["screening"][0]["stop"]["rule"] == {
            "rule": "n_consecutive_irrelevant",
            "n": 3,
        }
        assert all(s["stop"]["rule_fired"] for s in preview["screening"])

    def test_undecided_records_of_a_reviewer_who_has_not_stopped_are_pending(self):
        task = self._launch()
        self._screen(task, "reviewer_a", self.ALICE, stop=True)
        self._screen(task, "reviewer_b", self.BOB, stop=False)

        preview = self._preview(task)
        items = self._by_id(preview)
        # Bob has not stopped: what he has not decided is still to come.
        assert self._statuses(items["R04"]) == [EXCLUDED, "md_processed"]
        assert items["R04"]["status"] == "pending"
        assert self._statuses(items["R09"]) == [NOT_SCREENED, "md_processed"]
        assert items["R09"]["status"] == "pending"
        # Alice has: Bob's inclusion of R10 against her not screened conflicts.
        assert items["R10"]["status"] == "conflict"
        assert preview["summary"]["pending_count"] == 5
        assert preview["summary"]["not_screened_count"] == 0

        error = self._rpc_error(
            "apply_reconciliation", task_id=task["id"], resolved_by="alice"
        )
        assert "Both reviewers must finish" in error["message"]

    # -- the task's reviewer progress --------------------------------------------

    def _progress(self, task: dict) -> dict:
        tasks = self._rpc("list_managed_review_tasks", kind="prescreen")["tasks"]
        listed = next(t for t in tasks if t["id"] == task["id"])
        return {p["role"]: p for p in listed["reviewer_progress"]}

    def test_a_reviewer_who_stopped_has_nothing_pending(self):
        task = self._launch()
        self._screen(task, "reviewer_a", self.ALICE, stop=True)
        self._screen(task, "reviewer_b", self.BOB, stop=False)

        progress = self._progress(task)
        # Alice stopped: her four unread records are not screened, not pending,
        # so the gates that wait for every reviewer to finish open for her.
        assert progress["reviewer_a"]["completed_count"] == 8
        assert progress["reviewer_a"]["stopped"] is True
        assert progress["reviewer_a"]["pending_count"] == 0
        assert progress["reviewer_a"]["not_screened_count"] == 4
        assert progress["reviewer_a"]["stopped_early"] is False
        # Bob did not: his undecided records are still to come.
        assert progress["reviewer_b"]["completed_count"] == 7
        assert progress["reviewer_b"]["stopped"] is False
        assert progress["reviewer_b"]["pending_count"] == 5
        assert progress["reviewer_b"]["not_screened_count"] == 0

    def test_an_uncommitted_stop_is_not_reported_yet(self):
        task = self._launch(("alice",))
        self._checkout(task, "reviewer_a")
        for record_id, decision in self.ALICE:
            self._decide(task, record_id, decision)
        self._stop(task)
        # The progress reads the committed branch, like the decisions.
        assert self._progress(task)["reviewer_a"]["stopped"] is False
        self._rpc("commit_changes", message="Alice stops")
        assert self._progress(task)["reviewer_a"]["stopped"] is True

    def test_a_task_in_dataset_order_reports_no_stop(self):
        task = self._launch(("alice",), ranking="dataset_order")
        progress = self._progress(task)
        assert progress["reviewer_a"]["stopped"] is False
        assert progress["reviewer_a"]["pending_count"] == 12

    # -- apply and the audit ----------------------------------------------------

    def test_apply_writes_not_screened_exclusions_and_the_audit(self):
        task = self._launch()
        self._screen(task, "reviewer_a", self.ALICE, stop=True)
        self._screen(task, "reviewer_b", self.BOB, stop=True)

        applied = self._rpc(
            "apply_reconciliation",
            task_id=task["id"],
            resolved_by="carol",
            resolutions=[
                {"record_id": "R02", "selected_reviewer": "reviewer_a"},
                # Siding with the reviewer who never read it excludes it.
                {"record_id": "R05", "selected_reviewer": "reviewer_b"},
                {"record_id": "R10", "selected_reviewer": "reviewer_b"},
            ],
        )
        assert applied["resolved_count"] == 12

        expected = {
            "R01": INCLUDED,
            "R02": INCLUDED,
            "R03": EXCLUDED,
            "R04": EXCLUDED,
            "R05": EXCLUDED,
            "R06": EXCLUDED,
            "R07": EXCLUDED,
            "R08": EXCLUDED,
            "R09": EXCLUDED,
            "R10": INCLUDED,
            "R11": EXCLUDED,
            "R12": EXCLUDED,
        }
        bib = (self.test_dir / "data" / "records.bib").read_text(encoding="utf-8")
        assert "prescreen_exclusion" not in bib
        manifest = json.loads((self.test_dir / "colrev_app.json").read_text())

        audit = manifest["reconciliation_audit"][-1]
        rows = {row["record_id"]: row for row in audit["records"]}
        assert {rid: row["resolved_status"] for rid, row in rows.items()} == expected
        sources = {rid: row["exclusion_source"] for rid, row in rows.items()}
        assert sources == {
            "R01": None,
            "R02": None,
            "R03": "person",
            "R04": "person",
            "R05": "person",
            "R06": "person",
            "R07": "person",
            "R08": "person",
            "R09": "not_screened",
            "R10": None,
            "R11": "not_screened",
            "R12": "not_screened",
        }

        # Each reviewer's log, stop and rule, kept after the branches go.
        assert audit["prescreen"]["ranking"] == "asreview"
        screening = audit["screening"]
        assert set(screening) == {"reviewer_a", "reviewer_b"}
        for role, decisions in (("reviewer_a", self.ALICE), ("reviewer_b", self.BOB)):
            entry = screening[role]
            assert entry["rule"] == {"rule": "n_consecutive_irrelevant", "n": 3}
            assert entry["stop"]["stopped"] is True
            assert [line.get("record_id") for line in entry["log"][:-1]] == [
                record_id for record_id, _ in decisions
            ]
            assert entry["log"][-1] == entry["stop"]
        assert screening["reviewer_b"]["github_login"] == "bob"

        summary = manifest["managed_tasks"][-1]["reconciliation_summary"]
        assert summary["not_screened_count"] == 3

        # The records on dev carry the decisions.
        queue = self._rpc("get_prescreen_queue", decided=True, limit=100)
        decided = {r["id"]: r["decision"] for r in queue["records"]}
        assert decided == {
            rid: ("include" if status == INCLUDED else "exclude")
            for rid, status in expected.items()
        }

        # The audit CSV gains the column.
        exported = self._rpc(
            "export_reconciliation_audit", task_id=task["id"], format="csv"
        )
        reader = csv.DictReader(io.StringIO(exported["content"]))
        assert "exclusion_source" in (reader.fieldnames or [])
        csv_rows = {row["record_id"]: row for row in reader}
        assert csv_rows["R09"]["exclusion_source"] == "not_screened"
        assert csv_rows["R09"]["reviewer_a_status"] == NOT_SCREENED
        assert csv_rows["R04"]["exclusion_source"] == "person"
        assert csv_rows["R04"]["reviewer_b_status"] == NOT_SCREENED
        assert csv_rows["R01"]["exclusion_source"] == ""

    def test_a_not_screened_exclusion_can_be_revised_to_include(self):
        task = self._launch()
        self._screen(task, "reviewer_a", self.ALICE, stop=True)
        self._screen(task, "reviewer_b", self.BOB, stop=True)
        self._rpc(
            "apply_reconciliation",
            task_id=task["id"],
            resolved_by="carol",
            resolutions=[
                {"record_id": record_id, "selected_reviewer": "reviewer_a"}
                for record_id in ("R02", "R05", "R10")
            ],
        )
        method = {
            "asreview_version": prescreen_ranking.asreview_version(),
            "model": "elas_u5",
            "stopping_rule": "n_consecutive_irrelevant",
            "stopping_n": 3,
            "stopped_early": False,
        }
        report = self._rpc("get_prescreen_automation_report")
        # R03, R04, R06, R07, R08 (both excluded), R05 (siding with Bob, who
        # never read it) and R09, R11, R12 (nobody read them).
        assert report["excluded_count"] == 9
        assert report["not_screened_count"] == 3
        assert report["methods"] == [{**method, "not_screened_count": 3}]

        result = self._rpc(
            "update_prescreen_decisions",
            changes=[{"record_id": "R09", "decision": "include"}],
        )
        assert result["skipped"] == []
        assert result["updated_records"] == ["R09"]
        queue = self._rpc("get_prescreen_queue", decided=True, limit=100)
        assert {r["id"]: r["decision"] for r in queue["records"]}["R09"] == "include"

        # A person included R09: its exclusion no longer counts as automatic.
        report = self._rpc("get_prescreen_automation_report")
        assert report["excluded_count"] == 8
        assert report["not_screened_count"] == 2
        assert report["methods"] == [{**method, "not_screened_count": 2}]

    def test_a_task_reviewed_alone_finishes_after_a_stop(self):
        task = self._launch(("alice",))
        self._screen(
            task,
            "reviewer_a",
            [("R01", "include"), ("R02", "exclude"), ("R03", "exclude")],
            stop=False,
        )
        error = self._rpc_error(
            "apply_reconciliation", task_id=task["id"], resolved_by="alice"
        )
        assert "still need a decision" in error["message"]

        self._screen(task, "reviewer_a", [("R04", "exclude")], stop=True)
        preview = self._preview(task)
        items = self._by_id(preview)
        assert preview["summary"]["pending_count"] == 0
        assert preview["summary"]["auto_resolved_count"] == 12
        assert preview["summary"]["not_screened_count"] == 8
        assert self._statuses(items["R12"]) == [NOT_SCREENED]
        assert items["R12"]["auto_resolution"]["reason"] == (
            "not screened by the reviewer (ASReview stopping rule)"
        )
        assert items["R01"]["auto_resolution"]["status"] == INCLUDED

        applied = self._rpc(
            "apply_reconciliation", task_id=task["id"], resolved_by="alice"
        )
        assert applied["resolved_count"] == 12
        manifest = json.loads((self.test_dir / "colrev_app.json").read_text())
        assert manifest["managed_tasks"][-1]["state"] == "completed"
        rows = manifest["reconciliation_audit"][-1]["records"]
        assert sum(row["exclusion_source"] == "not_screened" for row in rows) == 8
