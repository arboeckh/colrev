"""Ranking a reviewer's prescreen queue with ASReview.

App-layer code (``plans/asreview-prescreen.md`` §6.1–6.6). It owns:

- **The ranking settings.** The project default lives in ``colrev_app.json``
  under ``app_settings.prescreen``; ``create_task`` freezes a copy into the
  task, with the asreview version and one random seed per reviewer.
- **The worker.** ASReview runs in a child process of its own
  (``colrev/ui_jsonrpc/prescreen_ranker.py``), started on first use and
  restarted if it dies. This module never imports ``asreview``: importing it
  patches ``requests`` process-wide and writes ``synergy_cache.sqlite`` into
  the current directory, which in the backend is the user's project.
- **The screening log.** ``data/prescreen/<task_id>/<login>.jsonl`` on the
  reviewer branch, one line per decision, in the order they were made.
- **The ranked queue.** The decided records in decision order, then the
  undecided ones, most likely relevant first (in a seeded random order until
  the reviewer has given both an include and an exclude).
"""
from __future__ import annotations

import atexit
import hashlib
import importlib.metadata
import json
import logging
import os
import random
import re
import secrets
import subprocess
import sys
import threading
from dataclasses import dataclass
from dataclasses import field
from datetime import datetime
from datetime import timezone
from pathlib import Path
from typing import Any
from typing import Callable
from typing import Dict
from typing import List
from typing import Literal
from typing import Optional

from pydantic import BaseModel
from pydantic import ConfigDict
from pydantic import Field

import colrev.review_manager
from colrev.constants import Fields
from colrev.constants import RecordState
from colrev.ui_jsonrpc.errors import InvalidStateError

logger = logging.getLogger(__name__)

RANKING_DATASET_ORDER = "dataset_order"
RANKING_ASREVIEW = "asreview"
DEFAULT_MODEL = "elas_u5"
DEFAULT_STOPPING_N = 50

#: Reviewer screening logs, one directory per task, on the reviewer branches.
SCREENING_LOG_DIR = Path("data") / "prescreen"

#: Overrides where the worker keeps its feature cache (the Electron app sets
#: it to a directory under its userData).
CACHE_DIR_ENV = "COLREV_APP_CACHE_DIR"

_DECIDED = {
    RecordState.rev_prescreen_included: 1,
    RecordState.rev_prescreen_excluded: 0,
}


# ---------------------------------------------------------------------------
# Settings
# ---------------------------------------------------------------------------


class PrescreenStoppingRule(BaseModel):
    """When the reviewer may stop: after ``n`` irrelevant labels in a row."""

    model_config = ConfigDict(extra="forbid")

    rule: Literal["n_consecutive_irrelevant"] = "n_consecutive_irrelevant"
    n: int = Field(default=DEFAULT_STOPPING_N, ge=1)


class PrescreenSettings(BaseModel):
    """How a prescreen task orders its queue (``app_settings.prescreen``)."""

    model_config = ConfigDict(extra="forbid")

    ranking: Literal["dataset_order", "asreview"] = RANKING_DATASET_ORDER
    model: Literal["elas_u5"] = DEFAULT_MODEL
    stopping: PrescreenStoppingRule = Field(default_factory=PrescreenStoppingRule)


class PrescreenTaskSettings(PrescreenSettings):
    """The settings frozen into a task at launch."""

    #: The asreview version that ranks the task (None in dataset order).
    asreview_version: Optional[str] = None
    #: Reviewer role -> seed of the random order before the model can train,
    #: and of the classifier's solver.
    seeds: Dict[str, int] = Field(default_factory=dict)


