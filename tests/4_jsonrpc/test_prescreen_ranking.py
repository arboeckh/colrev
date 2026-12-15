#!/usr/bin/env python
"""Tests for the prescreen queue ranked with ASReview (prescreen_ranking.py).

The ranking runs in a worker process (prescreen_ranker.py); these tests drive
the real worker, so they need asreview installed (scripts/agentixxx/
install-asreview.sh). They never import asreview themselves: one of them
checks that the backend process does not.
"""
from __future__ import annotations

import importlib.util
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
import colrev.review_manager
from colrev.ui_jsonrpc import prescreen_ranking
from colrev.ui_jsonrpc.handler import JSONRPCHandler

pytestmark = pytest.mark.skipif(
    importlib.util.find_spec("asreview") is None,
    reason="asreview is not installed (scripts/agentixxx/install-asreview.sh)",
)

# Two topics: records about tumours (relevant) and about software (not).
RELEVANT = {"R01", "R04", "R07", "R10"}
RECORD_IDS = [f"R{i:02d}" for i in range(1, 13)]


def _entry(record_id: str, status: str = "md_processed") -> dict:
    if record_id in RELEVANT:
        title = f"Tumour growth in cancer cells {record_id}"
        abstract = "Oncology study of tumour cells, cancer growth and chemotherapy."
    else:
        title = f"Code review in software teams {record_id}"
        abstract = "Empirical study of code review, pull requests and software tests."
    return {
        "ID": record_id,
        "status": status,
        "title": title,
        "abstract": abstract,
    }


def _records_bib(entries: list[dict]) -> str:
    out = []
    for e in entries:
        out.append(
            "\n".join(
                [
                    f"@article{{{e['ID']},",
                    f"   colrev_origin                 = {{import.bib/{e['ID']}}},",
                    f"   colrev_status                 = {{{e['status']}}},",
                    f"   title                         = {{{e['title']}}},",
                    "   author                        = {Doe, Jane},",
                    "   year                          = {2021},",
                    "   journal                       = {Journal A},",
                    f"   abstract                      = {{{e['abstract']}}},",
                    "}",
                ]
            )
        )
    return "\n\n".join(out) + "\n"


