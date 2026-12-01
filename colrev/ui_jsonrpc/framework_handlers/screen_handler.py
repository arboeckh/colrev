"""Framework-native screen handler.

All full-text screening JSON-RPC methods. Writes stage changes only; commits
are driven explicitly via the ``commit_changes`` endpoint in ``git_handler``.
"""

from __future__ import annotations

import logging
from typing import Dict
from typing import List
from typing import Literal
from typing import Optional

from pydantic import BaseModel
from pydantic import ConfigDict

import colrev.record.record
from colrev.constants import Fields
from colrev.constants import OperationsType
from colrev.constants import RecordState
from colrev.ui_jsonrpc.errors import InvalidStateError
from colrev.ui_jsonrpc.framework import BaseHandler
from colrev.ui_jsonrpc.framework import portability
from colrev.ui_jsonrpc.framework import ProjectResponse
from colrev.ui_jsonrpc.framework import ProjectScopedRequest
from colrev.ui_jsonrpc.framework import rpc_method
from colrev.ui_jsonrpc.framework_handlers import _managed_review_utils as managed_review_utils

logger = logging.getLogger(__name__)

Decision = Literal["include", "exclude"]
CriterionValue = Literal["in", "out", "TODO"]


def _stored_criteria(*, screen_op, inclusion: bool, criteria_str: str) -> str:
    """The criteria string ``ScreenOperation.screen`` stores for a decision."""
    if inclusion:
        names = screen_op.get_screening_criteria()
        return ";".join(f"{name}=in" for name in names) if names else "NA"
    return criteria_str


# ---------------------------------------------------------------------------
# Models
# ---------------------------------------------------------------------------


class ScreenBatchRequest(ProjectScopedRequest):
    split_str: str = "NA"


class ScreenBatchResponse(ProjectResponse):
    operation: str
    message: str


class GetScreenQueueRequest(ProjectScopedRequest):
    limit: int = 50
    task_id: Optional[str] = None
    # True returns the records that already carry a screen decision (for
    # editing them) instead of the ones still awaiting one.
    decided: bool = False
    # True returns both, in dataset order: the whole round, for the queue map.
    include_decided: bool = False


class ScreenCriterionInfo(BaseModel):
    model_config = ConfigDict(extra="allow")

    explanation: str = ""
    comment: str = ""
    criterion_type: str = ""


class ScreenQueueRecord(BaseModel):
    model_config = ConfigDict(extra="allow")

    id: str
    title: str = ""
    author: str = ""
    year: str = ""
    # Set by get_screen_queue only when present on the record.
    abstract: Optional[str] = None
    journal: Optional[str] = None
    booktitle: Optional[str] = None
    pdf_path: Optional[str] = None
    current_criteria: Optional[Dict[str, str]] = None
    # Set only for records that carry a decision (``decided`` or
    # ``include_decided``).
    decision: Optional[Decision] = None


class GetScreenQueueResponse(ProjectResponse):
    total_count: int
    criteria: Dict[str, ScreenCriterionInfo]
    records: List[ScreenQueueRecord]


class ScreenRecordRequest(ProjectScopedRequest):
    record_id: str
    decision: Decision
    criteria_decisions: Dict[str, CriterionValue] = {}
    task_id: Optional[str] = None


