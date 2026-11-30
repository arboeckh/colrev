#!/usr/bin/env python
"""Tests for managed dual-review JSON-RPC endpoints."""
from __future__ import annotations

import os
import re
import sys
import tempfile
import types
from pathlib import Path

import git
import pytest

docker_module = types.ModuleType("docker")
docker_errors_module = types.ModuleType("docker.errors")
docker_errors_module.DockerException = Exception
docker_module.errors = docker_errors_module
sys.modules.setdefault("docker", docker_module)
sys.modules.setdefault("docker.errors", docker_errors_module)

import colrev.constants
import colrev.dataset
import colrev.loader.bib
import colrev.ops.init
import colrev.review_manager
from colrev.ui_jsonrpc.handler import JSONRPCHandler


def _request(method: str, project_id: str, base_path: Path, **params):
    handler = JSONRPCHandler()
    request = {
        "jsonrpc": "2.0",
        "method": method,
        "params": {
            "project_id": project_id,
            "base_path": str(base_path),
            **params,
        },
        "id": 1,
    }
    return handler.handle_request(request)


def _records_bib(entries: list[dict]) -> str:
    records = []
    for entry in entries:
        lines = [
            f"@article{{{entry['ID']},",
            f"   colrev_origin                 = {{{entry['origin']}}},",
            f"   colrev_status                 = {{{entry['status']}}},",
            f"   title                         = {{{entry['title']}}},",
            f"   author                        = {{{entry['author']}}},",
            f"   year                          = {{{entry['year']}}},",
            f"   journal                       = {{{entry['journal']}}},",
        ]
        if "file" in entry:
            lines.append(f"   file                          = {{{entry['file']}}},")
        if "screening_criteria" in entry:
            lines.append(
                f"   screening_criteria            = {{{entry['screening_criteria']}}},"
            )
        lines.append("}")
        records.append("\n".join(lines))
    return "\n\n".join(records) + "\n"


def _write_records(repo_path: Path, entries: list[dict]) -> None:
    records_path = repo_path / "data" / "records.bib"
    records_path.parent.mkdir(parents=True, exist_ok=True)
    records_path.write_text(_records_bib(entries), encoding="utf-8")