class TestPrescreenRanking:
    @pytest.fixture(autouse=True)
    def setup_project(self, tmp_path, mocker, monkeypatch):
        self.base_path = tmp_path
        self.project_id = "ranked_prescreen_project"
        self.test_dir = self.base_path / self.project_id
        self.test_dir.mkdir()
        self.cache_root = tmp_path / "app-cache"
        monkeypatch.setenv(prescreen_ranking.CACHE_DIR_ENV, str(self.cache_root))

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

        (self.test_dir / "data" / "records.bib").write_text(
            _records_bib([_entry(rid) for rid in RECORD_IDS]), encoding="utf-8"
        )
        self.repo.git.add("data/records.bib")
        self.repo.git.commit("-m", "Add prescreen records")
        self.repo.git.push()
        yield
        prescreen_ranking.WORKER.stop()

    # -- helpers ----------------------------------------------------------------

    def _rpc(self, method: str, **params) -> dict:
        response = JSONRPCHandler().handle_request(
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
        assert "error" not in response, response.get("error")
        return response["result"]

    def _launch(self, reviewers=("alice",), **params) -> dict:
        result = self._rpc(
            "create_managed_review_task",
            kind="prescreen",
            reviewer_logins=list(reviewers),
            created_by=reviewers[0],
            **params,
        )
        for reviewer in result["task"]["reviewers"]:
            self.repo.git.branch(reviewer["branch_name"], result["launch_ref"])
        return result["task"]

    def _launch_asreview(self, reviewers=("alice",), n: int = 50) -> dict:
        return self._launch(
            reviewers,
            prescreen={"ranking": "asreview", "stopping": {"n": n}},
        )

    def _queue(self, task: dict, **params) -> dict:
        return self._rpc("get_prescreen_queue", task_id=task["id"], limit=1000, **params)

    def _decide(self, task: dict, record_id: str, decision: str, **params) -> dict:
        return self._rpc(
            "prescreen_record",
            task_id=task["id"],
            record_id=record_id,
            decision=decision,
            **params,
        )

    def _log(self, task: dict, login: str = "alice") -> list[dict]:
        return prescreen_ranking.read_log(
            project_path=self.test_dir, task_id=task["id"], login=login
        )

    def _review_manager(self) -> colrev.review_manager.ReviewManager:
        return colrev.review_manager.ReviewManager(path_str=str(self.test_dir))

    # -- the task ---------------------------------------------------------------

    def test_launch_freezes_the_ranking_and_saves_it_as_the_default(self):
        readiness = self._rpc("get_managed_review_task_readiness", kind="prescreen")
        assert readiness["prescreen_settings"]["ranking"] == "dataset_order"

        task = self._launch_asreview(("alice", "bob"), n=20)

        settings = task["prescreen"]
        assert settings["ranking"] == "asreview"
        assert settings["model"] == "elas_u5"
        assert settings["stopping"] == {"rule": "n_consecutive_irrelevant", "n": 20}
        assert settings["asreview_version"]
        assert set(settings["seeds"]) == {"reviewer_a", "reviewer_b"}

        manifest = json.loads((self.test_dir / "colrev_app.json").read_text())
        assert manifest["app_settings"]["prescreen"] == {
            "ranking": "asreview",
            "model": "elas_u5",
            "stopping": {"rule": "n_consecutive_irrelevant", "n": 20},
        }
        readiness = self._rpc("get_managed_review_task_readiness", kind="prescreen")
        assert readiness["prescreen_settings"]["ranking"] == "asreview"

        # The features were built at launch, into the cache, not the project.
        key = prescreen_ranking.feature_key(
            task_id=task["id"], base_commit=task["base_commit"], model="elas_u5"
        )
        cache = prescreen_ranking.cache_dir()
        assert (cache / f"{key}.npz").is_file()
        assert json.loads((cache / f"{key}.ids.json").read_text()) == task["record_ids"]

    def test_a_launch_without_settings_takes_the_project_default(self):
        manifest_path = self.test_dir / "colrev_app.json"
        manifest = {
            "version": 1,
            "app_settings": {"prescreen": {"ranking": "asreview"}},
            "managed_tasks": [],
            "reconciliation_audit": [],
        }
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        self.repo.git.add("colrev_app.json")
        self.repo.git.commit("-m", "Default to ASReview")
        self.repo.git.push()

        task = self._launch()
        assert task["prescreen"]["ranking"] == "asreview"
        assert task["prescreen"]["stopping"]["n"] == 50

    # -- the queue --------------------------------------------------------------

    def test_dataset_order_task_queue_and_decisions_are_unchanged(self):
        task = self._launch()
        assert task["prescreen"]["ranking"] == "dataset_order"
        self.repo.git.checkout(task["reviewers"][0]["branch_name"])

        queue = self._queue(task)
        assert queue["ranking"] is None
        assert [r["id"] for r in queue["records"]] == RECORD_IDS
        assert all(r["rank"] is None for r in queue["records"])

        self._decide(task, "R02", "exclude")
        assert not (self.test_dir / "data" / "prescreen").exists()

    def test_random_phase_then_ranked_by_the_model(self):
        task = self._launch_asreview(n=3)
        self.repo.git.checkout(task["reviewers"][0]["branch_name"])

        queue = self._queue(task)
        state = queue["ranking"]
        assert state["method"] == "asreview"
        assert state["phase"] == "random"
        assert state["stopping"] == {
            "rule": "n_consecutive_irrelevant",
            "n": 3,
            "consecutive_irrelevant": 0,
            "fired": False,
        }
        random_order = [r["id"] for r in queue["records"]]
        assert sorted(random_order) == RECORD_IDS
        assert [r["rank"] for r in queue["records"]] == list(range(1, 13))
        # The reviewer's seed fixes the random order.
        assert [r["id"] for r in self._queue(task)["records"]] == random_order

        self._decide(task, "R01", "include", rank=4)
        self._decide(task, "R02", "exclude")
        queue = self._queue(task)
        assert queue["ranking"]["phase"] == "active"
        assert queue["ranking"]["relevant_count"] == 1
        assert queue["ranking"]["irrelevant_count"] == 1
        assert queue["ranking"]["stopping"]["consecutive_irrelevant"] == 1
        ranked = [r["id"] for r in queue["records"]]
        assert set(ranked[:3]) == RELEVANT - {"R01"}
        assert len(ranked) == 10

        # The whole round: decided in decision order, then the ranked rest.
        whole = self._queue(task, include_decided=True)
        assert [r["id"] for r in whole["records"]] == ["R01", "R02"] + ranked
        assert [r["decision"] for r in whole["records"][:2]] == ["include", "exclude"]
        decided = self._queue(task, decided=True)
        assert [r["id"] for r in decided["records"]] == ["R01", "R02"]

        for record_id in ranked[-3:]:
            self._decide(task, record_id, "exclude")
        stopping = self._queue(task)["ranking"]["stopping"]
        assert stopping["consecutive_irrelevant"] == 4
        assert stopping["fired"] is True

    def test_ranking_is_deterministic_for_a_seed_and_labels(self):
        task = self._launch_asreview()
        self.repo.git.checkout(task["reviewers"][0]["branch_name"])
        self._decide(task, "R01", "include")
        self._decide(task, "R02", "exclude")
        self._decide(task, "R03", "exclude")

        first = [r["id"] for r in self._queue(task)["records"]]
        assert [r["id"] for r in self._queue(task)["records"]] == first
        # A fresh worker, reading the features from the disk cache, agrees.
        prescreen_ranking.WORKER.stop()
        assert [r["id"] for r in self._queue(task)["records"]] == first

    def test_a_dead_worker_is_restarted(self):
        task = self._launch_asreview()
        self.repo.git.checkout(task["reviewers"][0]["branch_name"])
        self._decide(task, "R01", "include")
        self._decide(task, "R02", "exclude")
        before = self._queue(task)["records"]
        starts = prescreen_ranking.WORKER.starts

        os.kill(prescreen_ranking.WORKER.pid(), 9)
        prescreen_ranking.WORKER._proc.wait()  # pylint: disable=protected-access

        assert self._queue(task)["records"] == before
        assert prescreen_ranking.WORKER.starts == starts + 1

    # -- the feature cache ------------------------------------------------------

    def test_feature_cache_is_hit_and_rebuilt_for_another_base_commit(self):
        task = self._launch_asreview()
        manifest = json.loads((self.test_dir / "colrev_app.json").read_text())
        stored = manifest["managed_tasks"][0]
        review_manager = self._review_manager()

        built = []

        def ensure(task_dict):
            return prescreen_ranking.ensure_features(
                review_manager=review_manager,
                task=task_dict,
                on_progress=lambda current, total, message: built.append(message),
            )

        # Built at launch: held by the worker, and on disk for a new worker.
        assert ensure(stored) is False
        prescreen_ranking.WORKER.stop()
        assert ensure(stored) is False
        assert built == []

        # The commit before the base (HEAD is the launch, HEAD~1 the base),
        # whose records.bib is still empty: no text at all builds too.
        assert self.repo.git.rev_parse("HEAD~1") == stored["base_commit"]
        other = {**stored, "base_commit": self.repo.git.rev_parse("HEAD~2")}
        assert ensure(other) is True
        assert len(built) == 2
        assert len(list(prescreen_ranking.cache_dir().glob("*.npz"))) == 2
        # Back to the first: still cached.
        assert ensure(stored) is False
        assert stored["id"] == task["id"]

    # -- the screening log ------------------------------------------------------

    def test_log_is_written_on_the_reviewer_branch_and_revisions_append(self):
        task = self._launch_asreview(("alice", "bob"))
        branch = task["reviewers"][0]["branch_name"]
        self.repo.git.checkout(branch)
        log_file = f"data/prescreen/{task['id']}/alice.jsonl"

        queue = self._queue(task)
        top = queue["records"][0]["id"]
        self._decide(task, top, "include")  # no rank given: the one served
        self._decide(task, "R02" if top != "R02" else "R03", "exclude", rank=7)

        log = self._log(task)
        assert [entry["record_id"] for entry in log][0] == top
        assert [entry["label"] for entry in log] == [1, 0]
        assert [entry["rank"] for entry in log] == [1, 7]
        assert [entry["phase"] for entry in log] == ["random", "random"]
        assert all(entry["at"] for entry in log)
        # Staged with the decision, next to records.bib.
        staged = self.repo.git.diff("--cached", "--name-only").splitlines()
        assert log_file in staged and "data/records.bib" in staged

        # A revised decision appends a line; the last one per record wins.
        self._rpc(
            "update_prescreen_decisions",
            changes=[{"record_id": top, "decision": "exclude"}],
        )
        log = self._log(task)
        assert len(log) == 3
        assert log[-1]["record_id"] == top and log[-1]["label"] == 0
        assert log[-1]["phase"] == "random"
        # The repeated click the optimistic flush may send adds nothing.
        self._decide(task, top, "exclude")
        assert len(self._log(task)) == 3

        # Committed with the reviewer's save, on their branch only.
        self._rpc("commit_changes", message="Prescreen decisions")
        assert not self.repo.is_dirty(untracked_files=True)
        tree = self.repo.commit(branch).tree
        assert (tree / log_file).data_stream.read().decode().count("\n") == 3
        self.repo.git.checkout("dev")
        assert not (self.test_dir / log_file).exists()

        # The other reviewer has a log of their own.
        self.repo.git.checkout(task["reviewers"][1]["branch_name"])
        self._decide(task, "R05", "exclude")
        assert len(self._log(task, login="bob")) == 1
        assert self._log(task) == []

    def test_decisions_after_a_save_keep_working(self):
        task = self._launch_asreview()
        self.repo.git.checkout(task["reviewers"][0]["branch_name"])
        self._decide(task, "R01", "include")
        self._rpc("commit_changes", message="Save")
        # The log is now tracked; appending to it again must not trip the
        # engine's clean-repo precondition.
        self._decide(task, "R02", "exclude")
        self._decide(task, "R03", "exclude")
        assert [e["record_id"] for e in self._log(task)] == ["R01", "R02", "R03"]
        assert self._queue(task)["ranking"]["phase"] == "active"

    def test_a_branch_with_a_screening_log_reconciles_as_before(self):
        task = self._launch_asreview()
        self.repo.git.checkout(task["reviewers"][0]["branch_name"])
        for record_id in RECORD_IDS:
            self._decide(
                task, record_id, "include" if record_id in RELEVANT else "exclude"
            )
        self._rpc("commit_changes", message="Alice decisions")
        self.repo.git.checkout("dev")

        preview = self._rpc("get_reconciliation_preview", task_id=task["id"])
        assert preview["summary"]["auto_resolved_count"] == len(RECORD_IDS)
        applied = self._rpc(
            "apply_reconciliation",
            task_id=task["id"],
            resolved_by="alice",
            override_blocks=True,
        )
        assert applied["resolved_count"] == len(RECORD_IDS)

    # -- isolation from asreview ------------------------------------------------

    def test_backend_never_imports_asreview_nor_writes_its_cache_in_the_project(self):
        task = self._launch_asreview()
        self.repo.git.checkout(task["reviewers"][0]["branch_name"])
        self._queue(task)
        self._decide(task, "R01", "include")
        self._decide(task, "R02", "exclude")
        self._queue(task)
        self._queue(task, include_decided=True)

        imported = [
            name
            for name in sys.modules
            # colrev imports requests_cache itself; asreview's import is what
            # would install it process-wide, through synergy_dataset.
            if name.split(".")[0] in {"asreview", "synergy_dataset"}
        ]
        assert imported == []
        assert list(self.test_dir.rglob("synergy_cache.sqlite")) == []
        # The worker ran from its cache directory, where the file belongs.
        assert (prescreen_ranking.cache_dir() / "synergy_cache.sqlite").is_file()
