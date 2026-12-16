"""Framework-native managed-review handler.

Implements multi-user branching-workflow RPC methods atop the typed framework.
These endpoints are UI-native (``operation_type=None``) — they wrap
``ManagedReviewService`` rather than a CoLRev operation lifecycle.

The service returns dict payloads; each method validates its payload into a
typed response model so the exported schema (and the generated frontend
types) carry the real wire shape. The nested models mirror the dicts built
in ``colrev/ui_jsonrpc/managed_review.py`` — keep them in sync.
"""

from __future__ import annotations

import logging
from typing import Any
from typing import Dict
from typing import List
from typing import Literal
from typing import Optional

from pydantic import BaseModel
from pydantic import ConfigDict

from colrev.ui_jsonrpc.managed_review import ManagedReviewService
from colrev.ui_jsonrpc.prescreen_ranking import PrescreenSettings
from colrev.ui_jsonrpc.prescreen_ranking import PrescreenTaskSettings
from colrev.ui_jsonrpc.framework import BaseHandler
from colrev.ui_jsonrpc.framework import ProjectResponse
from colrev.ui_jsonrpc.framework import ProjectScopedRequest
from colrev.ui_jsonrpc.framework import rpc_method

logger = logging.getLogger(__name__)


ManagedReviewKind = Literal["prescreen", "screen"]
ReviewerRole = Literal["reviewer_a", "reviewer_b"]


# ---------------------------------------------------------------------------
# Request models
# ---------------------------------------------------------------------------


class _KindRequest(ProjectScopedRequest):
    kind: ManagedReviewKind


class GetManagedReviewTaskReadinessRequest(_KindRequest):
    pass


class ListManagedReviewTasksRequest(_KindRequest):
    pass


class GetCurrentManagedReviewTaskRequest(_KindRequest):
    pass


class CreateManagedReviewTaskRequest(ProjectScopedRequest):
    kind: ManagedReviewKind
    reviewer_logins: List[str]
    created_by: str = "unknown"
    #: How a prescreen task orders its queue. Saved as the project default
    #: (``app_settings.prescreen``); omitted, the default applies.
    prescreen: Optional[PrescreenSettings] = None


class CancelManagedReviewTaskRequest(ProjectScopedRequest):
    task_id: str
    canceled_by: str = "unknown"


class GetManagedReviewTaskQueueRequest(ProjectScopedRequest):
    task_id: str


class GetReconciliationPreviewRequest(ProjectScopedRequest):
    task_id: str


class ApplyReconciliationRequest(ProjectScopedRequest):
    task_id: str
    resolutions: List[Any] = []
    resolved_by: str = "unknown"
    override_blocks: bool = False


class ExportReconciliationAuditRequest(ProjectScopedRequest):
    task_id: str
    format: str


# ---------------------------------------------------------------------------
# Response models — mirror the dict payloads built in colrev/ui_jsonrpc/managed_review.py
# ---------------------------------------------------------------------------


class _ServiceModel(BaseModel):
    """Nested payload models validate the service dicts; ``extra="allow"``
    lets service-added fields ride along instead of failing the call."""

    model_config = ConfigDict(extra="allow")


class ManagedReviewReviewer(_ServiceModel):
    role: ReviewerRole
    github_login: str
    branch_name: str
    last_seen_commit: Optional[str] = None


class ManagedReviewReviewerProgress(ManagedReviewReviewer):
    branch_ref: Optional[str] = None
    completed_count: int
    pending_count: int
    available: bool
    #: Commits on this machine's copy of the reviewer branch that the remote
    #: lacks — decisions nobody else (and no other reconciler) can see yet.
    unpublished_count: int = 0
    #: The reviewer stopped an ASReview-ranked prescreen (``stop_prescreen``,
    #: as committed on their branch). Their undecided records are then not
    #: pending but not screened, and ``pending_count`` is 0.
    stopped: bool = False
    #: The records a reviewer who stopped left unread.
    not_screened_count: int = 0
    #: The reviewer stopped before the stopping rule fired.
    stopped_early: bool = False