class ScreenedRecord(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    decision: Decision
    new_status: str
    criteria_decisions: Dict[str, CriterionValue]


class ScreenRecordResponse(ProjectResponse):
    record: ScreenedRecord
    remaining_count: int
    already_decided: bool = False


class ScreenDecisionChange(BaseModel):
    model_config = ConfigDict(extra="forbid")

    record_id: str
    decision: Decision
    # Criteria to record with an exclusion. Omitted keeps the record's
    # existing criteria; inclusion always records every criterion as "in".
    criteria_decisions: Optional[Dict[str, CriterionValue]] = None


class UpdateScreenDecisionsRequest(ProjectScopedRequest):
    changes: List[ScreenDecisionChange]


class SkippedChange(BaseModel):
    model_config = ConfigDict(extra="forbid")

    record_id: str
    reason: str


class UpdateScreenDecisionsResponse(ProjectResponse):
    changes_count: int
    skipped: List[SkippedChange]
    updated_records: List[str]
    message: str


class IncludeAllScreenRequest(ProjectScopedRequest):
    pass


class IncludeAllScreenResponse(ProjectResponse):
    operation: str
    message: str


# ---------------------------------------------------------------------------
# Handler
# ---------------------------------------------------------------------------


class ScreenHandler(BaseHandler):
    """All screen JSON-RPC methods."""

    # -- screen (batch) -----------------------------------------------------

    @rpc_method(
        name="screen",
        request=ScreenBatchRequest,
        response=ScreenBatchResponse,
        operation_type=OperationsType.screen,
        writes=True,
    )
    def screen(self, req: ScreenBatchRequest) -> ScreenBatchResponse:
        assert self.review_manager is not None
        logger.info("Running screen operation for project %s", req.project_id)
        screen_operation = self.op(OperationsType.screen, notify=True)
        managed_review_utils.require_no_covered_record_to_decide(
            review_manager=self.review_manager, stage="screen"
        )
        screen_operation.main(split_str=req.split_str)
        return ScreenBatchResponse(
            project_id=req.project_id,
            operation="screen",
            message="Screening completed",
        )

    # -- get_screen_queue ---------------------------------------------------

    @rpc_method(
        name="get_screen_queue",
        request=GetScreenQueueRequest,
        response=GetScreenQueueResponse,
        operation_type=OperationsType.screen,
        timeout_class="fast",
    )
    def get_screen_queue(self, req: GetScreenQueueRequest) -> GetScreenQueueResponse:
        assert self.review_manager is not None
        task_record_ids = managed_review_utils.task_record_ids(
            review_manager=self.review_manager,
            task_id=req.task_id,
            stage="screen",
        )

        screen_settings = self.review_manager.settings.screen
        criteria: Dict[str, ScreenCriterionInfo] = {}
        if hasattr(screen_settings, "criteria") and screen_settings.criteria:
            for name, c in screen_settings.criteria.items():
                ct = getattr(c, "criterion_type", "")
                criteria[name] = ScreenCriterionInfo(
                    explanation=getattr(c, "explanation", ""),
                    comment=getattr(c, "comment", "") or "",
                    criterion_type=ct.value if hasattr(ct, "value") else str(ct),
                )

        self.op(OperationsType.screen, notify=False)
        records_dict = self.review_manager.dataset.load_records_dict() or {}

        decided_states = {
            RecordState.rev_included,
            RecordState.rev_excluded,
        }
        if req.decided:
            wanted_states = decided_states
        else:
            wanted_states = {RecordState.pdf_prepared}
            if req.include_decided:
                wanted_states |= decided_states
        screen_records = [
            r
            for r in records_dict.values()
            if r.get(Fields.STATUS) in wanted_states
            and (task_record_ids is None or r.get(Fields.ID) in task_record_ids)
        ]
        total_count = len(screen_records)

        formatted: List[ScreenQueueRecord] = []
        for r in screen_records[: req.limit]:
            payload: dict = {
                "id": r.get(Fields.ID),
                "title": r.get(Fields.TITLE, ""),
                "author": r.get(Fields.AUTHOR, ""),
                "year": r.get(Fields.YEAR, ""),
            }
            for fld in (Fields.ABSTRACT, Fields.JOURNAL, Fields.BOOKTITLE):
                if fld in r:
                    payload[fld] = r[fld]
            if Fields.FILE in r:
                payload["pdf_path"] = portability.to_posix(r[Fields.FILE])
            if Fields.SCREENING_CRITERIA in r:
                payload["current_criteria"] = _parse_criteria_string(
                    r[Fields.SCREENING_CRITERIA]
                )
            if r.get(Fields.STATUS) in decided_states:
                payload["decision"] = (
                    "include"
                    if r.get(Fields.STATUS) == RecordState.rev_included
                    else "exclude"
                )
            formatted.append(ScreenQueueRecord(**payload))

        return GetScreenQueueResponse(
            project_id=req.project_id,
            total_count=total_count,
            criteria=criteria,
            records=formatted,
        )

    # -- screen_record ------------------------------------------------------

    # manual_decision: a screen session stages one decision per RPC in
    # data/records.bib and commits once at the end, so mid-session calls run
    # against a records-only-dirty tree by design.
    @rpc_method(
        name="screen_record",
        request=ScreenRecordRequest,
        response=ScreenRecordResponse,
        operation_type=OperationsType.screen,
        writes=True,
        precondition="manual_decision",
    )
    def screen_record(self, req: ScreenRecordRequest) -> ScreenRecordResponse:
        assert self.review_manager is not None
        logger.info(
            "Screening record %s as %s in project %s",
            req.record_id, req.decision, req.project_id,
        )

        managed_review_utils.require_task_id_for_covered_record(
            review_manager=self.review_manager,
            task_id=req.task_id,
            stage="screen",
            record_id=req.record_id,
        )
        task_record_ids = managed_review_utils.task_record_ids(
            review_manager=self.review_manager,
            task_id=req.task_id,
            stage="screen",
        )
        screen_op = self.op(OperationsType.screen, notify=True)

        records_dict = self.review_manager.dataset.load_records_dict() or {}
        if req.record_id not in records_dict:
            raise ValueError(f"Record '{req.record_id}' not found")
        if task_record_ids is not None and req.record_id not in task_record_ids:
            raise ValueError(
                f"Record '{req.record_id}' is not part of this managed review task"
            )

        record_dict = records_dict[req.record_id]
        current_status = record_dict.get(Fields.STATUS)
        target_status = (
            RecordState.rev_included
            if req.decision == "include"
            else RecordState.rev_excluded
        )
        already_decided = current_status == target_status

        valid_source_states = {
            RecordState.pdf_prepared,
            RecordState.rev_included,
            RecordState.rev_excluded,
        }
        if not already_decided and current_status not in valid_source_states:
            raise InvalidStateError(
                f"Record '{req.record_id}' is not ready for screening "
                f"(current status: {current_status})"
            )

        # Build criteria string from decisions.
        if req.criteria_decisions:
            criteria_str = ";".join(
                f"{k}={v}" for k, v in req.criteria_decisions.items()
            )
        else:
            criteria_str = "NA"

        record = colrev.record.record.Record(record_dict)
        # Re-deciding with the same outcome still has to save changed criteria
        # ticks; otherwise the response would echo ticks that were never stored.
        # An exclusion sent without ticks says nothing about criteria: keep them.
        criteria_changed = (
            already_decided
            and (req.decision == "include" or bool(req.criteria_decisions))
            and record_dict.get(Fields.SCREENING_CRITERIA) != _stored_criteria(
                screen_op=screen_op,
                inclusion=req.decision == "include",
                criteria_str=criteria_str,
            )
        )
        if not already_decided or criteria_changed:
            screen_op.screen(
                record=record,
                screen_inclusion=(req.decision == "include"),
                screening_criteria=criteria_str,
            )

        remaining_count = sum(
            1
            for r in records_dict.values()
            if r.get(Fields.STATUS) == RecordState.pdf_prepared
            and r.get(Fields.ID) != req.record_id
            and (task_record_ids is None or r.get(Fields.ID) in task_record_ids)
        )

        new_status = record.get_data().get(Fields.STATUS)
        return ScreenRecordResponse(
            project_id=req.project_id,
            record=ScreenedRecord(
                id=req.record_id,
                decision=req.decision,
                new_status=new_status.name if new_status else target_status.name,
                criteria_decisions=req.criteria_decisions,
            ),
            remaining_count=remaining_count,
            already_decided=already_decided,
        )

    # -- update_screen_decisions --------------------------------------------

    # manual_decision: revises decisions staged (but not yet committed) by
    # screen_record, so records.bib is expected to be dirty.
    @rpc_method(
        name="update_screen_decisions",
        request=UpdateScreenDecisionsRequest,
        response=UpdateScreenDecisionsResponse,
        operation_type=OperationsType.screen,
        writes=True,
        precondition="manual_decision",
    )
    def update_screen_decisions(
        self, req: UpdateScreenDecisionsRequest
    ) -> UpdateScreenDecisionsResponse:
        assert self.review_manager is not None
        if not req.changes:
            raise ValueError("changes parameter is required and must be a non-empty list")

        screen_op = self.op(OperationsType.screen, notify=True)
        records_dict = self.review_manager.dataset.load_records_dict() or {}

        valid_states = {RecordState.rev_included, RecordState.rev_excluded}
        skipped: List[SkippedChange] = []
        updated_ids: List[str] = []

        for change in req.changes:
            if change.record_id not in records_dict:
                skipped.append(
                    SkippedChange(record_id=change.record_id, reason="Record not found")
                )
                continue
            record_dict = records_dict[change.record_id]
            current_status = record_dict.get(Fields.STATUS)
            if current_status not in valid_states:
                skipped.append(
                    SkippedChange(
                        record_id=change.record_id,
                        reason=f"Invalid state: {current_status}",
                    )
                )
                continue
            target = (
                RecordState.rev_included
                if change.decision == "include"
                else RecordState.rev_excluded
            )
            existing_criteria = record_dict.get(Fields.SCREENING_CRITERIA, "NA")
            # Inclusion ignores the criteria passed (screen_op.screen records
            # every criterion as "in"); an exclusion keeps the existing ones
            # unless new ones are given.
            criteria_str = existing_criteria
            if change.decision == "exclude" and change.criteria_decisions is not None:
                criteria_str = _format_criteria_string(change.criteria_decisions)
            if current_status == target and (
                change.decision == "include" or criteria_str == existing_criteria
            ):
                continue

            record = colrev.record.record.Record(record_dict)
            screen_op.screen(
                record=record,
                screen_inclusion=(change.decision == "include"),
                screening_criteria=criteria_str,
            )
            updated_ids.append(change.record_id)

        msg = f"Updated {len(updated_ids)} record(s)"
        if skipped:
            msg += f", skipped {len(skipped)}"

        return UpdateScreenDecisionsResponse(
            project_id=req.project_id,
            changes_count=len(updated_ids),
            skipped=skipped,
            updated_records=updated_ids,
            message=msg,
        )

    # -- include_all_screen -------------------------------------------------

    @rpc_method(
        name="include_all_screen",
        request=IncludeAllScreenRequest,
        response=IncludeAllScreenResponse,
        operation_type=OperationsType.screen,
        writes=True,
    )
    def include_all_screen(
        self, req: IncludeAllScreenRequest
    ) -> IncludeAllScreenResponse:
        assert self.review_manager is not None
        logger.info("Including all records in screen for project %s", req.project_id)
        screen_operation = self.op(OperationsType.screen, notify=False)
        managed_review_utils.require_no_covered_record_to_decide(
            review_manager=self.review_manager, stage="screen"
        )
        screen_operation.include_all_in_screen(persist=False)
        return IncludeAllScreenResponse(
            project_id=req.project_id,
            operation="include_all_screen",
            message="All records included in screen",
        )

def _format_criteria_string(criteria: Dict[str, CriterionValue]) -> str:
    """Format {"criterion1": "in"} as "criterion1=in", dropping undecided ones."""
    parts = [f"{k}={v}" for k, v in criteria.items() if v != "TODO"]
    return ";".join(parts) if parts else "NA"


def _parse_criteria_string(criteria_str: str) -> Dict[str, str]:
    """Parse "criterion1=in;criterion2=out" into a dict."""
    if not criteria_str or criteria_str == "NA":
        return {}
    result: Dict[str, str] = {}
    for part in criteria_str.split(";"):
        if "=" in part:
            key, value = part.split("=", 1)
            result[key.strip()] = value.strip()
    return result