def normalize_settings(raw: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """Validated project settings; ``None`` or ``{}`` means dataset order."""

    return PrescreenSettings.model_validate(raw or {}).model_dump()


def asreview_version() -> str:
    """The installed asreview version, read without importing asreview."""

    try:
        return importlib.metadata.version("asreview")
    except importlib.metadata.PackageNotFoundError as exc:
        raise InvalidStateError(
            "ASReview is not installed with this app, so the prescreen cannot be "
            "ranked with it. Launch the prescreen in dataset order instead."
        ) from exc


def task_settings(
    settings: Dict[str, Any], *, reviewer_roles: List[str]
) -> Dict[str, Any]:
    """The settings to freeze into a new task."""

    task = PrescreenTaskSettings.model_validate(settings)
    if task.ranking == RANKING_ASREVIEW:
        task.asreview_version = asreview_version()
        task.seeds = {role: secrets.randbelow(2**31) for role in reviewer_roles}
    return task.model_dump()


def task_ranks_with_asreview(task: Optional[Dict[str, Any]]) -> bool:
    return bool(
        task
        and task.get("kind") == "prescreen"
        and (task.get("prescreen") or {}).get("ranking") == RANKING_ASREVIEW
    )


# ---------------------------------------------------------------------------
# The worker
# ---------------------------------------------------------------------------


def cache_dir() -> Path:
    """Where the worker runs and keeps its feature cache. Never a project."""

    base = os.environ.get(CACHE_DIR_ENV)
    root = Path(base) if base else Path.home() / ".colrev" / "app-cache"
    return root / "prescreen-ranker"


def feature_key(*, task_id: str, base_commit: str, model: str) -> str:
    digest = hashlib.sha256(f"{task_id}\0{base_commit}\0{model}".encode()).hexdigest()
    readable = re.sub(r"[^a-zA-Z0-9_-]+", "-", task_id)
    return f"{readable}-{digest[:16]}"


class WorkerError(RuntimeError):
    """The worker answered a request with an error."""


class _Worker:
    """The ASReview child process, restarted when it dies."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._proc: Optional[subprocess.Popen] = None
        self._cache_dir: Optional[Path] = None
        #: How many times a process was started (for tests and logs).
        self.starts = 0

    def request(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        with self._lock:
            try:
                response = self._roundtrip(payload)
            except (OSError, EOFError) as exc:
                # A worker that died (or was killed) between requests: start
                # a fresh one, which reloads the features from the disk cache.
                logger.warning("Prescreen ranker died (%s); restarting it", exc)
                self._stop()
                response = self._roundtrip(payload)
        if not response.get("ok"):
            raise WorkerError(response.get("error") or "Prescreen ranker failed")
        return response

    def pid(self) -> Optional[int]:
        return self._proc.pid if self._proc is not None else None

    def _roundtrip(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        proc = self._ensure()
        assert proc.stdin is not None and proc.stdout is not None
        proc.stdin.write(json.dumps(payload) + "\n")
        proc.stdin.flush()
        line = proc.stdout.readline()
        if not line:
            raise EOFError("the prescreen ranker exited")
        return json.loads(line)

    def _ensure(self) -> subprocess.Popen:
        wanted = cache_dir()
        if self._proc is not None and (
            self._proc.poll() is not None or self._cache_dir != wanted
        ):
            self._stop()
        if self._proc is None:
            wanted.mkdir(parents=True, exist_ok=True)
            env = {**os.environ, "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8"}
            # Its cwd is the cache directory, never the project (see the
            # module docstring). stderr is the backend's own log.
            self._proc = subprocess.Popen(  # noqa: S603 - our own interpreter and module
                [sys.executable, "-m", "colrev.ui_jsonrpc.prescreen_ranker", str(wanted)],
                cwd=str(wanted),
                env=env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                bufsize=1,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            self._cache_dir = wanted
            self.starts += 1
        return self._proc

    def _stop(self) -> None:
        proc, self._proc = self._proc, None
        if proc is None:
            return
        try:
            if proc.stdin is not None:
                proc.stdin.close()
            proc.wait(timeout=2)
        except (OSError, subprocess.TimeoutExpired):
            proc.kill()
            proc.wait()
        finally:
            if proc.stdout is not None:
                proc.stdout.close()

    def stop(self) -> None:
        with self._lock:
            self._stop()


WORKER = _Worker()
atexit.register(WORKER.stop)


# ---------------------------------------------------------------------------
# Features
# ---------------------------------------------------------------------------


ProgressCallback = Callable[[int, int, str], None]


def _emit_feature_progress(current: int, total: int, message: str) -> None:
    # Lazy import: the framework package imports the handlers, which import
    # this module.
    from colrev.ui_jsonrpc.framework import ProgressEvent
    from colrev.ui_jsonrpc.framework import ProgressEventKind
    from colrev.ui_jsonrpc.framework import emit_progress

    emit_progress(
        ProgressEvent(
            kind=ProgressEventKind.generic,
            message=message,
            current=current,
            total=total,
            source="prescreen_ranking_features",
        )
    )


def ensure_features(
    *,
    review_manager: colrev.review_manager.ReviewManager,
    task: Dict[str, Any],
    records: Optional[Dict[str, Dict[str, Any]]] = None,
    on_progress: ProgressCallback = _emit_feature_progress,
) -> bool:
    """Make the worker hold the task's features; True when they were built.

    The features are a function of the task's titles and abstracts at the base
    commit, so they are the same on every reviewer's machine and live in a
    per-machine cache, never in git. ``records`` are the records at the base
    commit when the caller already has them (the launch); otherwise they are
    read from the base commit, and only when the cache is cold.
    """

    settings = task["prescreen"]
    key = feature_key(
        task_id=task["id"], base_commit=task["base_commit"], model=settings["model"]
    )
    request: Dict[str, Any] = {"op": "features", "key": key, "model": settings["model"]}
    if WORKER.request(request).get("missing") is not True:
        return False

    if records is None:
        # Lazy import: managed_review imports this module.
        from colrev.ui_jsonrpc.managed_review import ManagedReviewService

        records = ManagedReviewService(
            review_manager=review_manager
        )._load_records_from_ref(ref=task["base_commit"], kind="prescreen")
    record_ids = list(task["record_ids"])
    texts = [
        [
            str(records.get(rid, {}).get(Fields.TITLE, "") or ""),
            str(records.get(rid, {}).get(Fields.ABSTRACT, "") or ""),
        ]
        for rid in record_ids
    ]
    total = len(record_ids)
    on_progress(0, total, f"Building ASReview features for {total} records")
    WORKER.request({**request, "record_ids": record_ids, "texts": texts})
    on_progress(total, total, f"Built ASReview features for {total} records")
    return True


# ---------------------------------------------------------------------------
# The screening log
# ---------------------------------------------------------------------------


def log_path(*, task_id: str, login: str) -> Path:
    """The reviewer's screening log, relative to the project root."""

    return SCREENING_LOG_DIR / task_id / f"{login}.jsonl"


def parse_log(text: str, *, source: str) -> List[Dict[str, Any]]:
    entries = []
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            entries.append(json.loads(line))
        except json.JSONDecodeError:
            logger.warning("Skipping an unreadable line in %s", source)
    return entries


def read_log(*, project_path: Path, task_id: str, login: str) -> List[Dict[str, Any]]:
    path = project_path / log_path(task_id=task_id, login=login)
    if not path.is_file():
        return []
    return parse_log(path.read_text(encoding="utf-8"), source=str(path))


def read_log_at_ref(
    *, git_repo: Any, ref: str, task_id: str, login: str
) -> List[Dict[str, Any]]:
    """The reviewer's screening log as committed at ``ref`` (a branch).

    Reconciliation runs on dev, where the logs are not checked out: it reads
    them from the reviewer branches, the way it reads their records.bib.
    """

    relative = log_path(task_id=task_id, login=login).as_posix()
    try:
        blob = git_repo.commit(ref).tree / relative
    except KeyError:
        return []
    return parse_log(
        blob.data_stream.read().decode("utf-8"), source=f"{ref}:{relative}"
    )


def append_log(
    *,
    review_manager: colrev.review_manager.ReviewManager,
    task_id: str,
    login: str,
    entries: List[Dict[str, Any]],
) -> None:
    """Append decisions to the log and stage it with them."""

    if not entries:
        return
    relative = log_path(task_id=task_id, login=login)
    path = review_manager.path / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a", encoding="utf-8", newline="\n") as file:
        for entry in entries:
            file.write(json.dumps(entry, sort_keys=True) + "\n")
    review_manager.dataset.git_repo.add_changes(relative)


def log_entry(
    *, record_id: str, label: int, rank: Optional[int], phase: str
) -> Dict[str, Any]:
    return {
        "record_id": record_id,
        "label": label,
        "at": datetime.now(timezone.utc).isoformat(),
        "rank": rank,
        "phase": phase,
    }


def stop_log_entry(
    *, stopping: Dict[str, Any], consecutive_irrelevant: int, not_screened_count: int
) -> Dict[str, Any]:
    """The line ``stop_prescreen`` appends: the reviewer stops here (§6.7).

    ``rule_fired`` says whether the stopping rule had fired. A reviewer may
    stop before it does (decision D2); the audit and the PRISMA report say so.
    """

    n = int(stopping["n"])
    return {
        "stopped": True,
        "rule": {"rule": stopping["rule"], "n": n},
        "consecutive_irrelevant": consecutive_irrelevant,
        "rule_fired": consecutive_irrelevant >= n,
        "not_screened_count": not_screened_count,
        "at": datetime.now(timezone.utc).isoformat(),
    }


def stop_fired_rule(stop: Dict[str, Any]) -> bool:
    """Whether the stopping rule had fired when the reviewer stopped.

    Stop lines written before a reviewer could stop early lack
    ``rule_fired``: those stops were only allowed once the rule fired.
    """

    if "rule_fired" in stop:
        return bool(stop["rule_fired"])
    rule = stop.get("rule") or {}
    try:
        return int(stop.get("consecutive_irrelevant", 0)) >= int(rule["n"])
    except (KeyError, TypeError, ValueError):
        return True


def active_stop(log: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """The stop line in force at the end of the log, or None.

    A stop holds until the reviewer screens on: a decision about a record the
    log had not seen yet undoes it. Revising an earlier decision after the
    stop does not, since it reads no record that was left unread.
    """

    stop: Optional[Dict[str, Any]] = None
    seen = set()
    for entry in log:
        if entry.get("stopped") is True:
            stop = entry
            continue
        record_id = entry.get("record_id")
        if record_id is None or record_id in seen:
            continue
        seen.add(record_id)
        stop = None
    if stop is None:
        return None
    return {**stop, "rule_fired": stop_fired_rule(stop)}


# ---------------------------------------------------------------------------
# The reviewer and their labels
# ---------------------------------------------------------------------------


@dataclass
class Reviewer:
    role: str
    login: str
    seed: int


def current_reviewer(task: Dict[str, Any], *, branch: str) -> Optional[Reviewer]:
    """The task's reviewer whose branch is checked out, or None."""

    for reviewer in task["reviewers"]:
        if reviewer["branch_name"] == branch:
            seed = int((task.get("prescreen") or {}).get("seeds", {}).get(reviewer["role"], 0))
            return Reviewer(role=reviewer["role"], login=log_login(reviewer), seed=seed)
    return None


def log_login(reviewer: Dict[str, Any]) -> str:
    """The name of a task reviewer's screening log (without ``.jsonl``).

    The branch name ends in the sanitized login, so it is a safe file name.
    """

    return reviewer["branch_name"].rsplit("/", 1)[-1]


def labels_of(
    records: Dict[str, Dict[str, Any]], record_ids: List[str]
) -> Dict[str, int]:
    """Record id -> 1 (included) or 0 (excluded), for the decided records."""

    labels = {}
    for rid in record_ids:
        status = records.get(rid, {}).get(Fields.STATUS)
        if status in _DECIDED:
            labels[rid] = _DECIDED[status]
    return labels


def phase_of(labels: Dict[str, int]) -> str:
    """``active`` once the model can train: an include and an exclude exist."""

    return "active" if set(labels.values()) >= {0, 1} else "random"


def label_for(decision: str) -> int:
    return 1 if decision == "include" else 0


# ---------------------------------------------------------------------------
# The ranked queue
# ---------------------------------------------------------------------------


# Record id -> 1-based rank in the ranking last served, per task and reviewer.
# The fallback for a decision that does not say which rank the reviewer saw.
_last_ranks: Dict[tuple, Dict[str, int]] = {}
_last_ranks_lock = threading.Lock()


def last_served_rank(
    *, project_path: Path, task_id: str, login: str, record_id: str
) -> Optional[int]:
    with _last_ranks_lock:
        return _last_ranks.get((str(project_path), task_id, login), {}).get(record_id)


@dataclass
class RankedQueue:
    #: Decided record ids, in the order they were first decided.
    decided: List[str]
    #: Undecided record ids, most likely relevant first.
    undecided: List[str]
    labels: Dict[str, int]
    phase: str
    #: Irrelevant labels in a row at the end of the decision order.
    consecutive_irrelevant: int
    settings: Dict[str, Any] = field(default_factory=dict)
    #: The reviewer's stop in force (``stop_prescreen``), or None.
    stop: Optional[Dict[str, Any]] = None

    @property
    def stopping_fired(self) -> bool:
        return self.consecutive_irrelevant >= int(self.settings["stopping"]["n"])


def decision_order(
    *, labels: Dict[str, int], log: List[Dict[str, Any]], record_ids: List[str]
) -> List[str]:
    """The decided records in the order they were first decided.

    A revised decision keeps its record's place (its label is the current
    one). Decided records the log does not know come first, in task order.
    """

    seen = set()
    logged = []
    for entry in log:
        rid = entry.get("record_id")
        if rid in labels and rid not in seen:
            seen.add(rid)
            logged.append(rid)
    unlogged = [rid for rid in record_ids if rid in labels and rid not in seen]
    return unlogged + logged


def consecutive_irrelevant(*, decided: List[str], labels: Dict[str, int]) -> int:
    """Irrelevant labels in a row at the end of the decision order."""

    count = 0
    for rid in reversed(decided):
        if labels[rid] != 0:
            break
        count += 1
    return count


@dataclass
class StoppingState:
    labels: Dict[str, int]
    consecutive_irrelevant: int
    n: int
    stop: Optional[Dict[str, Any]]

    @property
    def fired(self) -> bool:
        return self.consecutive_irrelevant >= self.n


def stopping_state(
    *,
    review_manager: colrev.review_manager.ReviewManager,
    task: Dict[str, Any],
    reviewer: Reviewer,
    records: Dict[str, Dict[str, Any]],
) -> StoppingState:
    """Where the reviewer stands against the stopping rule. Needs no ranking."""

    record_ids = list(task["record_ids"])
    labels = labels_of(records, record_ids)
    log = read_log(
        project_path=review_manager.path, task_id=task["id"], login=reviewer.login
    )
    decided = decision_order(labels=labels, log=log, record_ids=record_ids)
    return StoppingState(
        labels=labels,
        consecutive_irrelevant=consecutive_irrelevant(decided=decided, labels=labels),
        n=int(task["prescreen"]["stopping"]["n"]),
        stop=active_stop(log),
    )


def rank_queue(
    *,
    review_manager: colrev.review_manager.ReviewManager,
    task: Dict[str, Any],
    reviewer: Reviewer,
    records: Dict[str, Dict[str, Any]],
) -> RankedQueue:
    """The reviewer's queue for an ASReview task (§6.2)."""

    settings = task["prescreen"]
    record_ids = list(task["record_ids"])
    labels = labels_of(records, record_ids)
    log = read_log(
        project_path=review_manager.path, task_id=task["id"], login=reviewer.login
    )
    decided = decision_order(labels=labels, log=log, record_ids=record_ids)
    consecutive = consecutive_irrelevant(decided=decided, labels=labels)

    pool = [rid for rid in record_ids if rid not in labels]
    phase = phase_of(labels)
    if phase == "random" or not pool:
        shuffled = list(record_ids)
        random.Random(reviewer.seed).shuffle(shuffled)
        undecided = [rid for rid in shuffled if rid not in labels]
    else:
        ensure_features(review_manager=review_manager, task=task)
        key = feature_key(
            task_id=task["id"], base_commit=task["base_commit"], model=settings["model"]
        )
        undecided = WORKER.request(
            {
                "op": "rank",
                "key": key,
                "model": settings["model"],
                "seed": reviewer.seed,
                "labeled": [[rid, labels[rid]] for rid in decided],
                "pool": pool,
            }
        )["ranking"]

    with _last_ranks_lock:
        _last_ranks[(str(review_manager.path), task["id"], reviewer.login)] = {
            rid: i for i, rid in enumerate(undecided, start=1)
        }

    return RankedQueue(
        decided=decided,
        undecided=undecided,
        labels=labels,
        phase=phase,
        consecutive_irrelevant=consecutive,
        settings=settings,
        stop=active_stop(log),
    )
