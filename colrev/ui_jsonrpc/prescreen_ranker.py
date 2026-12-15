"""ASReview worker: builds features and ranks prescreen records.

Started by the JSON-RPC backend (``colrev/ui_jsonrpc/prescreen_ranking.py``)
with ``python -m colrev.ui_jsonrpc.prescreen_ranker <cache_dir>``. It is the
only process that imports ``asreview``: importing it installs a process-wide
``requests_cache`` (through ``synergy_dataset``) and writes
``synergy_cache.sqlite`` into the current directory. So the worker changes
into its cache directory before anything imports asreview, and the backend,
which works inside the user's project, never imports it at all.

The protocol is line-delimited JSON over stdin and stdout: one request
object per line, one response object per line, in order. Every response has
``ok``; a failed request answers ``{"ok": false, "error": "..."}`` and the
worker carries on.

Requests (``op``):

- ``hello``: ``{"asreview_version": ...}``.
- ``features``: ``key``, ``model``, ``record_ids`` and ``texts`` (a list of
  ``[title, abstract]``, optional). Loads the TF-IDF features for ``key`` into
  memory, from the cache on disk if they are there, else builds them from the
  texts and writes the cache. Answers ``{"built": bool, "count": n}``, or
  ``{"missing": true}`` when the cache is cold and no texts were sent.
- ``rank``: ``key``, ``model``, ``seed``, ``labeled`` (``[[record_id, 0|1],
  ...]``) and ``pool`` (record ids). Fits the model on the labeled records and
  answers ``{"ranking": [record ids of the pool, most relevant first]}``.

The feature cache is a scipy ``.npz`` plus a JSON file holding the record-id
order, named after ``key`` (the backend derives it from the task id, the base
commit and the model name).
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any
from typing import Dict
from typing import List
from typing import Optional


def _feature_paths(cache_dir: Path, key: str) -> tuple[Path, Path]:
    return cache_dir / f"{key}.npz", cache_dir / f"{key}.ids.json"


class Ranker:
    """Holds the features of the task in use, keyed like the cache."""

    def __init__(self, cache_dir: Path) -> None:
        self.cache_dir = cache_dir
        self.key: Optional[str] = None
        self.matrix: Any = None
        self.index: Dict[str, int] = {}

    # -- requests -------------------------------------------------------------

    def hello(self, _req: Dict[str, Any]) -> Dict[str, Any]:
        import asreview  # noqa: PLC0415

        return {"asreview_version": asreview.__version__}

    def features(self, req: Dict[str, Any]) -> Dict[str, Any]:
        key = req["key"]
        if self.key == key:
            return {"built": False, "count": len(self.index)}
        if self._load(key):
            return {"built": False, "count": len(self.index)}
        texts = req.get("texts")
        if texts is None:
            return {"missing": True}
        self._build(key=key, model=req["model"], record_ids=req["record_ids"], texts=texts)
        return {"built": True, "count": len(self.index)}

    def rank(self, req: Dict[str, Any]) -> Dict[str, Any]:
        import numpy as np  # noqa: PLC0415

        if self.key != req["key"] and not self._load(req["key"]):
            raise RuntimeError("Features are not built for this task")
        pool = [rid for rid in req["pool"] if rid in self.index]
        labeled = [(rid, int(label)) for rid, label in req["labeled"] if rid in self.index]
        if not pool:
            return {"ranking": []}
        labels = {label for _, label in labeled}
        if labels != {0, 1}:
            raise ValueError("The model needs a relevant and an irrelevant label to train")

        cycle = self._cycle(req["model"])
        classifier = cycle.classifier
        if classifier is not None and "random_state" in classifier.get_params():
            # LinearSVC shuffles in its dual solver: a fixed seed makes the
            # ranking a function of the labels alone.
            classifier.set_params(random_state=int(req["seed"]))
        np.random.seed(int(req["seed"]) % (2**32))

        labeled_idx = [self.index[rid] for rid, _ in labeled]
        y = np.array([label for _, label in labeled], dtype=int)
        cycle.fit(self.matrix[labeled_idx], y)
        pool_idx = [self.index[rid] for rid in pool]
        order = cycle.rank(self.matrix[pool_idx])
        return {"ranking": [pool[int(i)] for i in order]}

    # -- internals ------------------------------------------------------------

    @staticmethod
    def _cycle(model: str) -> Any:
        from asreview.learner import ActiveLearningCycle  # noqa: PLC0415
        from asreview.models.models import get_ai_config  # noqa: PLC0415

        return ActiveLearningCycle.from_meta(get_ai_config(model)["value"])

    def _load(self, key: str) -> bool:
        import scipy.sparse  # noqa: PLC0415

        matrix_path, ids_path = _feature_paths(self.cache_dir, key)
        if not (matrix_path.is_file() and ids_path.is_file()):
            return False
        try:
            matrix = scipy.sparse.load_npz(matrix_path).tocsr()
            record_ids = json.loads(ids_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return False
        if matrix.shape[0] != len(record_ids):
            return False
        self._hold(key, matrix, record_ids)
        return True

    def _build(
        self, *, key: str, model: str, record_ids: List[str], texts: List[List[str]]
    ) -> None:
        import pandas as pd  # noqa: PLC0415
        import scipy.sparse  # noqa: PLC0415

        if len(record_ids) != len(texts):
            raise ValueError("record_ids and texts differ in length")
        df = pd.DataFrame(
            {
                "title": [t[0] or "" for t in texts],
                "abstract": [t[1] or "" for t in texts],
            }
        )
        # transform() fits the vectorizer; the cycle (and with it the n-gram
        # vocabulary, the memory peak) is dropped once the matrix exists.
        try:
            matrix = scipy.sparse.csr_matrix(self._cycle(model).transform(df))
        except ValueError as exc:
            if "empty vocabulary" not in str(exc):
                raise
            # No record has a word to learn from: one empty feature, so the
            # model ranks every record alike (in task order).
            matrix = scipy.sparse.csr_matrix((len(record_ids), 1))

        self.cache_dir.mkdir(parents=True, exist_ok=True)
        matrix_path, ids_path = _feature_paths(self.cache_dir, key)
        # Write under temporary names and rename, so a worker killed halfway
        # never leaves a matrix that does not match its ids.
        tmp_matrix = matrix_path.with_name(matrix_path.stem + ".tmp.npz")
        tmp_ids = ids_path.with_name(ids_path.name + ".tmp")
        scipy.sparse.save_npz(tmp_matrix, matrix)
        tmp_ids.write_text(json.dumps(record_ids), encoding="utf-8")
        os.replace(tmp_ids, ids_path)
        os.replace(tmp_matrix, matrix_path)
        self._hold(key, matrix, record_ids)

    def _hold(self, key: str, matrix: Any, record_ids: List[str]) -> None:
        self.key = key
        self.matrix = matrix
        self.index = {rid: i for i, rid in enumerate(record_ids)}


def serve(cache_dir: Path, stdin: Any, stdout: Any) -> None:
    """Answer requests from ``stdin`` until it closes."""

    ranker = Ranker(cache_dir)
    handlers = {"hello": ranker.hello, "features": ranker.features, "rank": ranker.rank}
    for line in stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            handler = handlers.get(req.get("op"))
            if handler is None:
                raise ValueError(f"Unknown op: {req.get('op')!r}")
            response = {"ok": True, **handler(req)}
        except Exception as exc:  # noqa: BLE001 - report every failure on the wire
            response = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
        stdout.write(json.dumps(response) + "\n")
        stdout.flush()


def main(argv: Optional[List[str]] = None) -> None:
    args = sys.argv[1:] if argv is None else argv
    if len(args) != 1:
        sys.stderr.write("usage: python -m colrev.ui_jsonrpc.prescreen_ranker <cache_dir>\n")
        sys.exit(2)
    cache_dir = Path(args[0]).resolve()
    cache_dir.mkdir(parents=True, exist_ok=True)
    # Before anything imports asreview: its import writes
    # synergy_cache.sqlite into the current directory.
    os.chdir(cache_dir)
    # The protocol owns stdout. Anything a library prints goes to stderr.
    wire = sys.stdout
    sys.stdout = sys.stderr
    serve(cache_dir, sys.stdin, wire)


if __name__ == "__main__":
    main()