class TestManagedReviewJSONRPC:
    @pytest.fixture(autouse=True)
    def setup_project(self, tmp_path, mocker):
        self.base_path = tmp_path
        self.project_id = "managed_review_project"
        self.test_dir = self.base_path / self.project_id
        self.test_dir.mkdir()

        mocker.patch(
            "colrev.env.environment_manager.EnvironmentManager.get_name_mail_from_git",
            return_value=("Test User", "test@example.com"),
        )
        mocker.patch.object(
            colrev.constants.Filepaths,
            "REGISTRY_FILE",
            self.test_dir / "reg.json",
        )

        original_cwd = os.getcwd()
        os.chdir(self.test_dir)
        try:
            colrev.ops.init.Initializer(
                review_type="literature_review",
                target_path=self.test_dir,
                light=True,
            )
        finally:
            os.chdir(original_cwd)

        self.repo = git.Repo(self.test_dir)
        self.remote_dir = self.base_path / "remote.git"
        git.Repo.init(self.remote_dir, bare=True)
        self.repo.create_remote("origin", str(self.remote_dir))
        self.repo.git.checkout("-b", "dev")
        self.repo.git.push("--set-upstream", "origin", "dev")

    def _commit_records(
        self, entries: list[dict], message: str, *, no_verify: bool = False
    ) -> None:
        _write_records(self.test_dir, entries)
        self.repo.git.add("data/records.bib")
        # no_verify mirrors the app's commit path (commit_changes uses
        # skip_hooks=True); the check hook would otherwise run data.main()
        # and advance rev_included records to rev_synthesized.
        if no_verify:
            self.repo.git.commit("-m", message, "--no-verify")
        else:
            self.repo.git.commit("-m", message)
        if self.repo.active_branch.name == "dev":
            self.repo.git.push()

    def _create_local_review_branches(self, task: dict, launch_ref: str) -> None:
        for reviewer in task["reviewers"]:
            self.repo.git.branch(reviewer["branch_name"], launch_ref)

    def test_screen_launch_requires_pdf_prep_completion(self):
        self._commit_records(
            [
                {
                    "ID": "R1",
                    "origin": "import.bib/R1",
                    "status": "rev_prescreen_included",
                    "title": "Needs retrieval",
                    "author": "Doe, Jane",
                    "year": "2021",
                    "journal": "Journal A",
                },
                {
                    "ID": "R2",
                    "origin": "import.bib/R2",
                    "status": "pdf_prepared",
                    "title": "Ready",
                    "author": "Doe, John",
                    "year": "2022",
                    "journal": "Journal B",
                    "file": "data/pdfs/R2.pdf",
                },
            ],
            "Add screening records",
        )

        response = _request(
            "get_managed_review_task_readiness",
            self.project_id,
            self.base_path,
            kind="screen",
        )

        assert "error" not in response
        result = response["result"]
        assert result["ready"] is False
        assert any("Finish PDF retrieval and preparation" in issue for issue in result["issues"])

    def test_prescreen_task_reconciliation_and_export(self):
        self._commit_records(
            [
                {
                    "ID": "R1",
                    "origin": "import.bib/R1",
                    "status": "md_processed",
                    "title": "Alpha",
                    "author": "Doe, Jane",
                    "year": "2021",
                    "journal": "Journal A",
                },
                {
                    "ID": "R2",
                    "origin": "import.bib/R2",
                    "status": "md_processed",
                    "title": "Beta",
                    "author": "Doe, John",
                    "year": "2022",
                    "journal": "Journal B",
                },
            ],
            "Add prescreen records",
        )

        create_response = _request(
            "create_managed_review_task",
            self.project_id,
            self.base_path,
            kind="prescreen",
            reviewer_logins=["alice", "bob"],
            created_by="owner",
        )

        assert "error" not in create_response
        task = create_response["result"]["task"]
        launch_ref = create_response["result"]["launch_ref"]
        self._create_local_review_branches(task, launch_ref)

        self.repo.git.checkout(task["reviewers"][0]["branch_name"])
        self._commit_records(
            [
                {
                    "ID": "R1",
                    "origin": "import.bib/R1",
                    "status": "rev_prescreen_included",
                    "title": "Alpha",
                    "author": "Doe, Jane",
                    "year": "2021",
                    "journal": "Journal A",
                },
                {
                    "ID": "R2",
                    "origin": "import.bib/R2",
                    "status": "rev_prescreen_excluded",
                    "title": "Beta",
                    "author": "Doe, John",
                    "year": "2022",
                    "journal": "Journal B",
                },
            ],
            "Alice decisions",
        )

        current_task_response = _request(
            "get_current_managed_review_task",
            self.project_id,
            self.base_path,
            kind="prescreen",
        )
        assert current_task_response["result"]["task"]["id"] == task["id"]

        self.repo.git.checkout(task["reviewers"][1]["branch_name"])
        self._commit_records(
            [
                {
                    "ID": "R1",
                    "origin": "import.bib/R1",
                    "status": "rev_prescreen_included",
                    "title": "Alpha",
                    "author": "Doe, Jane",
                    "year": "2021",
                    "journal": "Journal A",
                },
                {
                    "ID": "R2",
                    "origin": "import.bib/R2",
                    "status": "rev_prescreen_included",
                    "title": "Beta",
                    "author": "Doe, John",
                    "year": "2022",
                    "journal": "Journal B",
                },
            ],
            "Bob decisions",
        )

        self.repo.git.checkout("dev")

        preview_response = _request(
            "get_reconciliation_preview",
            self.project_id,
            self.base_path,
            task_id=task["id"],
        )
        preview = preview_response["result"]
        assert preview["summary"]["auto_resolved_count"] == 1
        assert preview["summary"]["manual_conflict_count"] == 1

        apply_response = _request(
            "apply_reconciliation",
            self.project_id,
            self.base_path,
            task_id=task["id"],
            resolved_by="owner",
            resolutions=[{"record_id": "R2", "selected_reviewer": "reviewer_b"}],
        )
        assert "error" not in apply_response

        review_manager = colrev.review_manager.ReviewManager(path_str=str(self.test_dir))
        review_manager.get_prescreen_operation(notify_state_transition_operation=False)
        records = review_manager.dataset.load_records_dict()
        assert records["R1"]["colrev_status"].name == "rev_prescreen_included"
        assert records["R2"]["colrev_status"].name == "rev_prescreen_included"

        csv_export = _request(
            "export_reconciliation_audit",
            self.project_id,
            self.base_path,
            task_id=task["id"],
            format="csv",
        )
        json_export = _request(
            "export_reconciliation_audit",
            self.project_id,
            self.base_path,
            task_id=task["id"],
            format="json",
        )
        assert "record_id" in csv_export["result"]["content"]
        assert '"task_id"' in json_export["result"]["content"]

        # Reviewer branches are retired once their decisions are in dev. The
        # progress counts must survive that: they used to be recomputed from
        # the (now missing) branches and collapse to 0/N for both reviewers.
        for reviewer in task["reviewers"]:
            self.repo.git.branch("-D", reviewer["branch_name"])

        listed = _request(
            "list_managed_review_tasks",
            self.project_id,
            self.base_path,
            kind="prescreen",
        )["result"]["tasks"]
        completed = next(t for t in listed if t["id"] == task["id"])
        assert completed["state"] == "completed"
        assert completed["record_count"] == 2
        for progress in completed["reviewer_progress"]:
            assert progress["available"] is False
            assert progress["completed_count"] == 2
            assert progress["pending_count"] == 0

    def test_prescreen_task_alone_reconciles_on_the_one_reviewers_decisions(self):
        def rec(rid, status):
            return {
                "ID": rid,
                "origin": f"import.bib/{rid}",
                "status": status,
                "title": f"Title {rid}",
                "author": "Doe, Jane",
                "year": "2021",
                "journal": "Journal A",
            }

        self._commit_records(
            [rec("R1", "md_processed"), rec("R2", "md_processed")],
            "Add prescreen records",
        )

        create_response = _request(
            "create_managed_review_task",
            self.project_id,
            self.base_path,
            kind="prescreen",
            reviewer_logins=["alice"],
            created_by="alice",
        )
        assert "error" not in create_response
        task = create_response["result"]["task"]
        assert task["mode"] == "single_reviewer"
        assert [r["role"] for r in task["reviewers"]] == ["reviewer_a"]
        assert len(task["reviewer_progress"]) == 1
        self._create_local_review_branches(task, create_response["result"]["launch_ref"])

        self.repo.git.checkout(task["reviewers"][0]["branch_name"])
        self._commit_records(
            [rec("R1", "rev_prescreen_included"), rec("R2", "md_processed")],
            "Alice's first decision",
        )
        self.repo.git.checkout("dev")

        # Finishing before every record is decided says what is left, not
        # that a second reviewer must finish.
        early = _request(
            "apply_reconciliation",
            self.project_id,
            self.base_path,
            task_id=task["id"],
            resolved_by="alice",
            override_blocks=True,
        )
        assert early["error"]["data"] == "InvalidStateError", early
        assert "1 record(s) still need a decision" in early["error"]["message"]

        self.repo.git.checkout(task["reviewers"][0]["branch_name"])
        self._commit_records(
            [
                rec("R1", "rev_prescreen_included"),
                rec("R2", "rev_prescreen_excluded"),
            ],
            "Alice decisions",
        )
        self.repo.git.checkout("dev")

        preview = _request(
            "get_reconciliation_preview",
            self.project_id,
            self.base_path,
            task_id=task["id"],
        )["result"]
        assert preview["summary"]["auto_resolved_count"] == 2
        assert preview["summary"]["manual_conflict_count"] == 0
        assert preview["summary"]["pending_count"] == 0

        # What the app's Finish sends: no resolutions, blocks overridden.
        apply_response = _request(
            "apply_reconciliation",
            self.project_id,
            self.base_path,
            task_id=task["id"],
            resolutions=[],
            resolved_by="alice",
            override_blocks=True,
        )
        assert "error" not in apply_response
        assert apply_response["result"]["resolved_count"] == 2
        assert apply_response["result"]["retired_branches"] == [
            task["reviewers"][0]["branch_name"]
        ]

        review_manager = colrev.review_manager.ReviewManager(path_str=str(self.test_dir))
        review_manager.get_prescreen_operation(notify_state_transition_operation=False)
        records = review_manager.dataset.load_records_dict()
        assert records["R1"]["colrev_status"].name == "rev_prescreen_included"
        assert records["R2"]["colrev_status"].name == "rev_prescreen_excluded"

        export = _request(
            "export_reconciliation_audit",
            self.project_id,
            self.base_path,
            task_id=task["id"],
            format="csv",
        )
        assert "error" not in export
        assert "alice" in export["result"]["content"]

    def test_task_needs_one_or_two_distinct_reviewers(self):
        self._commit_records(
            [
                {
                    "ID": "R1",
                    "origin": "import.bib/R1",
                    "status": "md_processed",
                    "title": "Alpha",
                    "author": "Doe, Jane",
                    "year": "2021",
                    "journal": "Journal A",
                }
            ],
            "Add prescreen records",
        )
        for logins in ([], ["a", "b", "c"], ["a", "a"]):
            response = _request(
                "create_managed_review_task",
                self.project_id,
                self.base_path,
                kind="prescreen",
                reviewer_logins=logins,
            )
            assert "error" in response

    def test_screen_task_reconciliation_uses_criteria(self):
        criterion_response = _request(
            "add_screening_criterion",
            self.project_id,
            self.base_path,
            name="topic",
            explanation="Topic alignment",
            criterion_type="inclusion_criterion",
        )
        assert "error" not in criterion_response
        self.repo.git.push()

        self._commit_records(
            [
                {
                    "ID": "R1",
                    "origin": "import.bib/R1",
                    "status": "pdf_prepared",
                    "title": "Gamma",
                    "author": "Doe, Jane",
                    "year": "2023",
                    "journal": "Journal A",
                    "file": "data/pdfs/R1.pdf",
                },
            ],
            "Add screen-ready record",
        )

        create_response = _request(
            "create_managed_review_task",
            self.project_id,
            self.base_path,
            kind="screen",
            reviewer_logins=["alice", "bob"],
            created_by="owner",
        )
        task = create_response["result"]["task"]
        launch_ref = create_response["result"]["launch_ref"]
        self._create_local_review_branches(task, launch_ref)

        self.repo.git.checkout(task["reviewers"][0]["branch_name"])
        self._commit_records(
            [
                {
                    "ID": "R1",
                    "origin": "import.bib/R1",
                    "status": "rev_included",
                    "title": "Gamma",
                    "author": "Doe, Jane",
                    "year": "2023",
                    "journal": "Journal A",
                    "file": "data/pdfs/R1.pdf",
                    "screening_criteria": "topic=in",
                },
            ],
            "Alice screen decision",
        )

        self.repo.git.checkout(task["reviewers"][1]["branch_name"])
        self._commit_records(
            [
                {
                    "ID": "R1",
                    "origin": "import.bib/R1",
                    "status": "rev_excluded",
                    "title": "Gamma",
                    "author": "Doe, Jane",
                    "year": "2023",
                    "journal": "Journal A",
                    "file": "data/pdfs/R1.pdf",
                    "screening_criteria": "topic=out",
                },
            ],
            "Bob screen decision",
        )

        self.repo.git.checkout("dev")
        preview_response = _request(
            "get_reconciliation_preview",
            self.project_id,
            self.base_path,
            task_id=task["id"],
        )
        preview = preview_response["result"]
        assert preview["summary"]["manual_conflict_count"] == 1
        assert preview["items"][0]["reviewers"][0]["criteria_string"] == "topic=in"
        assert preview["items"][0]["reviewers"][1]["criteria_string"] == "topic=out"

        _request(
            "apply_reconciliation",
            self.project_id,
            self.base_path,
            task_id=task["id"],
            resolved_by="owner",
            resolutions=[{"record_id": "R1", "selected_reviewer": "reviewer_b"}],
        )

        review_manager = colrev.review_manager.ReviewManager(path_str=str(self.test_dir))
        review_manager.get_screen_operation(notify_state_transition_operation=False)
        records = review_manager.dataset.load_records_dict()
        assert records["R1"]["colrev_status"].name == "rev_excluded"
        assert records["R1"]["screening_criteria"] == "topic=out"

        # Same retired-branch guarantee as prescreen: progress counts are
        # snapshotted at completion, not recomputed from deleted branches.
        for reviewer in task["reviewers"]:
            self.repo.git.branch("-D", reviewer["branch_name"])

        listed = _request(
            "list_managed_review_tasks",
            self.project_id,
            self.base_path,
            kind="screen",
        )["result"]["tasks"]
        completed = next(t for t in listed if t["id"] == task["id"])
        assert completed["state"] == "completed"
        for progress in completed["reviewer_progress"]:
            assert progress["completed_count"] == completed["record_count"]
            assert progress["pending_count"] == 0

    def test_apply_reconciliation_snapshot(self):
        """Handler-level snapshot: statuses + criteria after a mixed
        reconciliation (auto include, auto exclude, manual pick) routed
        through the engine's Screen.screen write path."""
        for name, explanation in [("topic", "Topic"), ("method", "Method")]:
            resp = _request(
                "add_screening_criterion",
                self.project_id,
                self.base_path,
                name=name,
                explanation=explanation,
                criterion_type="inclusion_criterion",
            )
            assert "error" not in resp
        self.repo.git.push()

        def _rec(rid, status, criteria=None):
            entry = {
                "ID": rid,
                "origin": f"import.bib/{rid}",
                "status": status,
                "title": f"Title {rid}",
                "author": "Doe, Jane",
                "year": "2023",
                "journal": "Journal A",
                "file": f"data/pdfs/{rid}.pdf",
            }
            if criteria is not None:
                entry["screening_criteria"] = criteria
            return entry

        self._commit_records(
            [_rec(rid, "pdf_prepared") for rid in ("R1", "R2", "R3")],
            "Add screen-ready records",
        )

        create_response = _request(
            "create_managed_review_task",
            self.project_id,
            self.base_path,
            kind="screen",
            reviewer_logins=["alice", "bob"],
            created_by="owner",
        )
        task = create_response["result"]["task"]
        self._create_local_review_branches(task, create_response["result"]["launch_ref"])

        self.repo.git.checkout(task["reviewers"][0]["branch_name"])
        self._commit_records(
            [
                _rec("R1", "rev_included", "topic=in;method=in"),
                _rec("R2", "rev_excluded", "topic=out;method=in"),
                _rec("R3", "rev_included", "topic=in;method=in"),
            ],
            "Alice decisions",
            no_verify=True,
        )
        self.repo.git.checkout(task["reviewers"][1]["branch_name"])
        self._commit_records(
            [
                _rec("R1", "rev_included", "topic=in;method=in"),
                _rec("R2", "rev_excluded", "topic=out;method=in"),
                _rec("R3", "rev_excluded", "topic=in;method=out"),
            ],
            "Bob decisions",
            no_verify=True,
        )
        self.repo.git.checkout("dev")

        apply_response = _request(
            "apply_reconciliation",
            self.project_id,
            self.base_path,
            task_id=task["id"],
            resolved_by="owner",
            resolutions=[{"record_id": "R3", "selected_reviewer": "reviewer_b"}],
        )
        assert "error" not in apply_response
        assert apply_response["result"]["resolved_count"] == 3

        review_manager = colrev.review_manager.ReviewManager(path_str=str(self.test_dir))
        review_manager.get_screen_operation(notify_state_transition_operation=False)
        records = review_manager.dataset.load_records_dict()
        snapshot = {
            rid: (
                records[rid]["colrev_status"].name,
                records[rid].get("screening_criteria"),
            )
            for rid in ("R1", "R2", "R3")
        }
        assert snapshot == {
            # Auto include: criteria regenerated by the engine in settings
            # order — identical to the live decision path.
            "R1": ("rev_included", "topic=in;method=in"),
            # Auto exclude: reviewer criteria applied verbatim (normalized
            # to sorted key order by the preview extraction).
            "R2": ("rev_excluded", "method=in;topic=out"),
            # Manual pick of reviewer_b's exclusion.
            "R3": ("rev_excluded", "method=out;topic=in"),
        }

    def _prepare_screen_conflict(
        self,
        *,
        reviewer_a_criteria: str,
        reviewer_a_status: str,
        reviewer_b_criteria: str,
        reviewer_b_status: str,
        extra_criteria: list[tuple[str, str, str]] = (),
    ) -> dict:
        for name, explanation, criterion_type in [
            ("topic", "Topic alignment", "inclusion_criterion"),
            ("method", "Method acceptable", "inclusion_criterion"),
            *extra_criteria,
        ]:
            resp = _request(
                "add_screening_criterion",
                self.project_id,
                self.base_path,
                name=name,
                explanation=explanation,
                criterion_type=criterion_type,
            )
            assert "error" not in resp
        self.repo.git.push()

        self._commit_records(
            [
                {
                    "ID": "R1",
                    "origin": "import.bib/R1",
                    "status": "pdf_prepared",
                    "title": "Gamma",
                    "author": "Doe, Jane",
                    "year": "2023",
                    "journal": "Journal A",
                    "file": "data/pdfs/R1.pdf",
                },
            ],
            "Add screen-ready record",
        )

        create_response = _request(
            "create_managed_review_task",
            self.project_id,
            self.base_path,
            kind="screen",
            reviewer_logins=["alice", "bob"],
            created_by="owner",
        )
        task = create_response["result"]["task"]
        launch_ref = create_response["result"]["launch_ref"]
        self._create_local_review_branches(task, launch_ref)

        self.repo.git.checkout(task["reviewers"][0]["branch_name"])
        self._commit_records(
            [
                {
                    "ID": "R1",
                    "origin": "import.bib/R1",
                    "status": reviewer_a_status,
                    "title": "Gamma",
                    "author": "Doe, Jane",
                    "year": "2023",
                    "journal": "Journal A",
                    "file": "data/pdfs/R1.pdf",
                    "screening_criteria": reviewer_a_criteria,
                },
            ],
            "Alice screen decision",
        )
        self.repo.git.checkout(task["reviewers"][1]["branch_name"])
        self._commit_records(
            [
                {
                    "ID": "R1",
                    "origin": "import.bib/R1",
                    "status": reviewer_b_status,
                    "title": "Gamma",
                    "author": "Doe, Jane",
                    "year": "2023",
                    "journal": "Journal A",
                    "file": "data/pdfs/R1.pdf",
                    "screening_criteria": reviewer_b_criteria,
                },
            ],
            "Bob screen decision",
        )
        self.repo.git.checkout("dev")
        return task

    def test_screen_reconciliation_accepts_custom_criteria_string(self):
        task = self._prepare_screen_conflict(
            reviewer_a_criteria="topic=in;method=in",
            reviewer_a_status="rev_included",
            reviewer_b_criteria="topic=out;method=in",
            reviewer_b_status="rev_excluded",
        )

        apply_response = _request(
            "apply_reconciliation",
            self.project_id,
            self.base_path,
            task_id=task["id"],
            resolved_by="owner",
            resolutions=[
                {
                    "record_id": "R1",
                    "resolved_status": "rev_included",
                    "resolved_criteria_string": "method=in;topic=in",
                }
            ],
        )
        assert "error" not in apply_response

        review_manager = colrev.review_manager.ReviewManager(path_str=str(self.test_dir))
        review_manager.get_screen_operation(notify_state_transition_operation=False)
        records = review_manager.dataset.load_records_dict()
        assert records["R1"]["colrev_status"].name == "rev_included"
        # Inclusion criteria are generated by the engine's Screen.screen in
        # settings order (topic, method) — identical to what the live
        # per-record decision path writes on reviewer branches.
        assert records["R1"]["screening_criteria"] == "topic=in;method=in"

        audit_json = _request(
            "export_reconciliation_audit",
            self.project_id,
            self.base_path,
            task_id=task["id"],
            format="json",
        )
        assert '"resolution_type": "manual_custom"' in audit_json["result"]["content"]

    def test_screen_reconciliation_rejects_invalid_resolved_status(self):
        task = self._prepare_screen_conflict(
            reviewer_a_criteria="topic=in;method=in",
            reviewer_a_status="rev_included",
            reviewer_b_criteria="topic=in;method=out",
            reviewer_b_status="rev_excluded",
        )

        apply_response = _request(
            "apply_reconciliation",
            self.project_id,
            self.base_path,
            task_id=task["id"],
            resolved_by="owner",
            resolutions=[
                {
                    "record_id": "R1",
                    "resolved_status": "bogus_state",
                    "resolved_criteria_string": "topic=in;method=in",
                }
            ],
        )
        assert "error" in apply_response

    def test_screen_reconciliation_custom_override_flips_to_exclude(self):
        # Reviewer A included; reviewer B excluded via a different criterion.
        # Admin picks a third combination — excludes via offtopic — which
        # matches neither reviewer's submitted criteria string.
        task = self._prepare_screen_conflict(
            reviewer_a_criteria="topic=in;method=in;offtopic=in",
            reviewer_a_status="rev_included",
            reviewer_b_criteria="topic=in;method=out;offtopic=in",
            reviewer_b_status="rev_excluded",
            extra_criteria=[("offtopic", "Off-topic", "exclusion_criterion")],
        )

        apply_response = _request(
            "apply_reconciliation",
            self.project_id,
            self.base_path,
            task_id=task["id"],
            resolved_by="owner",
            resolutions=[
                {
                    "record_id": "R1",
                    "resolved_status": "rev_excluded",
                    "resolved_criteria_string": "topic=in;method=in;offtopic=out",
                }
            ],
        )
        assert "error" not in apply_response

        review_manager = colrev.review_manager.ReviewManager(path_str=str(self.test_dir))
        review_manager.get_screen_operation(notify_state_transition_operation=False)
        records = review_manager.dataset.load_records_dict()
        assert records["R1"]["colrev_status"].name == "rev_excluded"
        assert "offtopic=out" in records["R1"]["screening_criteria"]

    def test_task_queue_lists_the_tasks_records_with_current_statuses(self):
        self._commit_records(
            [
                {
                    "ID": "R1",
                    "origin": "import.bib/R1",
                    "status": "md_processed",
                    "title": "Alpha",
                    "author": "Doe, Jane",
                    "year": "2021",
                    "journal": "Journal A",
                },
                {
                    "ID": "R2",
                    "origin": "import.bib/R2",
                    "status": "md_processed",
                    "title": "Beta",
                    "author": "Doe, John",
                    "year": "2022",
                    "journal": "Journal B",
                },
            ],
            "Add prescreen records",
        )
        create_response = _request(
            "create_managed_review_task",
            self.project_id,
            self.base_path,
            kind="prescreen",
            reviewer_logins=["alice", "bob"],
            created_by="owner",
        )
        assert "error" not in create_response
        task = create_response["result"]["task"]

        queue_response = _request(
            "get_managed_review_task_queue",
            self.project_id,
            self.base_path,
            task_id=task["id"],
        )

        assert "error" not in queue_response
        queue = queue_response["result"]
        assert queue["task_id"] == task["id"]
        assert queue["kind"] == "prescreen"
        assert queue["total_count"] == 2
        by_id = {record["id"]: record for record in queue["records"]}
        assert set(by_id) == {"R1", "R2"}
        assert by_id["R1"]["status"] == "md_processed"
        assert by_id["R1"]["title"] == "Alpha"

    def test_cancel_task_aborts_it_and_frees_its_record_set(self):
        self._commit_records(
            [
                {
                    "ID": "R1",
                    "origin": "import.bib/R1",
                    "status": "md_processed",
                    "title": "Alpha",
                    "author": "Doe, Jane",
                    "year": "2021",
                    "journal": "Journal A",
                },
            ],
            "Add prescreen record",
        )
        create_response = _request(
            "create_managed_review_task",
            self.project_id,
            self.base_path,
            kind="prescreen",
            reviewer_logins=["alice", "bob"],
            created_by="owner",
        )
        assert "error" not in create_response
        task = create_response["result"]["task"]
        launch_ref = create_response["result"]["launch_ref"]
        self._create_local_review_branches(task, launch_ref)

        # While the task is active it blocks a relaunch over the same records
        # and is the current task on its reviewer branches.
        readiness = _request(
            "get_managed_review_task_readiness",
            self.project_id,
            self.base_path,
            kind="prescreen",
        )["result"]
        assert readiness["ready"] is False
        assert any(task["id"] in issue for issue in readiness["issues"])

        self.repo.git.checkout(task["reviewers"][0]["branch_name"])
        current = _request(
            "get_current_managed_review_task",
            self.project_id,
            self.base_path,
            kind="prescreen",
        )["result"]
        assert current["task"]["id"] == task["id"]
        self.repo.git.checkout("dev")

        cancel_response = _request(
            "cancel_managed_review_task",
            self.project_id,
            self.base_path,
            task_id=task["id"],
            canceled_by="owner",
        )
        assert "error" not in cancel_response
        canceled = cancel_response["result"]["task"]
        assert canceled["state"] == "aborted"
        assert canceled["canceled_at"] is not None
        # The cancellation is committed to the manifest on disk.
        self.repo.git.push()

        listed = _request(
            "list_managed_review_tasks",
            self.project_id,
            self.base_path,
            kind="prescreen",
        )["result"]["tasks"]
        assert [t["state"] for t in listed if t["id"] == task["id"]] == ["aborted"]

        # The manifest (colrev_app.json) is committed per branch: dev sees the
        # abortion immediately, while a reviewer branch keeps its launch-time
        # copy — the reviewer keeps seeing the task as current until their
        # branch syncs. Documented behavior, not a bug in this test's scope.
        self.repo.git.checkout(task["reviewers"][0]["branch_name"])
        current_after = _request(
            "get_current_managed_review_task",
            self.project_id,
            self.base_path,
            kind="prescreen",
        )["result"]
        assert current_after["task"]["id"] == task["id"]
        assert current_after["task"]["state"] == "active"
        self.repo.git.checkout("dev")

        # On dev, the record set is free for a new launch.
        readiness_after = _request(
            "get_managed_review_task_readiness",
            self.project_id,
            self.base_path,
            kind="prescreen",
        )["result"]
        assert readiness_after["ready"] is True

        # Canceling an already-aborted task is an idempotent no-op.
        again = _request(
            "cancel_managed_review_task",
            self.project_id,
            self.base_path,
            task_id=task["id"],
            canceled_by="owner",
        )
        assert "error" not in again
        assert again["result"]["task"]["state"] == "aborted"

    def _launch_prescreen_task_with_shared_branches(self) -> dict:
        """Two md_processed records, a launched task, both branches pushed."""
        self._commit_records(
            [
                {
                    "ID": "R1",
                    "origin": "import.bib/R1",
                    "status": "md_processed",
                    "title": "Alpha",
                    "author": "Doe, Jane",
                    "year": "2021",
                    "journal": "Journal A",
                },
                {
                    "ID": "R2",
                    "origin": "import.bib/R2",
                    "status": "md_processed",
                    "title": "Beta",
                    "author": "Doe, John",
                    "year": "2022",
                    "journal": "Journal B",
                },
            ],
            "Add prescreen records",
        )
        create_response = _request(
            "create_managed_review_task",
            self.project_id,
            self.base_path,
            kind="prescreen",
            reviewer_logins=["alice", "bob"],
            created_by="owner",
        )
        assert "error" not in create_response
        task = create_response["result"]["task"]
        self._create_local_review_branches(task, create_response["result"]["launch_ref"])
        for reviewer in task["reviewers"]:
            self.repo.git.push("origin", reviewer["branch_name"])
        return task

    def _decide_on_branch(self, branch_name: str, message: str) -> None:
        self.repo.git.checkout(branch_name)
        self._commit_records(
            [
                {
                    "ID": "R1",
                    "origin": "import.bib/R1",
                    "status": "rev_prescreen_included",
                    "title": "Alpha",
                    "author": "Doe, Jane",
                    "year": "2021",
                    "journal": "Journal A",
                },
                {
                    "ID": "R2",
                    "origin": "import.bib/R2",
                    "status": "rev_prescreen_excluded",
                    "title": "Beta",
                    "author": "Doe, John",
                    "year": "2022",
                    "journal": "Journal B",
                },
            ],
            message,
        )

    def _progress_by_login(self, task_id: str) -> dict:
        listed = _request(
            "list_managed_review_tasks",
            self.project_id,
            self.base_path,
            kind="prescreen",
        )["result"]["tasks"]
        task = next(t for t in listed if t["id"] == task_id)
        return {p["github_login"]: p for p in task["reviewer_progress"]}

    def test_progress_reads_the_remote_copy_when_a_local_copy_is_stale(self):
        # Bob decided and pushed from his machine. This clone still has its
        # own copy of bob's branch at the launch commit — the launcher's
        # checkout, or one an older app left behind. Preferring that copy
        # pinned bob at 0/2 however far he had got.
        task = self._launch_prescreen_task_with_shared_branches()
        bob_branch = task["reviewers"][1]["branch_name"]
        launch_commit = self.repo.commit(bob_branch).hexsha
        self._decide_on_branch(bob_branch, "Bob decisions")
        self.repo.git.push("origin", bob_branch)
        self.repo.git.checkout("dev")
        self.repo.git.branch("-f", bob_branch, launch_commit)

        progress = self._progress_by_login(task["id"])

        assert progress["bob"]["completed_count"] == 2
        assert progress["bob"]["branch_ref"] == f"origin/{bob_branch}"
        assert progress["bob"]["unpublished_count"] == 0
        assert progress["alice"]["completed_count"] == 0

    def test_progress_reports_decisions_that_were_never_pushed(self):
        # Alice saved her decisions on her branch and left it before anything
        # pushed them: her own progress (local) reads done, but nobody else
        # can see those decisions until the branch is shared.
        task = self._launch_prescreen_task_with_shared_branches()
        alice_branch = task["reviewers"][0]["branch_name"]
        self._decide_on_branch(alice_branch, "Alice decisions")
        self.repo.git.checkout("dev")

        progress = self._progress_by_login(task["id"])

        assert progress["alice"]["completed_count"] == 2
        assert progress["alice"]["branch_ref"] == alice_branch
        assert progress["alice"]["unpublished_count"] == 1
        assert progress["bob"]["unpublished_count"] == 0

        self.repo.git.push("origin", alice_branch)
        assert self._progress_by_login(task["id"])["alice"]["unpublished_count"] == 0

    def test_a_branch_without_a_remote_copy_has_nothing_to_publish(self):
        # A reviewer branch whose remote copy is gone was retired after
        # reconciliation; reporting it as unpublished would invite pushing it
        # back into existence.
        task = self._launch_prescreen_task_with_shared_branches()
        alice_branch = task["reviewers"][0]["branch_name"]
        self._decide_on_branch(alice_branch, "Alice decisions")
        self.repo.git.checkout("dev")
        self.repo.git.push("origin", "--delete", alice_branch)

        progress = self._progress_by_login(task["id"])

        assert progress["alice"]["completed_count"] == 2
        assert progress["alice"]["unpublished_count"] == 0

    def test_task_queue_for_an_unknown_task_is_an_error(self):
        response = _request(
            "get_managed_review_task_queue",
            self.project_id,
            self.base_path,
            task_id="prescreen-00000000000000",
        )
        assert "error" in response
        assert "not found" in response["error"]["message"].lower()

    # -- BOE-982: status calls, temp files, cancel branch, unmanaged decisions --

    def _launch_large_prescreen_task(self, count: int = 3000) -> dict:
        """A launched prescreen task over ``count`` records, both branches decided."""

        def entries(status: str) -> list[dict]:
            return [
                {
                    "ID": f"R{i}",
                    "origin": f"import.bib/R{i}",
                    "status": status,
                    "title": f"Title {i}",
                    "author": "Doe, Jane",
                    "year": "2021",
                    "journal": "Journal A",
                }
                for i in range(count)
            ]

        self._commit_records(entries("md_processed"), "Add many records")
        create_response = _request(
            "create_managed_review_task",
            self.project_id,
            self.base_path,
            kind="prescreen",
            reviewer_logins=["alice", "bob"],
            created_by="owner",
        )
        assert "error" not in create_response
        task = create_response["result"]["task"]
        self._create_local_review_branches(task, create_response["result"]["launch_ref"])
        for reviewer in task["reviewers"]:
            self.repo.git.checkout(reviewer["branch_name"])
            self._commit_records(entries("rev_prescreen_included"), "decisions")
        self.repo.git.checkout("dev")
        return task

    @staticmethod
    def _temp_files() -> set[str]:
        return set(os.listdir(tempfile.gettempdir()))

    def test_status_calls_parse_each_branch_once_and_leave_no_temp_files(self, mocker):
        task = self._launch_large_prescreen_task()
        parse = mocker.spy(colrev.loader.bib, "process_lines")
        files_before = self._temp_files()

        first = _request(
            "list_managed_review_tasks", self.project_id, self.base_path, kind="prescreen"
        )["result"]["tasks"]
        parses_after_first = parse.call_count
        # The two reviewer branches hold different blobs only if their content
        # differs; both are parsed at most once.
        assert 1 <= parses_after_first <= 2
        for progress in first[0]["reviewer_progress"]:
            assert progress["completed_count"] == 3000

        second = _request(
            "list_managed_review_tasks", self.project_id, self.base_path, kind="prescreen"
        )["result"]["tasks"]
        current = _request(
            "get_current_managed_review_task",
            self.project_id,
            self.base_path,
            kind="prescreen",
        )
        assert "error" not in current
        # Unchanged branches are served from the cache: no further parse.
        assert parse.call_count == parses_after_first
        assert second == first
        assert self._temp_files() - files_before == set()

        # A new commit on a branch is a new blob and is parsed again.
        self.repo.git.checkout(task["reviewers"][0]["branch_name"])
        self._commit_records(
            [
                {
                    "ID": f"R{i}",
                    "origin": f"import.bib/R{i}",
                    "status": "rev_prescreen_excluded" if i == 0 else "rev_prescreen_included",
                    "title": f"Title {i}",
                    "author": "Doe, Jane",
                    "year": "2021",
                    "journal": "Journal A",
                }
                for i in range(3000)
            ],
            "Revise one decision",
        )
        self.repo.git.checkout("dev")
        _request("list_managed_review_tasks", self.project_id, self.base_path, kind="prescreen")
        assert parse.call_count > parses_after_first

    def test_full_ref_parse_leaves_no_temp_files_and_matches_the_loader(self):
        self._launch_prescreen_task_with_shared_branches()
        review_manager = colrev.review_manager.ReviewManager(path_str=str(self.test_dir))
        from colrev.ui_jsonrpc.managed_review import ManagedReviewService

        service = ManagedReviewService(review_manager=review_manager)
        files_before = self._temp_files()
        from_ref = service._load_records_from_ref(ref="dev", kind="prescreen")
        headers = service._load_records_from_ref(ref="dev", kind="prescreen", header_only=True)
        assert self._temp_files() - files_before == set()

        review_manager.get_prescreen_operation(notify_state_transition_operation=False)
        from_disk = review_manager.dataset.load_records_dict()
        assert from_ref == from_disk
        assert set(headers) == set(from_disk)
        assert {i: r["colrev_status"] for i, r in headers.items()} == {
            i: r["colrev_status"] for i, r in from_disk.items()
        }

    def test_aborted_task_is_listed_without_parsing_its_branches(self, mocker):
        task = self._launch_prescreen_task_with_shared_branches()
        self._decide_on_branch(task["reviewers"][0]["branch_name"], "Alice decisions")
        self.repo.git.checkout("dev")
        cancel = _request(
            "cancel_managed_review_task",
            self.project_id,
            self.base_path,
            task_id=task["id"],
            canceled_by="owner",
        )
        assert "error" not in cancel

        parse = mocker.spy(colrev.loader.bib, "process_lines")
        progress = self._progress_by_login(task["id"])
        assert parse.call_count == 0
        assert progress["alice"]["completed_count"] == 2
        assert progress["bob"]["completed_count"] == 0

    def test_cancel_from_a_reviewer_branch_is_refused(self):
        task = self._launch_prescreen_task_with_shared_branches()
        self.repo.git.checkout(task["reviewers"][0]["branch_name"])
        head_before = self.repo.head.commit.hexsha

        response = _request(
            "cancel_managed_review_task",
            self.project_id,
            self.base_path,
            task_id=task["id"],
            canceled_by="alice",
        )
        assert "error" in response
        assert "dev branch" in response["error"]["message"]
        # Nothing was committed on the reviewer branch, and dev still has the
        # task active.
        assert self.repo.head.commit.hexsha == head_before
        self.repo.git.checkout("dev")
        listed = _request(
            "list_managed_review_tasks", self.project_id, self.base_path, kind="prescreen"
        )["result"]["tasks"]
        assert [t["state"] for t in listed if t["id"] == task["id"]] == ["active"]

    def test_apply_reconciliation_saves_the_records_once_and_reports_progress(
        self, mocker
    ):
        from colrev.ui_jsonrpc import framework

        task = self._launch_prescreen_task_with_shared_branches()
        for reviewer in task["reviewers"]:
            self._decide_on_branch(reviewer["branch_name"], "decisions")
        self.repo.git.checkout("dev")

        events = []
        framework.events.set_emitter(events.append)
        try:
            save = mocker.spy(colrev.dataset.Dataset, "save_records_dict")
            response = _request(
                "apply_reconciliation",
                self.project_id,
                self.base_path,
                task_id=task["id"],
                resolved_by="owner",
                resolutions=[],
            )
        finally:
            framework.events.set_emitter(None)
        assert "error" not in response, response
        assert response["result"]["resolved_count"] == 2
        assert save.call_count == 1
        reconcile_events = [
            e for e in events if (e.source or "").endswith("_reconcile")
        ]
        assert [e.current for e in reconcile_events][-1] == 2
        assert all(e.total == 2 for e in reconcile_events)

        review_manager = colrev.review_manager.ReviewManager(path_str=str(self.test_dir))
        review_manager.get_prescreen_operation(notify_state_transition_operation=False)
        records = review_manager.dataset.load_records_dict()
        assert records["R1"]["colrev_status"].name == "rev_prescreen_included"
        assert records["R2"]["colrev_status"].name == "rev_prescreen_excluded"

    def test_unmanaged_decision_on_a_covered_record_is_refused(self):
        task = self._launch_prescreen_task_with_shared_branches()

        for branch in ("dev", task["reviewers"][0]["branch_name"]):
            self.repo.git.checkout(branch)
            response = _request(
                "prescreen_record",
                self.project_id,
                self.base_path,
                record_id="R1",
                decision="include",
            )
            assert response["error"]["code"] == -32008, response
            assert task["id"] in response["error"]["message"]

        # With the task id, on a reviewer branch, the decision is accepted.
        response = _request(
            "prescreen_record",
            self.project_id,
            self.base_path,
            record_id="R1",
            decision="include",
            task_id=task["id"],
        )
        assert "error" not in response, response

    def _launch_screen_task(self) -> dict:
        """One pdf_prepared record and a launched screen task over it."""
        self._commit_records(
            [
                {
                    "ID": "R1",
                    "origin": "import.bib/R1",
                    "status": "pdf_prepared",
                    "title": "Gamma",
                    "author": "Doe, Jane",
                    "year": "2023",
                    "journal": "Journal A",
                    "file": "data/pdfs/R1.pdf",
                },
            ],
            "Add screen-ready record",
        )
        create_response = _request(
            "create_managed_review_task",
            self.project_id,
            self.base_path,
            kind="screen",
            reviewer_logins=["alice", "bob"],
            created_by="owner",
        )
        assert "error" not in create_response, create_response
        task = create_response["result"]["task"]
        self._create_local_review_branches(task, create_response["result"]["launch_ref"])
        return task

    def _status_of(self, record_id: str) -> str:
        text = (self.test_dir / "data" / "records.bib").read_text(encoding="utf-8")
        entry = text.split(f"@article{{{record_id},", 1)[1].split("\n}", 1)[0]
        match = re.search(r"colrev_status\s*=\s*\{(\w+)\}", entry)
        assert match, entry
        return match.group(1)

    def test_batch_prescreen_over_a_covered_record_is_refused(self):
        task = self._launch_prescreen_task_with_shared_branches()
        self.repo.git.checkout("dev")

        response = _request("prescreen", self.project_id, self.base_path)

        assert response["error"]["code"] == -32008, response
        assert task["id"] in response["error"]["message"]
        assert self._status_of("R1") == "md_processed"

    def test_batch_screen_over_a_covered_record_is_refused(self):
        task = self._launch_screen_task()
        self.repo.git.checkout("dev")

        response = _request("screen", self.project_id, self.base_path)

        assert response["error"]["code"] == -32008, response
        assert task["id"] in response["error"]["message"]
        assert self._status_of("R1") == "pdf_prepared"

    def test_include_all_screen_over_a_covered_record_is_refused(self):
        task = self._launch_screen_task()
        self.repo.git.checkout("dev")

        response = _request("include_all_screen", self.project_id, self.base_path)

        assert response["error"]["code"] == -32008, response
        assert task["id"] in response["error"]["message"]
        assert self._status_of("R1") == "pdf_prepared"

        # Once the task is aborted it covers nothing, and the call works.
        _request(
            "cancel_managed_review_task",
            self.project_id,
            self.base_path,
            task_id=task["id"],
            canceled_by="owner",
        )
        response = _request("include_all_screen", self.project_id, self.base_path)
        assert "error" not in response, response
        assert self._status_of("R1") == "rev_included"

    def test_update_decisions_cannot_change_a_covered_record_on_dev(self):
        # update_*_decisions only revise records that are already decided. A
        # covered record is still undecided on dev until reconciliation, so
        # these calls skip it and need no gate.
        self._launch_prescreen_task_with_shared_branches()
        self.repo.git.checkout("dev")

        response = _request(
            "update_prescreen_decisions",
            self.project_id,
            self.base_path,
            changes=[{"record_id": "R1", "decision": "include"}],
        )

        assert "error" not in response, response
        assert response["result"]["updated_records"] == []
        assert response["result"]["skipped"][0]["record_id"] == "R1"
        assert self._status_of("R1") == "md_processed"

    def test_update_screen_decisions_cannot_change_a_covered_record_on_dev(self):
        self._launch_screen_task()
        self.repo.git.checkout("dev")

        response = _request(
            "update_screen_decisions",
            self.project_id,
            self.base_path,
            changes=[{"record_id": "R1", "decision": "include"}],
        )

        assert "error" not in response, response
        assert response["result"]["updated_records"] == []
        assert self._status_of("R1") == "pdf_prepared"

    def test_decision_on_a_record_no_task_covers_is_not_refused(self):
        task = self._launch_prescreen_task_with_shared_branches()
        _request(
            "cancel_managed_review_task",
            self.project_id,
            self.base_path,
            task_id=task["id"],
            canceled_by="owner",
        )
        # An aborted task covers nothing: decisions on dev work again.
        response = _request(
            "prescreen_record",
            self.project_id,
            self.base_path,
            record_id="R1",
            decision="include",
        )
        assert "error" not in response, response