class ManagedReviewReconciliationSummary(_ServiceModel):
    resolved_by: str
    resolved_at: str
    auto_resolved_count: int
    manual_conflict_count: int
    #: Records excluded because no reviewer screened them (ASReview stopping
    #: rule). Absent on reconciliations applied before it was counted.
    not_screened_count: Optional[int] = None
    record_count: int


class ManagedReviewTask(_ServiceModel):
    id: str
    kind: ManagedReviewKind
    mode: str
    state: Literal["active", "completed", "aborted"]
    base_branch: str
    base_commit: str
    eligible_state: str
    record_ids: List[str]
    reviewers: List[ManagedReviewReviewer]
    reviewer_progress: List[ManagedReviewReviewerProgress]
    created_by: str
    created_at: str
    completed_at: Optional[str] = None
    canceled_at: Optional[str] = None
    canceled_by: Optional[str] = None
    reconciliation_summary: Optional[ManagedReviewReconciliationSummary] = None
    record_count: int
    #: How a prescreen task orders its queue, frozen at launch. Absent on
    #: screen tasks and on prescreen tasks launched before ranking existed
    #: (dataset order).
    prescreen: Optional[PrescreenTaskSettings] = None


class ManagedReviewTracking(_ServiceModel):
    has_remote: bool
    tracking_branch: Optional[str] = None
    ahead: int
    behind: int


class ManagedReviewQueueRecord(_ServiceModel):
    id: str
    title: str
    author: str
    year: str
    status: str


class ReconciliationReviewerEntry(ManagedReviewReviewer):
    #: The record's status on the reviewer branch, or ``"not_screened"`` when
    #: the reviewer stopped an ASReview-ranked prescreen before reading it.
    status: str
    criteria_string: str
    criteria: Dict[str, str]


class ReconciliationAutoResolution(_ServiceModel):
    selected_reviewer: ReviewerRole
    status: str
    criteria_string: str
    #: No reviewer screened the record (ASReview stopping rule): it is
    #: excluded, and the audit says that nobody decided it.
    not_screened: bool = False
    #: Why, for a not-screened exclusion.
    reason: Optional[str] = None


class ReconciliationSummaryCounts(_ServiceModel):
    auto_resolved_count: int
    manual_conflict_count: int
    pending_count: int
    blocked_count: int
    #: Auto-resolved exclusions of records nobody screened (part of
    #: ``auto_resolved_count``).
    not_screened_count: int = 0
    total_count: int


class ReconciliationPreviewItem(_ServiceModel):
    id: str
    title: str
    author: str
    year: str
    status: Literal["auto", "conflict", "pending", "blocked"]
    blocked_reasons: List[str]
    reviewers: List[ReconciliationReviewerEntry]
    auto_resolution: Optional[ReconciliationAutoResolution] = None


class GetManagedReviewTaskReadinessResponse(ProjectResponse):
    kind: ManagedReviewKind
    current_branch: str
    eligible_state: str
    eligible_record_ids: List[str]
    eligible_count: int
    issues: List[str]
    ready: bool
    tracking: ManagedReviewTracking
    #: The project's default ranking for a prescreen launch (prescreen only).
    prescreen_settings: Optional[PrescreenSettings] = None


class ListManagedReviewTasksResponse(ProjectResponse):
    kind: ManagedReviewKind
    tasks: List[ManagedReviewTask]


class GetCurrentManagedReviewTaskResponse(ProjectResponse):
    kind: ManagedReviewKind
    current_branch: str
    task: Optional[ManagedReviewTask] = None


class CreateManagedReviewTaskResponse(ProjectResponse):
    task: ManagedReviewTask
    launch_ref: str
    enriched_count: int
    enrichment_failed_count: int
    enrichment_skipped_count: int


class CancelManagedReviewTaskResponse(ProjectResponse):
    task: ManagedReviewTask


class GetManagedReviewTaskQueueResponse(ProjectResponse):
    task_id: str
    kind: ManagedReviewKind
    records: List[ManagedReviewQueueRecord]
    total_count: int


class PrescreenStopRule(_ServiceModel):
    rule: Literal["n_consecutive_irrelevant"]
    n: int


