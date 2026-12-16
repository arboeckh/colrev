#!/usr/bin/env python3
"""Managed dual-review workflows for the Electron app.

App-layer code: orchestrates reviewer branches, reconciliation, and the
audit manifest. Every record state transition is written through the
engine's own operations (``Prescreen.prescreen`` / ``Screen.screen``);
this module owns only classification, block-overrides, the manifest audit
trail, and the final commit.
"""
from __future__ import annotations

import csv
import io
import json
import re
import threading
from collections import OrderedDict
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from typing import Dict
from typing import List
from typing import Optional

import colrev.loader.bib
import colrev.record.record
import colrev.review_manager
from colrev.ui_jsonrpc import prescreen_ranking
from colrev.ui_jsonrpc.errors import InvalidStateError
from colrev.constants import Fields
from colrev.constants import OperationsType
from colrev.constants import RecordState
from colrev.process.model import ProcessModel


APP_MANIFEST_FILENAME = Path("colrev_app.json")

SUPPORTED_KINDS = {"prescreen", "screen"}
OPERATION_TYPE_BY_KIND = {
    "prescreen": OperationsType.prescreen,
    "screen": OperationsType.screen,
}


def _transition_states(kind: str, key: str) -> set[RecordState]:
    return {
        transition[key]  # type: ignore[misc]
        for transition in ProcessModel.transitions
        if transition["trigger"] == OPERATION_TYPE_BY_KIND[kind]
    }


# Derived from the engine's ProcessModel so the wrapper never maintains its
# own copy of the state machine. Both kinds have exactly one source state;
# the unpacking fails loudly if the engine's model ever changes that.
ELIGIBLE_STATE_BY_KIND: Dict[str, RecordState] = {}
for _kind in SUPPORTED_KINDS:
    (_source_state,) = _transition_states(_kind, "source")
    ELIGIBLE_STATE_BY_KIND[_kind] = _source_state
FINAL_STATE_NAMES_BY_KIND = {
    kind: {state.name for state in _transition_states(kind, "dest")}
    for kind in SUPPORTED_KINDS
}
INCLUSION_STATE_NAMES = {
    RecordState.rev_prescreen_included.name,
    RecordState.rev_included.name,
}
# A task is in flight until reconciliation is applied (or it is aborted).
# There is no separate "reconciling" state: applying a reconciliation is a
# single RPC, so an intermediate state would only ever be observable if that
# RPC failed halfway — leaving the task wedged in a state nothing clears.
TASK_STATES_ACTIVE = {"active"}
REVIEWER_ROLES = ("reviewer_a", "reviewer_b")

# A reviewer of an ASReview-ranked prescreen who stopped (``stop_prescreen``)
# never read the records left in their queue. In the reconciliation preview
# such a record carries this pseudo-status for that reviewer instead of the
# eligible state, and counts as an exclusion nobody made (§6.8).
NOT_SCREENED = "not_screened"
NOT_SCREENED_REASONS = {
    1: "not screened by the reviewer (ASReview stopping rule)",
    2: "not screened by either reviewer (ASReview stopping rule)",
}
# Where a resolved exclusion came from (the audit's ``exclusion_source``).
EXCLUSION_BY_PERSON = "person"
EXCLUSION_NOT_SCREENED = NOT_SCREENED


class _StringBibLoader(colrev.loader.bib.BIBLoader):
    """BibTeX loader over a string, so no temporary copy of the file exists.

    ``colrev.loader.load_utils.loads`` writes its input to a
    ``NamedTemporaryFile(delete=False)`` that nothing removes, which leaked a
    copy of ``records.bib`` on every parse of a git ref. This parses the same
    way (``process_lines`` plus the base loader's id/entry-type/field checks)
    from memory instead.
    """

    def __init__(self, *, load_string: str, logger: Any) -> None:
        super().__init__(filename=Path("records.bib"), logger=logger)
        self._load_string = load_string

    def load_records_list(  # type: ignore[override]
        self, header_only: bool = False
    ) -> list[Dict[str, Any]]:
        records_list = colrev.loader.bib.process_lines(
            io.StringIO(self._load_string), header_only=header_only
        )
        records_list.sort(key=lambda record: record[Fields.ID])
        return records_list


# Reviewer progress only needs each record's status. The content of a git
# blob never changes, so the statuses parsed from one are cached by blob sha
# (a reviewer branch that has not moved costs nothing on the next call, and
# neither does a second branch with identical content). Module-level because
# the service is built per request.
_STATUS_CACHE_SIZE = 32
_status_cache: "OrderedDict[str, Dict[str, str]]" = OrderedDict()
_status_cache_lock = threading.Lock()


def prescreen_automation_report(
    *, audits: List[Dict[str, Any]], record_statuses: Dict[str, str]
) -> Dict[str, Any]:
    """How many prescreen exclusions nobody made (PRISMA "automation tools").

    A record counts when the latest prescreen reconciliation that resolved it
    excluded it as "not screened" (the reviewers stopped under ASReview's
    stopping rule before reading it, ``exclusion_source``) and it is still
    excluded at prescreen: a record a person later included no longer counts.
    ``record_statuses`` maps record id to its current status name.

    ``excluded_count`` is every record excluded at prescreen now, whoever
    excluded it, so the rest (``excluded_count - not_screened_count``) came
    from a decision. The methods name what ranked and stopped each round
    whose exclusions count, with that round's share, and whether a reviewer
    of the round stopped before the stopping rule fired (``stopped_early``).
    """

    # The latest prescreen audit row of each record, with its round's
    # ranking settings. Audits written before ``exclusion_source`` existed
    # lack the key: no exclusion of theirs is "not screened".
    latest: Dict[str, tuple[Optional[str], Dict[str, Any]]] = {}
    for entry in audits:
        if entry.get("kind") != "prescreen":
            continue
        settings = dict(entry.get("prescreen") or {})
        settings["stopped_early"] = any(
            screening.get("stop") is not None
            and not prescreen_ranking.stop_fired_rule(screening["stop"])
            for screening in (entry.get("screening") or {}).values()
        )
        for row in entry.get("records", []):
            latest[row["record_id"]] = (row.get("exclusion_source"), settings)

    excluded = RecordState.rev_prescreen_excluded.name
    methods: Dict[tuple, Dict[str, Any]] = {}
    not_screened_count = 0
    for record_id, (source, settings) in latest.items():
        if source != EXCLUSION_NOT_SCREENED:
            continue
        if record_statuses.get(record_id) != excluded:
            continue
        not_screened_count += 1
        stopping = settings.get("stopping") or {}
        method = {
            "asreview_version": settings.get("asreview_version"),
            "model": settings.get("model"),
            "stopping_rule": stopping.get("rule"),
            "stopping_n": stopping.get("n"),
            "stopped_early": settings["stopped_early"],
        }
        key = tuple(method.values())
        methods.setdefault(key, {**method, "not_screened_count": 0})
        methods[key]["not_screened_count"] += 1

    return {
        "excluded_count": sum(
            1 for status in record_statuses.values() if status == excluded
        ),
        "not_screened_count": not_screened_count,
        "methods": list(methods.values()),
    }


