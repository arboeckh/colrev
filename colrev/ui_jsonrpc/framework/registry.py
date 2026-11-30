"""Global method registry and MethodSpec definition."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Callable
from typing import Iterable
from typing import Literal
from typing import Optional
from typing import Type

from pydantic import BaseModel

from colrev.constants import OperationsType
from colrev.ui_jsonrpc.errors import MethodNotFoundError

# Precondition policy for a method's ReviewManager:
# - "enforce": the engine's own operation preconditions apply unchanged
#   (clean-repo checks, record-state model checks). The default.
# - "manual_decision": per-record manual decision endpoints (prescreen/screen).
#   The engine allows the working tree to have only data/records.bib dirty,
#   mirroring its prep_man precedent — a review session accumulates staged
#   decisions between commits.
# - "staged_records": a batch operation that runs on records staged (but not
#   yet committed) by the app's own per-record endpoints — pdf_prep after
#   ``upload_pdf``. The same rule as "manual_decision" (only data/records.bib
#   may differ from HEAD, and only staged), applied in the JSON-RPC layer by
#   ``BaseHandler.op`` because the engine's relaxation covers prescreen/screen
#   only. The operation's own commit then includes the staged records.
# A "skip" value is deliberately not offered: it would recreate the blanket
# bypass this field replaced (interactive_mode), and no registered method
# needs it. A method that ever does must instead add a narrow, documented
# relaxation to the engine (see colrev/PATCHES.md).
PreconditionPolicy = Literal["enforce", "manual_decision", "staged_records"]


@dataclass(frozen=True)
class MethodSpecDraft:
    """Decorator-time slice of a MethodSpec.

    The decorator can fill these fields, but ``handler_cls`` is only known
    once the surrounding class body has finished executing — so
    ``BaseHandler.__init_subclass__`` finalises a draft into a full
    :class:`MethodSpec` by attaching the handler function and class.
    """

    name: str
    request_model: Type[BaseModel]
    response_model: Type[BaseModel]
    operation_type: Optional[OperationsType] = None
    requires_project: bool = True
    writes: bool = False
    timeout_class: str = "slow"
    precondition: PreconditionPolicy = "enforce"
    git_only: bool = False


@dataclass(frozen=True)
class MethodSpec:
    """Complete description of a JSON-RPC method.

    Fields:
        name: JSON-RPC method string (e.g. ``"prescreen_record"``).
        request_model: Pydantic model validating incoming params.
        response_model: Pydantic model for the return value.
        handler: Unbound handler function. Called as ``handler(handler_instance, request)``.
        handler_cls: Handler class (subclass of BaseHandler). Dispatcher instantiates.
        operation_type: If set, framework knows this wraps a CoLRev operation. If None,
            this is a UI-native / custom method — framework provides ReviewManager + repo
            but does not trigger any operation lifecycle.
        requires_project: If True, the request must be a ProjectScopedRequest and the
            dispatcher will construct a ReviewManager. If False (``ping``, ``list_projects``,
            ``init_project``), no ReviewManager is built.
        writes: True if the handler mutates on-disk project state (records.bib,
            settings.json, search files, PDFs, git refs/index). Exported into
            ``rpc-schemas.json`` and load-bearing in the renderer: the backend
            store triggers its post-write git/pending-changes refresh off this
            flag (``stores/backend.ts`` WRITER_METHODS). Any handler that
            commits, saves, or stages files MUST set ``writes=True`` on its
            ``@rpc_method`` registration. Does NOT trigger auto-commit.
        timeout_class: ``"fast"`` for cheap read/status methods the client may
            time out after ~10s of server processing; ``"slow"`` (default) for
            operations with no client-side cap — the client relies on progress
            events and process liveness instead, so a long-running op can never
            end in "timed out in the UI but committed on disk".
        precondition: How the engine's operation preconditions apply to this
            method (see :data:`PreconditionPolicy`). Defaults to "enforce".
        git_only: If True, the dispatcher validates the project path but builds
            no ``ReviewManager`` (``self.review_manager`` is ``None``,
            ``self.ctx.project_path`` is set). Loading a ReviewManager parses
            ``settings.json`` and every ``*_search_history.json``, so a project
            with conflict markers in settings or a truncated history file would
            fail every call, including the recovery ones. The git-inspection
            and recovery endpoints (``get_git_status``, ``commit_changes``,
            ``discard_changes``, ``reset_to_remote``) therefore work on the
            repository alone. Implies ``requires_project``.
    """

    name: str
    request_model: Type[BaseModel]
    response_model: Type[BaseModel]
    handler: Callable
    handler_cls: Type
    operation_type: Optional[OperationsType] = None
    requires_project: bool = True
    writes: bool = False
    timeout_class: str = "slow"
    precondition: PreconditionPolicy = "enforce"
    git_only: bool = False


class MethodRegistry:
    """Holds the globally registered MethodSpecs."""

    def __init__(self) -> None:
        self._methods: dict[str, MethodSpec] = {}

    def register(self, spec: MethodSpec) -> None:
        if spec.name in self._methods:
            raise ValueError(
                f"Duplicate RPC method registration: {spec.name!r} "
                f"(existing handler: {self._methods[spec.name].handler_cls.__name__})"
            )
        self._methods[spec.name] = spec

    def get(self, name: str) -> MethodSpec:
        try:
            return self._methods[name]
        except KeyError as exc:
            raise MethodNotFoundError(f"Method {name!r} not found") from exc

    def has(self, name: str) -> bool:
        return name in self._methods

    def all(self) -> Iterable[MethodSpec]:
        return self._methods.values()

    def names(self) -> list[str]:
        return sorted(self._methods.keys())


registry = MethodRegistry()