class PrescreenStop(_ServiceModel):
    """A reviewer's stop line in their screening log (``stop_prescreen``)."""

    stopped: Literal[True]
    rule: PrescreenStopRule
    consecutive_irrelevant: int
    #: The stopping rule had fired when the reviewer stopped. A reviewer may
    #: stop before it does, with a warning.
    rule_fired: bool
    not_screened_count: int
    at: str


class ReconciliationReviewerScreening(_ServiceModel):
    """Whether a reviewer of an ASReview-ranked prescreen has stopped."""

    role: ReviewerRole
    github_login: str
    stopped: bool
    stop: Optional[PrescreenStop] = None


class GetReconciliationPreviewResponse(ProjectResponse):
    task: ManagedReviewTask
    summary: ReconciliationSummaryCounts
    items: List[ReconciliationPreviewItem]
    #: One entry per reviewer for a prescreen ranked with ASReview; empty
    #: otherwise.
    screening: List[ReconciliationReviewerScreening] = []


class ApplyReconciliationResponse(ProjectResponse):
    task_id: str
    commit_sha: str
    resolved_count: int
    #: Reviewer branches that are now redundant and safe to delete.
    retired_branches: List[str] = []


class ExportReconciliationAuditResponse(ProjectResponse):
    filename: str
    content: str


class GetPrescreenAutomationReportRequest(ProjectScopedRequest):
    pass


class PrescreenAutomationMethod(_ServiceModel):
    """What ranked and stopped the rounds whose "not screened" exclusions count."""

    asreview_version: Optional[str] = None
    model: Optional[str] = None
    stopping_rule: Optional[Literal["n_consecutive_irrelevant"]] = None
    #: Irrelevant records in a row after which the reviewers could stop.
    stopping_n: Optional[int] = None
    #: A reviewer of the round stopped before the stopping rule fired.
    stopped_early: bool = False
    not_screened_count: int


class GetPrescreenAutomationReportResponse(ProjectResponse):
    #: Every record excluded at prescreen now, whoever excluded it.
    excluded_count: int
    #: Of those, the records nobody screened: the reviewers stopped under
    #: ASReview's stopping rule before reading them (PRISMA 2020: "records
    #: marked as ineligible by automation tools").
    not_screened_count: int
    methods: List[PrescreenAutomationMethod] = []


# ---------------------------------------------------------------------------
# Handler
# ---------------------------------------------------------------------------