@dataclass
class BranchDecision:
    """A reviewer decision for a record."""

    status: str
    criteria_string: str
    criteria: Dict[str, str]


class ManagedReviewService:
    """Managed dual-review workflow helper."""

    def __init__(self, *, review_manager: colrev.review_manager.ReviewManager) -> None:
        self.review_manager = review_manager

    def _manifest_path(self) -> Path:
        # App-owned file; deliberately not part of the engine's PathManager.
        return self.review_manager.path / APP_MANIFEST_FILENAME

    @staticmethod
    def _now() -> str:
        return datetime.now(timezone.utc).isoformat()

    @staticmethod
    def _default_manifest() -> Dict[str, Any]:
        return {
            "version": 1,
            "app_settings": {},
            "managed_tasks": [],
            "reconciliation_audit": [],
        }

    def load_manifest(self) -> Dict[str, Any]:
        """Load the managed-review manifest from disk."""

        manifest_path = self._manifest_path()
        if not manifest_path.is_file():
            return self._default_manifest()

        with open(manifest_path, encoding="utf-8") as file:
            manifest = json.load(file)

        for key, default in self._default_manifest().items():
            manifest.setdefault(key, deepcopy(default))
        return manifest

    def save_manifest(self, *, manifest: Dict[str, Any], add_to_git: bool = True) -> None:
        """Persist the managed-review manifest."""

        manifest_path = self._manifest_path()
        with open(manifest_path, "w", encoding="utf-8", newline="\n") as file:
            json.dump(manifest, file, indent=2, sort_keys=True)
            file.write("\n")

        if add_to_git:
            self.review_manager.dataset.git_repo.add_changes(APP_MANIFEST_FILENAME)

    @staticmethod
    def _normalize_status(status: Any) -> str:
        if hasattr(status, "name"):
            return status.name
        status_str = str(status)
        if status_str.startswith("RecordState."):
            return status_str.split(".", maxsplit=1)[1]
        return status_str

    @staticmethod
    def _sanitize_login(login: str) -> str:
        sanitized = re.sub(r"[^a-zA-Z0-9._-]+", "-", login.strip().lower())
        return sanitized.strip("-") or "reviewer"

    def _get_current_branch(self) -> str:
        git_repo = self.review_manager.dataset.git_repo.repo
        try:
            return git_repo.active_branch.name
        except TypeError:
            return str(git_repo.head.commit)[:8]

    def _require_dev_branch(self, *, action: str) -> None:
        if self._get_current_branch() != "dev":
            raise InvalidStateError(f"{action} must be run from the dev branch.")

    def _get_branch_tracking(self) -> Dict[str, Any]:
        git_repo = self.review_manager.dataset.git_repo.repo
        branch = self._get_current_branch()
        tracking_branch = None
        ahead = 0
        behind = 0

        try:
            active_branch = git_repo.active_branch
            tracking_branch = active_branch.tracking_branch()
            if tracking_branch is not None:
                ahead = len(list(git_repo.iter_commits(f"{tracking_branch}..{branch}")))
                behind = len(list(git_repo.iter_commits(f"{branch}..{tracking_branch}")))
        except Exception:
            tracking_branch = None

        return {
            "has_remote": bool(git_repo.remotes),
            "tracking_branch": str(tracking_branch) if tracking_branch else None,
            "ahead": ahead,
            "behind": behind,
        }

    def _notify_for_kind(self, *, kind: str) -> None:
        if kind == "prescreen":
            self.review_manager.get_prescreen_operation(
                notify_state_transition_operation=False
            )
            return
        if kind == "screen":
            self.review_manager.get_screen_operation(
                notify_state_transition_operation=False
            )
            return
        raise ValueError(f"Unsupported managed review kind: {kind}")

    def _decision_operation(self, *, kind: str) -> Any:
        """Engine operation whose write path applies reconciliation decisions.

        Constructed with ``notify_state_transition_operation=False``:
        reconciliation has its own gate (dev branch, blocked/pending checks)
        and the operation is used purely as the engine's write path — the
        same ``prescreen()`` / ``screen()`` methods the live per-record
        decision RPCs call.
        """
        if kind == "prescreen":
            return self.review_manager.get_prescreen_operation(
                notify_state_transition_operation=False
            )
        if kind == "screen":
            return self.review_manager.get_screen_operation(
                notify_state_transition_operation=False
            )
        raise ValueError(f"Unsupported managed review kind: {kind}")

    def _ref_blob(self, *, ref: str) -> Any:
        git_repo = self.review_manager.dataset.git_repo.repo
        commit = git_repo.commit(ref)
        return commit.tree / self.review_manager.paths.RECORDS_FILE_GIT

    def _parse_ref_blob(
        self, *, blob: Any, header_only: bool
    ) -> Dict[str, Dict[str, Any]]:
        load_string = blob.data_stream.read().decode("utf-8")
        loader = _StringBibLoader(
            load_string=load_string, logger=self.review_manager.logger
        )
        if header_only:
            return {
                str(record[Fields.ID]): record
                for record in loader.load_records_list(header_only=True)
            }
        return loader.load()

    def _load_records_from_ref(
        self, *, ref: Optional[str], kind: str, header_only: bool = False
    ) -> Dict[str, Dict[str, Any]]:
        if ref is None:
            self._notify_for_kind(kind=kind)
            records = self.review_manager.dataset.load_records_dict(header_only=header_only)
            return records or {}

        return self._parse_ref_blob(
            blob=self._ref_blob(ref=ref), header_only=header_only
        )

    def _statuses_at_ref(self, *, ref: str) -> Dict[str, str]:
        """Record id -> status name at a git ref, cached per records.bib blob."""

        blob = self._ref_blob(ref=ref)
        key = blob.hexsha
        with _status_cache_lock:
            cached = _status_cache.get(key)
            if cached is not None:
                _status_cache.move_to_end(key)
                return cached

        records = self._parse_ref_blob(blob=blob, header_only=True)
        statuses = {
            record_id: self._normalize_status(record.get(Fields.STATUS, ""))
            for record_id, record in records.items()
        }
        with _status_cache_lock:
            _status_cache[key] = statuses
            _status_cache.move_to_end(key)
            while len(_status_cache) > _STATUS_CACHE_SIZE:
                _status_cache.popitem(last=False)
        return statuses

    def _local_and_remote_refs(
        self, *, branch_name: str
    ) -> tuple[Optional[str], Optional[str]]:
        git_repo = self.review_manager.dataset.git_repo.repo
        local_ref = (
            branch_name
            if branch_name in {branch.name for branch in git_repo.heads}
            else None
        )
        remote_ref = next(
            (
                ref.name
                for remote in git_repo.remotes
                for ref in remote.refs
                if ref.remote_head == branch_name
            ),
            None,
        )
        return local_ref, remote_ref

    def _branch_ref(self, *, branch_name: str) -> Optional[str]:
        """The copy of a reviewer branch that holds the most decisions.

        A reviewer's own branch is freshest locally (it may hold decisions
        not pushed yet). A local copy of someone else's branch is only ever
        stale — the launcher's checkout, or one left behind by an older app —
        and preferring it pinned that reviewer at 0 however far they had got
        on the remote. So the remote copy wins whenever it is strictly ahead.
        """
        local_ref, remote_ref = self._local_and_remote_refs(branch_name=branch_name)
        if local_ref is None or remote_ref is None:
            return local_ref or remote_ref

        git_repo = self.review_manager.dataset.git_repo.repo
        if git_repo.commit(local_ref) != git_repo.commit(remote_ref) and git_repo.is_ancestor(
            local_ref, remote_ref
        ):
            return remote_ref
        return local_ref

    def _unpublished_commit_count(self, *, branch_name: str) -> int:
        """Commits on the local reviewer branch that its remote copy lacks.

        Reconciliation on another machine — and the co-reviewer's progress —
        can only see decisions once they are pushed. A branch with no remote
        copy counts as nothing to publish: it was retired after reconciliation
        (or never shared), and pushing it would resurrect it.
        """
        local_ref, remote_ref = self._local_and_remote_refs(branch_name=branch_name)
        if local_ref is None or remote_ref is None:
            return 0
        git_repo = self.review_manager.dataset.git_repo.repo
        return sum(1 for _ in git_repo.iter_commits(f"{remote_ref}..{local_ref}"))

    def _find_task(self, *, manifest: Dict[str, Any], task_id: str) -> Dict[str, Any]:
        for task in manifest["managed_tasks"]:
            if task["id"] == task_id:
                return task
        raise ValueError(f"Managed review task '{task_id}' not found")

    def _eligible_ids(self, *, kind: str, records: Dict[str, Dict[str, Any]]) -> list[str]:
        eligible_state = ELIGIBLE_STATE_BY_KIND[kind]
        return sorted(
            record_id
            for record_id, record in records.items()
            if record.get(Fields.STATUS) == eligible_state
        )

    def _overlapping_task(
        self, *, manifest: Dict[str, Any], kind: str, record_ids: list[str]
    ) -> Optional[Dict[str, Any]]:
        record_id_set = set(record_ids)
        for task in manifest["managed_tasks"]:
            if task["kind"] != kind or task["state"] not in TASK_STATES_ACTIVE:
                continue
            if set(task["record_ids"]) & record_id_set:
                return task
        return None

    @staticmethod
    def _parse_criteria(criteria_string: str) -> Dict[str, str]:
        criteria: Dict[str, str] = {}
        if not criteria_string:
            return criteria
        for item in criteria_string.split(";"):
            if "=" not in item:
                continue
            key, value = item.split("=", maxsplit=1)
            criteria[key] = value
        return criteria

    @staticmethod
    def _format_criteria(criteria: Dict[str, str]) -> str:
        return ";".join(f"{key}={criteria[key]}" for key in sorted(criteria.keys()))

    def _extract_decision(self, *, kind: str, record: Dict[str, Any]) -> BranchDecision:
        status = self._normalize_status(record.get(Fields.STATUS, ""))
        if kind == "prescreen":
            return BranchDecision(status=status, criteria_string="", criteria={})

        criteria_string = self._format_criteria(
            self._parse_criteria(str(record.get(Fields.SCREENING_CRITERIA, "")))
        )
        return BranchDecision(
            status=status,
            criteria_string=criteria_string,
            criteria=self._parse_criteria(criteria_string),
        )

    def _strip_task_fields(self, *, kind: str, record: Dict[str, Any]) -> Dict[str, Any]:
        stripped = deepcopy(record)
        stripped.pop(Fields.STATUS, None)
        stripped.pop(Fields.MD_PROV, None)
        stripped.pop(Fields.D_PROV, None)
        if kind == "screen":
            stripped.pop(Fields.SCREENING_CRITERIA, None)
        return stripped

    def _task_record_summary(self, *, record: Dict[str, Any]) -> Dict[str, str]:
        return {
            "id": record.get(Fields.ID, ""),
            "title": record.get(Fields.TITLE, ""),
            "author": record.get(Fields.AUTHOR, ""),
            "year": record.get(Fields.YEAR, ""),
        }

    def get_task_readiness(self, *, kind: str) -> Dict[str, Any]:
        """Check whether a managed dual-review task can be launched."""

        if kind not in SUPPORTED_KINDS:
            raise ValueError(f"Unsupported managed review kind: {kind}")

        git_repo = self.review_manager.dataset.git_repo.repo
        manifest = self.load_manifest()
        current_records = self._load_records_from_ref(
            ref=None, kind=kind, header_only=True
        )
        eligible_ids = self._eligible_ids(kind=kind, records=current_records)
        current_branch = self._get_current_branch()
        tracking = self._get_branch_tracking()

        issues: list[str] = []
        if current_branch != "dev":
            issues.append("Managed review launch is only available from the dev branch.")
        if git_repo.is_dirty(untracked_files=True):
            issues.append("Repository must be clean before launching a managed review.")
        if git_repo.index.unmerged_blobs():
            issues.append("Resolve or abort the current merge before launching a managed review.")
        if not tracking["has_remote"]:
            issues.append("A remote repository is required before launching a managed review.")
        elif tracking["tracking_branch"] is None:
            issues.append("The current branch must track a remote branch before launch.")
        elif tracking["ahead"] or tracking["behind"]:
            issues.append("The dev branch must be fully synced with the remote before launch.")
        if not eligible_ids:
            issues.append(
                f"No records are ready for managed {kind} review."
            )
        if kind == "screen":
            blocking_states = {
                RecordState.rev_prescreen_included,
                RecordState.pdf_needs_manual_retrieval,
                RecordState.pdf_imported,
                RecordState.pdf_needs_manual_preparation,
            }
            incomplete_pdf_records = [
                record_id
                for record_id, record in current_records.items()
                if record.get(Fields.STATUS) in blocking_states
            ]
            if incomplete_pdf_records:
                issues.append(
                    "Finish PDF retrieval and preparation before launching managed screen review."
                )
        overlapping_task = self._overlapping_task(
            manifest=manifest, kind=kind, record_ids=eligible_ids
        )
        if overlapping_task is not None:
            issues.append(
                f"Task {overlapping_task['id']} already covers part of this record set."
            )

        return {
            "success": True,
            "kind": kind,
            "current_branch": current_branch,
            "eligible_state": ELIGIBLE_STATE_BY_KIND[kind].name,
            "eligible_record_ids": eligible_ids,
            "eligible_count": len(eligible_ids),
            "issues": issues,
            "ready": len(issues) == 0,
            "tracking": tracking,
            # The project's default for how a prescreen task orders its queue.
            "prescreen_settings": (
                self._prescreen_default(manifest=manifest)
                if kind == "prescreen"
                else None
            ),
        }

    @staticmethod
    def _prescreen_default(*, manifest: Dict[str, Any]) -> Dict[str, Any]:
        return prescreen_ranking.normalize_settings(
            manifest.get("app_settings", {}).get("prescreen")
        )

    def _count_reviewer_decisions(
        self, *, task: Dict[str, Any], branch_ref: str
    ) -> int:
        """Records in the task this reviewer has moved out of the eligible state."""

        eligible_state = task["eligible_state"]
        statuses = self._statuses_at_ref(ref=branch_ref)
        completed_count = 0
        for record_id in task["record_ids"]:
            status = statuses.get(record_id)
            if status is not None and status != eligible_state:
                completed_count += 1
        return completed_count

    def _snapshot_reviewer_completion(self, *, task: Dict[str, Any]) -> Dict[str, int]:
        """Freeze each reviewer's decision count while their branch still exists.

        Reviewer branches are deleted once their decisions are reconciled into
        `dev`, so live counting stops working the moment a task completes.
        Without this snapshot a finished task reports every reviewer at 0/N.
        """

        snapshot = {}
        for reviewer in task["reviewers"]:
            branch_ref = self._branch_ref(branch_name=reviewer["branch_name"])
            if branch_ref is None:
                continue
            snapshot[reviewer["role"]] = self._count_reviewer_decisions(
                task=task, branch_ref=branch_ref
            )
        return snapshot

    def _serialize_task(self, *, task: Dict[str, Any]) -> Dict[str, Any]:
        serialized = deepcopy(task)
        reviewer_progress = []
        record_count = len(task["record_ids"])
        # Written when the task completed, from the branches as they stood then.
        final_counts = task.get("final_reviewer_counts") or {}

        for reviewer in task["reviewers"]:
            branch_ref = self._branch_ref(branch_name=reviewer["branch_name"])
            if branch_ref is None:
                # A retired reviewer branch is the normal end state, not a
                # reviewer who did nothing: prefer the completion snapshot.
                completed_count = final_counts.get(reviewer["role"], 0)
                reviewer_progress.append(
                    {
                        **reviewer,
                        "branch_ref": None,
                        "completed_count": completed_count,
                        "pending_count": record_count - completed_count,
                        "available": False,
                        "unpublished_count": 0,
                    }
                )
                continue

            if task["state"] not in TASK_STATES_ACTIVE and reviewer["role"] in final_counts:
                # Completed or aborted: the count was frozen when the task
                # ended, so its branches are not parsed again.
                completed_count = final_counts[reviewer["role"]]
            else:
                completed_count = self._count_reviewer_decisions(
                    task=task, branch_ref=branch_ref
                )
            undecided = record_count - completed_count
            # A reviewer who stopped an ASReview-ranked prescreen has nothing
            # pending: what they left unread is "not screened" (§6.8), which
            # no longer holds up the reconciliation.
            stop = (
                self._reviewer_stop(task=task, reviewer=reviewer, branch_ref=branch_ref)
                if task["state"] in TASK_STATES_ACTIVE
                else None
            )
            stopped = stop is not None
            reviewer_progress.append(
                {
                    **reviewer,
                    "branch_ref": branch_ref,
                    "completed_count": completed_count,
                    "pending_count": 0 if stopped else undecided,
                    "stopped": stopped,
                    "not_screened_count": undecided if stopped else 0,
                    "stopped_early": stopped and not stop["rule_fired"],
                    "available": True,
                    # Only an in-flight task has anything left to share; a
                    # completed task's branches are retired.
                    "unpublished_count": (
                        self._unpublished_commit_count(
                            branch_name=reviewer["branch_name"]
                        )
                        if task["state"] in TASK_STATES_ACTIVE
                        else 0
                    ),
                }
            )

        serialized["reviewer_progress"] = reviewer_progress
        serialized["record_count"] = record_count
        return serialized

    def _reviewer_stop(
        self, *, task: Dict[str, Any], reviewer: Dict[str, Any], branch_ref: str
    ) -> Optional[Dict[str, Any]]:
        """The stop in force at the end of the reviewer's committed screening
        log, or None."""

        if not prescreen_ranking.task_ranks_with_asreview(task):
            return None
        log = prescreen_ranking.read_log_at_ref(
            git_repo=self.review_manager.dataset.git_repo.repo,
            ref=branch_ref,
            task_id=task["id"],
            login=prescreen_ranking.log_login(reviewer),
        )
        return prescreen_ranking.active_stop(log)

    def list_tasks(self, *, kind: str) -> Dict[str, Any]:
        """List managed-review tasks for a review step."""

        manifest = self.load_manifest()
        tasks = [
            self._serialize_task(task=task)
            for task in manifest["managed_tasks"]
            if task["kind"] == kind
        ]
        tasks.sort(key=lambda task: task["created_at"], reverse=True)
        return {
            "success": True,
            "kind": kind,
            "tasks": tasks,
        }

    def get_current_branch_task(self, *, kind: str) -> Dict[str, Any]:
        """Return the current branch's active managed-review task, if any."""

        manifest = self.load_manifest()
        current_branch = self._get_current_branch()

        for task in manifest["managed_tasks"]:
            if task["kind"] != kind or task["state"] not in TASK_STATES_ACTIVE:
                continue
            if any(
                reviewer["branch_name"] == current_branch for reviewer in task["reviewers"]
            ):
                return {
                    "success": True,
                    "kind": kind,
                    "current_branch": current_branch,
                    "task": self._serialize_task(task=task),
                }

        return {
            "success": True,
            "kind": kind,
            "current_branch": current_branch,
            "task": None,
        }

    def create_task(
        self,
        *,
        kind: str,
        reviewer_logins: list[str],
        created_by: str,
        prescreen: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Create a new managed-review task and persist it in the manifest.

        ``prescreen`` (prescreen tasks only) says how the queue is ordered.
        When given, it also becomes the project default
        (``app_settings.prescreen``); when omitted, the default applies. The
        task keeps a frozen copy, so a running task never changes its ranking.
        """

        if kind not in SUPPORTED_KINDS:
            raise ValueError(f"Unsupported managed review kind: {kind}")

        # One reviewer works alone; two work as a pair. The one-reviewer task
        # runs through the same launch / review / reconcile flow, with nobody to
        # disagree with: every decision resolves automatically.
        if len(reviewer_logins) not in (1, 2):
            raise ValueError("One or two reviewer logins are required.")
        if len(set(reviewer_logins)) != len(reviewer_logins):
            raise ValueError("Reviewer logins must be unique.")
        if prescreen is not None and kind != "prescreen":
            raise ValueError("Ranking settings apply to prescreen tasks only.")

        readiness = self.get_task_readiness(kind=kind)
        if not readiness["ready"]:
            raise InvalidStateError(" ".join(readiness["issues"]))

        git_repo = self.review_manager.dataset.git_repo.repo
        manifest = self.load_manifest()
        prescreen_settings: Optional[Dict[str, Any]] = None
        if kind == "prescreen":
            if prescreen is not None:
                prescreen_settings = prescreen_ranking.normalize_settings(prescreen)
                manifest["app_settings"]["prescreen"] = prescreen_settings
            else:
                prescreen_settings = self._prescreen_default(manifest=manifest)
            # Fails before anything is written when asreview is missing.
            prescreen_settings = prescreen_ranking.task_settings(
                prescreen_settings,
                reviewer_roles=list(REVIEWER_ROLES[: len(reviewer_logins)]),
            )
        task_id = (
            f"{kind}-{datetime.now(timezone.utc).strftime('%Y%m%d%H%M%S')}"
        )
        reviewers = []
        for role, login in zip(REVIEWER_ROLES, reviewer_logins):
            reviewers.append(
                {
                    "role": role,
                    "github_login": login,
                    "branch_name": f"review/{kind}/{task_id}/{self._sanitize_login(login)}",
                    "last_seen_commit": None,
                }
            )

        existing_refs = {
            head.name for head in git_repo.heads
        } | {
            ref.remote_head for remote in git_repo.remotes for ref in remote.refs
        }
        for reviewer in reviewers:
            if reviewer["branch_name"] in existing_refs:
                raise InvalidStateError(
                    f"Branch {reviewer['branch_name']} already exists. Try launching again."
                )

        # Pre-fetch abstracts on dev before bifurcating reviewer branches.
        # Doing this here (instead of lazily during review on each reviewer
        # branch) means the launch commit captures the enriched state, so:
        # (1) reviewers see abstracts immediately without a fetch delay, and
        # (2) reviewer branches don't accumulate non-task metadata diffs that
        # would otherwise block reconciliation.
        enrichment_summary = self._enrich_eligible_records(
            kind=kind, record_ids=readiness["eligible_record_ids"]
        )

        base_commit = git_repo.head.commit.hexsha
        task = {
            "id": task_id,
            "kind": kind,
            "mode": (
                "single_reviewer"
                if len(reviewers) == 1
                else "double_screen_same_set"
            ),
            "state": "active",
            "base_branch": "dev",
            "base_commit": base_commit,
            "eligible_state": readiness["eligible_state"],
            "record_ids": readiness["eligible_record_ids"],
            "reviewers": reviewers,
            "created_by": created_by,
            "created_at": self._now(),
            "completed_at": None,
            "canceled_at": None,
            "reconciliation_summary": None,
            # Filled in at reconciliation, before the reviewer branches are
            # retired (see `_snapshot_reviewer_completion`).
            "final_reviewer_counts": {},
        }
        if prescreen_settings is not None:
            task["prescreen"] = prescreen_settings
        if prescreen_ranking.task_ranks_with_asreview(task):
            # Built now, after the enrichment (the features read the
            # abstracts) and before the reviewers' first visit. The records
            # are those of the base commit, which is HEAD here.
            prescreen_ranking.ensure_features(
                review_manager=self.review_manager,
                task=task,
                records=self.review_manager.dataset.load_records_dict() or {},
            )
        manifest["managed_tasks"].append(task)
        self.save_manifest(manifest=manifest, add_to_git=True)
        self.review_manager.create_commit(
            msg=f"Managed {kind} launch: {task_id}",
        )

        return {
            "success": True,
            "task": self._serialize_task(task=task),
            "launch_ref": git_repo.head.commit.hexsha,
            "enriched_count": enrichment_summary["enriched_count"],
            "enrichment_failed_count": enrichment_summary["failed_count"],
            "enrichment_skipped_count": enrichment_summary["skipped_count"],
        }

    def _enrich_eligible_records(
        self, *, kind: str, record_ids: list[str]
    ) -> Dict[str, int]:
        """Enrich abstracts for eligible records on dev and commit the result.

        Skips no-op enrichments (already-present abstracts). When at least one
        record was enriched, creates a commit so the launch base is reproducible
        across reviewer branches. Errors do not abort the launch — failed
        records simply stay without abstracts and the launch proceeds.
        """
        if not record_ids:
            return {"enriched_count": 0, "failed_count": 0, "skipped_count": 0}

        # Lazy import: avoids a module-load cycle with the framework package.
        # The progress channel is best-effort — if it can't be emitted
        # (e.g., outside an RPC context), enrichment still runs.
        from colrev.ui_jsonrpc._record_enrichment import enrich_records
        from colrev.ui_jsonrpc.framework import ProgressEvent
        from colrev.ui_jsonrpc.framework import ProgressEventKind
        from colrev.ui_jsonrpc.framework import emit_progress

        def on_progress(current: int, total: int, message: str) -> None:
            emit_progress(
                ProgressEvent(
                    kind=ProgressEventKind.prep_progress,
                    message=message,
                    current=current,
                    total=total,
                    source=f"managed_{kind}_launch_enrich",
                )
            )

        result = enrich_records(
            self.review_manager,
            list(record_ids),
            on_progress=on_progress,
        )

        if result["enriched_count"] > 0:
            self.review_manager.create_commit(
                msg=f"Enrich abstracts before managed {kind} launch",
            )

        return {
            "enriched_count": result["enriched_count"],
            "failed_count": result["failed_count"],
            "skipped_count": result["skipped_count"],
        }

    def cancel_task(self, *, task_id: str, canceled_by: str) -> Dict[str, Any]:
        """Cancel an existing managed-review task."""

        # The abort is committed to the manifest on the current branch; from a
        # reviewer branch `dev` would keep the task active.
        self._require_dev_branch(action="Canceling a managed review task")
        manifest = self.load_manifest()
        task = self._find_task(manifest=manifest, task_id=task_id)

        if task["state"] == "completed":
            raise InvalidStateError("Completed tasks cannot be canceled.")
        if task["state"] == "aborted":
            return {"success": True, "task": self._serialize_task(task=task)}

        # Freeze reviewer progress now, so listing the aborted task later does
        # not have to parse the branches it leaves behind.
        task["final_reviewer_counts"] = self._snapshot_reviewer_completion(task=task)
        task["state"] = "aborted"
        task["canceled_at"] = self._now()
        task["canceled_by"] = canceled_by
        self.save_manifest(manifest=manifest, add_to_git=True)
        self.review_manager.create_commit(msg=f"Managed review canceled: {task_id}")
        return {"success": True, "task": self._serialize_task(task=task)}

    def get_task_queue(self, *, task_id: str) -> Dict[str, Any]:
        """Return the current branch's queue for a managed-review task."""

        manifest = self.load_manifest()
        task = self._find_task(manifest=manifest, task_id=task_id)
        current_records = self._load_records_from_ref(
            ref=None, kind=task["kind"], header_only=True
        )
        records = [
            {
                **self._task_record_summary(record=current_records[record_id]),
                "status": self._normalize_status(
                    current_records[record_id].get(Fields.STATUS, "")
                ),
            }
            for record_id in task["record_ids"]
            if record_id in current_records
        ]
        return {
            "success": True,
            "task_id": task_id,
            "kind": task["kind"],
            "records": records,
            "total_count": len(records),
        }

    def get_reconciliation_preview(self, *, task_id: str) -> Dict[str, Any]:
        """Compare reviewer branches and build a reconciliation preview."""

        self._require_dev_branch(action="Managed review reconciliation")
        manifest = self.load_manifest()
        task = self._find_task(manifest=manifest, task_id=task_id)
        kind = task["kind"]
        base_records = self._load_records_from_ref(
            ref=task["base_commit"], kind=kind
        )
        current_records = self._load_records_from_ref(ref=None, kind=kind)
        reviewer_records: Dict[str, Dict[str, Dict[str, Any]]] = {}

        for reviewer in task["reviewers"]:
            branch_ref = self._branch_ref(branch_name=reviewer["branch_name"])
            if branch_ref is None:
                reviewer_records[reviewer["role"]] = {}
                continue
            reviewer_records[reviewer["role"]] = self._load_records_from_ref(
                ref=branch_ref, kind=kind
            )
        screening = self._screening_logs(task=task)

        items = []
        summary = {
            "auto_resolved_count": 0,
            "manual_conflict_count": 0,
            "pending_count": 0,
            "blocked_count": 0,
            "not_screened_count": 0,
            "total_count": len(task["record_ids"]),
        }

        for record_id in task["record_ids"]:
            base_record = base_records.get(record_id)
            current_record = current_records.get(record_id)
            blocked_reasons: list[str] = []

            if base_record is None or current_record is None:
                blocked_reasons.append("Record is missing from the base or current dev branch.")

            if (
                base_record is not None
                and current_record is not None
                and self._strip_task_fields(kind=kind, record=current_record)
                != self._strip_task_fields(kind=kind, record=base_record)
            ):
                blocked_reasons.append(
                    "Non-task metadata changed on dev after the task was launched."
                )

            reviewer_entries = []
            for reviewer in task["reviewers"]:
                reviewer_record = reviewer_records[reviewer["role"]].get(record_id)
                if reviewer_record is None:
                    blocked_reasons.append(
                        f"Record is missing on reviewer branch {reviewer['branch_name']}."
                    )
                    reviewer_entries.append(
                        {
                            **reviewer,
                            "status": "",
                            "criteria_string": "",
                            "criteria": {},
                        }
                    )
                    continue

                if (
                    base_record is not None
                    and self._strip_task_fields(kind=kind, record=reviewer_record)
                    != self._strip_task_fields(kind=kind, record=base_record)
                ):
                    blocked_reasons.append(
                        f"Non-task metadata changed on reviewer branch {reviewer['branch_name']}."
                    )

                decision = self._extract_decision(kind=kind, record=reviewer_record)
                if (
                    decision.status == task["eligible_state"]
                    and screening.get(reviewer["role"], {}).get("stop") is not None
                ):
                    decision.status = NOT_SCREENED
                reviewer_entries.append(
                    {
                        **reviewer,
                        "status": decision.status,
                        "criteria_string": decision.criteria_string,
                        "criteria": decision.criteria,
                    }
                )

            item_summary = self._task_record_summary(
                record=current_record or base_record or {Fields.ID: record_id}
            )
            item = {
                **item_summary,
                "status": "pending",
                "blocked_reasons": blocked_reasons,
                "reviewers": reviewer_entries,
                "auto_resolution": None,
            }

            if blocked_reasons:
                item["status"] = "blocked"
                summary["blocked_count"] += 1
                items.append(item)
                continue

            self._classify_item(
                item=item, eligible_state=task["eligible_state"], summary=summary
            )
            items.append(item)

        return {
            "success": True,
            "task": self._serialize_task(task=task),
            "summary": summary,
            "items": items,
            "screening": [
                {
                    "role": role,
                    "github_login": entry["github_login"],
                    "stopped": entry["stop"] is not None,
                    "stop": entry["stop"],
                }
                for role, entry in screening.items()
            ],
        }

    def _screening_logs(self, *, task: Dict[str, Any]) -> Dict[str, Dict[str, Any]]:
        """Role -> the reviewer's screening log and the stop in force.

        Only a prescreen ranked with ASReview keeps logs. They are read from
        the reviewer branches (the copy ``_branch_ref`` picks), as records.bib
        is, since reconciliation runs on dev.
        """
        if not prescreen_ranking.task_ranks_with_asreview(task):
            return {}
        git_repo = self.review_manager.dataset.git_repo.repo
        logs: Dict[str, Dict[str, Any]] = {}
        for reviewer in task["reviewers"]:
            branch_ref = self._branch_ref(branch_name=reviewer["branch_name"])
            log = (
                prescreen_ranking.read_log_at_ref(
                    git_repo=git_repo,
                    ref=branch_ref,
                    task_id=task["id"],
                    login=prescreen_ranking.log_login(reviewer),
                )
                if branch_ref is not None
                else []
            )
            logs[reviewer["role"]] = {
                "github_login": reviewer["github_login"],
                "log": log,
                "stop": prescreen_ranking.active_stop(log),
            }
        return logs

    def _classify_item(
        self,
        *,
        item: Dict[str, Any],
        eligible_state: str,
        summary: Dict[str, int],
    ) -> None:
        """Set an unblocked item's status (pending / auto / conflict)."""

        reviewer_entries = item["reviewers"]
        if any(r["status"] == eligible_state for r in reviewer_entries):
            item["status"] = "pending"
            summary["pending_count"] += 1
            return

        auto_resolution = self._auto_resolution(reviewer_entries)
        if auto_resolution is not None:
            item["status"] = "auto"
            item["auto_resolution"] = auto_resolution
            summary["auto_resolved_count"] += 1
            if auto_resolution.get("not_screened"):
                summary["not_screened_count"] += 1
        else:
            item["status"] = "conflict"
            summary["manual_conflict_count"] += 1

    @staticmethod
    def _auto_resolution(
        reviewer_entries: list[Dict[str, Any]],
    ) -> Optional[Dict[str, Any]]:
        """The decision all reviewers share, or None when they disagree.

        A lone reviewer has nobody to disagree with, so their decision stands.

        "Not screened" (a reviewer who stopped before the record) agrees with
        an exclusion and disagrees with an inclusion. A record nobody screened
        is excluded, and marked so (``not_screened``) for the audit.
        """
        screened = [r for r in reviewer_entries if r["status"] != NOT_SCREENED]
        if not screened:
            return {
                "selected_reviewer": reviewer_entries[0]["role"],
                "status": RecordState.rev_prescreen_excluded.name,
                "criteria_string": "",
                "not_screened": True,
                "reason": NOT_SCREENED_REASONS[min(len(reviewer_entries), 2)],
            }
        if len(screened) < len(reviewer_entries) and any(
            r["status"] != RecordState.rev_prescreen_excluded.name for r in screened
        ):
            return None
        reviewer_entries = screened
        first = reviewer_entries[0]
        if any(
            other["status"] != first["status"]
            or other["criteria_string"] != first["criteria_string"]
            for other in reviewer_entries[1:]
        ):
            return None
        return {
            "selected_reviewer": first["role"],
            "status": first["status"],
            "criteria_string": first["criteria_string"],
        }

    _NON_TASK_METADATA_BLOCK_PREFIX = "Non-task metadata changed"

    def _reclassify_overridable_blocks(
        self, *, preview: Dict[str, Any], task: Dict[str, Any]
    ) -> None:
        """Reclassify blocked items whose only block is non-task-metadata drift.

        Mutates ``preview`` in place. Items blocked solely by
        ``Non-task metadata changed`` reasons are re-resolved against their
        reviewer decisions (auto / conflict / pending) and tagged with
        ``_was_overridden=True`` so the audit trail can record it. Items with
        any other reason (e.g., record missing) are left blocked.
        """
        eligible_state = task["eligible_state"]
        summary = preview["summary"]
        for item in preview["items"]:
            if item["status"] != "blocked":
                continue
            if not item["blocked_reasons"] or not all(
                reason.startswith(self._NON_TASK_METADATA_BLOCK_PREFIX)
                for reason in item["blocked_reasons"]
            ):
                continue

            summary["blocked_count"] -= 1
            item["_was_overridden"] = True
            self._classify_item(
                item=item, eligible_state=eligible_state, summary=summary
            )

    def apply_reconciliation(
        self,
        *,
        task_id: str,
        resolutions: list[Dict[str, Any]],
        resolved_by: str,
        override_blocks: bool = False,
    ) -> Dict[str, Any]:
        """Apply a reconciliation to dev and store an audit trail."""

        self._require_dev_branch(action="Applying managed review reconciliation")
        preview = self.get_reconciliation_preview(task_id=task_id)
        task = preview["task"]
        if override_blocks:
            self._reclassify_overridable_blocks(preview=preview, task=task)
        if preview["summary"]["blocked_count"] > 0:
            raise InvalidStateError(
                "Resolve blocked records before applying reconciliation."
            )
        if preview["summary"]["pending_count"] > 0:
            # A task reviewed alone is finished, not reconciled: the app
            # applies the lone reviewer's decisions without a Reconcile step.
            raise InvalidStateError(
                f"{preview['summary']['pending_count']} record(s) still need a "
                "decision. Review every record before finishing."
                if len(task["reviewers"]) == 1
                else "Both reviewers must finish all records before reconciliation."
            )

        resolution_map: Dict[str, Dict[str, Any]] = {
            resolution["record_id"]: resolution for resolution in resolutions
        }
        kind = task["kind"]
        current_records = self._load_records_from_ref(ref=None, kind=kind)
        final_state_names = FINAL_STATE_NAMES_BY_KIND[kind]

        # Pass 1: resolve and validate every decision before any write, so a
        # bad resolution leaves the working tree untouched.
        decisions: list[Dict[str, Any]] = []

        for item in preview["items"]:
            if item["status"] == "blocked":
                raise InvalidStateError(
                    f"Record {item['id']} is blocked and cannot be reconciled automatically."
                )
            if item["status"] == "pending":
                raise InvalidStateError(
                    f"Record {item['id']} is still pending reviewer decisions."
                )

            resolution = resolution_map.get(item["id"], {})
            has_custom = (
                item["status"] != "auto"
                and kind == "screen"
                and resolution.get("resolved_status") is not None
                and resolution.get("resolved_criteria_string") is not None
            )

            not_screened = False
            if item["status"] == "auto":
                auto_resolution = item["auto_resolution"]
                selected_role = auto_resolution["selected_reviewer"]
                resolved_status = auto_resolution["status"]
                resolved_criteria_string = auto_resolution["criteria_string"]
                resolution_type = "auto"
                not_screened = bool(auto_resolution.get("not_screened"))
            elif has_custom:
                resolved_status = resolution["resolved_status"]
                resolved_criteria_string = self._format_criteria(
                    self._parse_criteria(resolution["resolved_criteria_string"] or "")
                )
                selected_role = None
                resolution_type = "manual_custom"
            else:
                selected_role = resolution.get("selected_reviewer")
                if selected_role not in REVIEWER_ROLES:
                    raise ValueError(
                        f"Missing reconciliation choice for record {item['id']}."
                    )
                selected_reviewer = next(
                    r for r in item["reviewers"] if r["role"] == selected_role
                )
                resolved_status = selected_reviewer["status"]
                if resolved_status == NOT_SCREENED:
                    # Siding with a reviewer who never read the record is a
                    # person's exclusion: the one who resolved the conflict.
                    resolved_status = RecordState.rev_prescreen_excluded.name
                resolved_criteria_string = selected_reviewer["criteria_string"]
                resolution_type = "manual"

            if resolved_status not in final_state_names:
                raise ValueError(
                    f"Invalid resolved_status for record {item['id']}: {resolved_status!r}"
                )

            if item.get("_was_overridden"):
                resolution_type = f"override_{resolution_type}"

            decisions.append(
                {
                    "item": item,
                    "selected_role": selected_role,
                    "resolved_status": resolved_status,
                    "resolved_criteria_string": resolved_criteria_string,
                    "resolution_type": resolution_type,
                    "exclusion_source": (
                        None
                        if resolved_status in INCLUSION_STATE_NAMES
                        else EXCLUSION_NOT_SCREENED
                        if not_screened
                        else EXCLUSION_BY_PERSON
                    ),
                }
            )

        # Pass 2: route every decision through the engine's own write path —
        # the same operation methods the live per-record decision RPCs use.
        decision_op = self._decision_operation(kind=kind)
        audit_rows = []
        # The engine saves each decision on its own, and a partial save
        # rewrites records.bib (~100 ms at 5,000 records, so minutes for a few
        # thousand decisions). Collect those saves and write the file once.
        # The records are still produced by the engine's own methods.
        dataset = self.review_manager.dataset
        pending_saves: Dict[str, Dict[str, Any]] = {}

        def collect_save(records: Dict[str, Any], *, partial: bool = False) -> None:
            assert partial, "reconciliation decisions are saved as partial updates"
            pending_saves.update(records)

        total = len(decisions)
        progress_step = max(1, total // 50)
        # Instance attribute shadows the method; removed again in `finally`.
        dataset.save_records_dict = collect_save  # type: ignore[method-assign]
        try:
            for index, decision in enumerate(decisions, 1):
                item = decision["item"]
                resolved_status = decision["resolved_status"]
                record = colrev.record.record.Record(current_records[item["id"]])
                if kind == "prescreen":
                    decision_op.prescreen(
                        record=record,
                        prescreen_inclusion=resolved_status in INCLUSION_STATE_NAMES,
                    )
                else:
                    decision_op.screen(
                        record=record,
                        screen_inclusion=resolved_status in INCLUSION_STATE_NAMES,
                        screening_criteria=decision["resolved_criteria_string"] or "NA",
                    )

                if index % progress_step == 0 or index == total:
                    self._emit_reconcile_progress(kind=kind, current=index, total=total)

                audit_rows.append(
                    {
                        "record_id": item["id"],
                        "title": item["title"],
                        "author": item["author"],
                        "year": item["year"],
                        "resolution_type": decision["resolution_type"],
                        "selected_reviewer": decision["selected_role"],
                        "resolved_status": resolved_status,
                        "resolved_criteria_string": decision["resolved_criteria_string"],
                        # "person", or "not_screened" for a record nobody
                        # read (ASReview stopping rule); None for inclusions.
                        "exclusion_source": decision["exclusion_source"],
                        "reviewers": item["reviewers"],
                    }
                )
        finally:
            del dataset.save_records_dict
        # One full save: the partial save is quadratic in the number of
        # replaced records (it rewrites the file tail once per record).
        # `current_records` holds every record in the file.
        current_records.update(pending_saves)
        dataset.save_records_dict(current_records)

        screening = self._screening_logs(task=task)
        manifest = self.load_manifest()
        manifest_task = self._find_task(manifest=manifest, task_id=task_id)
        resolved_at = self._now()
        manifest_task["state"] = "completed"
        manifest_task["completed_at"] = resolved_at
        # Capture reviewer progress before the branches it is derived from are
        # retired (see `_snapshot_reviewer_completion`).
        manifest_task["final_reviewer_counts"] = self._snapshot_reviewer_completion(
            task=manifest_task
        )
        manifest_task["reconciliation_summary"] = {
            "resolved_by": resolved_by,
            "resolved_at": resolved_at,
            "auto_resolved_count": preview["summary"]["auto_resolved_count"],
            "manual_conflict_count": preview["summary"]["manual_conflict_count"],
            "not_screened_count": preview["summary"]["not_screened_count"],
            "record_count": preview["summary"]["total_count"],
        }
        audit_entry: Dict[str, Any] = {
            "task_id": task_id,
            "kind": manifest_task["kind"],
            "base_commit": manifest_task["base_commit"],
            "resolved_by": resolved_by,
            "resolved_at": resolved_at,
            "reviewers": manifest_task["reviewers"],
            "records": audit_rows,
        }
        if screening:
            # The reviewer branches are retired after this: their screening
            # logs (with each stop and the rule it fired under) live on here.
            audit_entry["prescreen"] = manifest_task.get("prescreen")
            audit_entry["screening"] = {
                role: {
                    "github_login": entry["github_login"],
                    "stop": entry["stop"],
                    "rule": (manifest_task.get("prescreen") or {}).get("stopping"),
                    "log": entry["log"],
                }
                for role, entry in screening.items()
            }
        manifest["reconciliation_audit"].append(audit_entry)

        # The record writes were saved in one batch above; only the manifest
        # remains to be staged.
        self.save_manifest(manifest=manifest, add_to_git=True)
        self.review_manager.create_commit(
            msg=f"Managed {manifest_task['kind']} reconciliation: {task_id}",
        )
        commit_sha = self.review_manager.dataset.git_repo.repo.head.commit.hexsha
        # The reviewer branches have served their purpose: their decisions are
        # now in dev and preserved in `reconciliation_audit`. Deleting them is
        # the caller's job — removing the remote copy needs the GitHub token,
        # which only the desktop app holds.
        return {
            "success": True,
            "task_id": task_id,
            "commit_sha": commit_sha,
            "resolved_count": len(audit_rows),
            "retired_branches": [
                reviewer["branch_name"] for reviewer in manifest_task["reviewers"]
            ],
        }

    @staticmethod
    def _emit_reconcile_progress(*, kind: str, current: int, total: int) -> None:
        # Lazy import: avoids a module-load cycle with the framework package.
        # Best-effort, like the launch enrichment's progress channel.
        from colrev.ui_jsonrpc.framework import ProgressEvent
        from colrev.ui_jsonrpc.framework import ProgressEventKind
        from colrev.ui_jsonrpc.framework import emit_progress

        emit_progress(
            ProgressEvent(
                kind=ProgressEventKind.prep_progress,
                message=f"Applying reconciliation ({current}/{total})",
                current=current,
                total=total,
                source=f"managed_{kind}_reconcile",
            )
        )

    def export_reconciliation_audit(
        self, *, task_id: str, export_format: str
    ) -> Dict[str, Any]:
        """Export a reconciliation audit as CSV or JSON."""

        if export_format not in {"csv", "json"}:
            raise ValueError("export_format must be 'csv' or 'json'")

        manifest = self.load_manifest()
        task = self._find_task(manifest=manifest, task_id=task_id)
        audit_entry = next(
            (
                entry
                for entry in reversed(manifest["reconciliation_audit"])
                if entry["task_id"] == task_id
            ),
            None,
        )
        if audit_entry is None:
            raise InvalidStateError("No reconciliation audit exists for this task yet.")

        filename = f"{task_id}-audit.{export_format}"
        if export_format == "json":
            return {
                "success": True,
                "filename": filename,
                "content": json.dumps(audit_entry, indent=2, sort_keys=True),
            }

        output = io.StringIO()
        writer = csv.DictWriter(
            output,
            fieldnames=[
                "task_id",
                "kind",
                "record_id",
                "title",
                "author",
                "year",
                "resolution_type",
                "selected_reviewer",
                "resolved_status",
                "resolved_criteria_string",
                "exclusion_source",
                "reviewer_a_login",
                "reviewer_a_status",
                "reviewer_a_criteria_string",
                "reviewer_b_login",
                "reviewer_b_status",
                "reviewer_b_criteria_string",
                "resolved_by",
                "resolved_at",
            ],
        )
        writer.writeheader()
        for row in audit_entry["records"]:
            reviewers = {reviewer["role"]: reviewer for reviewer in row["reviewers"]}
            # A task reviewed alone has no reviewer B: leave those columns empty.
            no_reviewer = {"github_login": "", "status": "", "criteria_string": ""}
            reviewer_b = reviewers.get("reviewer_b", no_reviewer)
            writer.writerow(
                {
                    "task_id": audit_entry["task_id"],
                    "kind": audit_entry["kind"],
                    "record_id": row["record_id"],
                    "title": row["title"],
                    "author": row["author"],
                    "year": row["year"],
                    "resolution_type": row["resolution_type"],
                    "selected_reviewer": row["selected_reviewer"],
                    "resolved_status": row["resolved_status"],
                    "resolved_criteria_string": row["resolved_criteria_string"],
                    # Audits written before the column existed lack the key.
                    "exclusion_source": row.get("exclusion_source") or "",
                    "reviewer_a_login": reviewers["reviewer_a"]["github_login"],
                    "reviewer_a_status": reviewers["reviewer_a"]["status"],
                    "reviewer_a_criteria_string": reviewers["reviewer_a"][
                        "criteria_string"
                    ],
                    "reviewer_b_login": reviewer_b["github_login"],
                    "reviewer_b_status": reviewer_b["status"],
                    "reviewer_b_criteria_string": reviewer_b["criteria_string"],
                    "resolved_by": audit_entry["resolved_by"],
                    "resolved_at": audit_entry["resolved_at"],
                }
            )

        return {
            "success": True,
            "filename": filename,
            "content": output.getvalue(),
        }

    def get_prescreen_automation_report(self) -> Dict[str, Any]:
        """The prescreen exclusions nobody made, from the reconciliation audit."""

        manifest = self.load_manifest()
        # The working tree, so decisions not saved yet count as they stand.
        records = self._load_records_from_ref(
            ref=None, kind="prescreen", header_only=True
        )
        return {
            "success": True,
            **prescreen_automation_report(
                audits=manifest["reconciliation_audit"],
                record_statuses={
                    record_id: self._normalize_status(record.get(Fields.STATUS))
                    for record_id, record in records.items()
                },
            ),
        }