class ManagedReviewHandler(BaseHandler):
    """All managed-review JSON-RPC methods. UI-native (no OperationsType)."""

    def _service(self) -> ManagedReviewService:
        assert self.review_manager is not None
        return ManagedReviewService(review_manager=self.review_manager)

    def _wrap(self, req: ProjectScopedRequest, payload: Dict[str, Any]):
        # Validate the service's dict payload into this method's declared
        # response model (taken from the registry spec, so it can't drift from
        # the @rpc_method registration). The envelope's project_id wins over
        # anything in the payload; the service's ``success: True`` key matches
        # the envelope's ``Literal[True]`` (a falsy success would fail loudly).
        model = self._spec().response_model
        return model.model_validate({**payload, "project_id": req.project_id})

    # -- get_managed_review_task_readiness ----------------------------------

    @rpc_method(
        name="get_managed_review_task_readiness",
        request=GetManagedReviewTaskReadinessRequest,
        response=GetManagedReviewTaskReadinessResponse,
        timeout_class="fast",
    )
    def get_managed_review_task_readiness(
        self, req: GetManagedReviewTaskReadinessRequest
    ) -> GetManagedReviewTaskReadinessResponse:
        return self._wrap(req, self._service().get_task_readiness(kind=req.kind))

    # -- list_managed_review_tasks ------------------------------------------

    @rpc_method(
        name="list_managed_review_tasks",
        request=ListManagedReviewTasksRequest,
        response=ListManagedReviewTasksResponse,
        timeout_class="fast",
    )
    def list_managed_review_tasks(
        self, req: ListManagedReviewTasksRequest
    ) -> ListManagedReviewTasksResponse:
        return self._wrap(req, self._service().list_tasks(kind=req.kind))

    # -- get_current_managed_review_task ------------------------------------

    @rpc_method(
        name="get_current_managed_review_task",
        request=GetCurrentManagedReviewTaskRequest,
        response=GetCurrentManagedReviewTaskResponse,
        timeout_class="fast",
    )
    def get_current_managed_review_task(
        self, req: GetCurrentManagedReviewTaskRequest
    ) -> GetCurrentManagedReviewTaskResponse:
        return self._wrap(
            req, self._service().get_current_branch_task(kind=req.kind)
        )

    # -- create_managed_review_task -----------------------------------------

    @rpc_method(
        name="create_managed_review_task",
        request=CreateManagedReviewTaskRequest,
        response=CreateManagedReviewTaskResponse,
        writes=True,
    )
    def create_managed_review_task(
        self, req: CreateManagedReviewTaskRequest
    ) -> CreateManagedReviewTaskResponse:
        return self._wrap(
            req,
            self._service().create_task(
                kind=req.kind,
                reviewer_logins=req.reviewer_logins,
                created_by=req.created_by,
                prescreen=(
                    req.prescreen.model_dump() if req.prescreen is not None else None
                ),
            ),
        )

    # -- cancel_managed_review_task -----------------------------------------

    @rpc_method(
        name="cancel_managed_review_task",
        request=CancelManagedReviewTaskRequest,
        response=CancelManagedReviewTaskResponse,
        writes=True,
    )
    def cancel_managed_review_task(
        self, req: CancelManagedReviewTaskRequest
    ) -> CancelManagedReviewTaskResponse:
        return self._wrap(
            req,
            self._service().cancel_task(
                task_id=req.task_id,
                canceled_by=req.canceled_by,
            ),
        )

    # -- get_managed_review_task_queue --------------------------------------

    @rpc_method(
        name="get_managed_review_task_queue",
        request=GetManagedReviewTaskQueueRequest,
        response=GetManagedReviewTaskQueueResponse,
        timeout_class="fast",
    )
    def get_managed_review_task_queue(
        self, req: GetManagedReviewTaskQueueRequest
    ) -> GetManagedReviewTaskQueueResponse:
        return self._wrap(
            req, self._service().get_task_queue(task_id=req.task_id)
        )

    # -- get_reconciliation_preview -----------------------------------------

    @rpc_method(
        name="get_reconciliation_preview",
        request=GetReconciliationPreviewRequest,
        response=GetReconciliationPreviewResponse,
    )
    def get_reconciliation_preview(
        self, req: GetReconciliationPreviewRequest
    ) -> GetReconciliationPreviewResponse:
        return self._wrap(
            req,
            self._service().get_reconciliation_preview(task_id=req.task_id),
        )

    # -- apply_reconciliation -----------------------------------------------

    @rpc_method(
        name="apply_reconciliation",
        request=ApplyReconciliationRequest,
        response=ApplyReconciliationResponse,
        writes=True,
    )
    def apply_reconciliation(
        self, req: ApplyReconciliationRequest
    ) -> ApplyReconciliationResponse:
        return self._wrap(
            req,
            self._service().apply_reconciliation(
                task_id=req.task_id,
                resolutions=req.resolutions,
                resolved_by=req.resolved_by,
                override_blocks=req.override_blocks,
            ),
        )

    # -- export_reconciliation_audit ----------------------------------------

    @rpc_method(
        name="export_reconciliation_audit",
        request=ExportReconciliationAuditRequest,
        response=ExportReconciliationAuditResponse,
    )
    def export_reconciliation_audit(
        self, req: ExportReconciliationAuditRequest
    ) -> ExportReconciliationAuditResponse:
        return self._wrap(
            req,
            self._service().export_reconciliation_audit(
                task_id=req.task_id,
                export_format=req.format,
            ),
        )

    # -- get_prescreen_automation_report ------------------------------------

    @rpc_method(
        name="get_prescreen_automation_report",
        request=GetPrescreenAutomationReportRequest,
        response=GetPrescreenAutomationReportResponse,
        timeout_class="fast",
    )
    def get_prescreen_automation_report(
        self, req: GetPrescreenAutomationReportRequest
    ) -> GetPrescreenAutomationReportResponse:
        return self._wrap(req, self._service().get_prescreen_automation_report())
