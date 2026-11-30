import type { StatusStep, StatusStepState, WorkflowStepInfo } from '../types/project';

/**
 * The ONLY renderer status module.
 *
 * The engine derives per-operation status once (Python:
 * colrev/ui_jsonrpc/framework/operation_graph.py) and ships it in the
 * get_status payload (`status.steps`, `status.search_stale`,
 * `status.next_operation`). Everything here is a pure presentation mapping
 * from that payload plus UI-only inputs (managed-review task role, freeze,
 * reviewer-branch suppression). No view or store may re-derive step status
 * from raw record counts.
 */

export type StepStatus = 'complete' | 'active' | 'warning' | 'pending';

export type StepsByOperation = Record<string, StatusStep>;

export function stepsByOperation(steps: StatusStep[] | null | undefined): StepsByOperation | null {
  if (!steps || steps.length === 0) return null;
  const map: StepsByOperation = {};
  for (const step of steps) map[step.operation] = step;
  return map;
}

export interface StepStatusContext {
  /** Per-operation payload from get_status (`stepsByOperation(status.steps)`). */
  steps: StepsByOperation | null;
  /** From the payload: `status.search_stale`. The renderer stores no independent flag. */
  searchStale: boolean;
  /** From the payload: `status.total_records`. */
  totalRecords: number;
  /** Managed review task-role override (UI-only input). */
  managedStepStatus: StepStatus | null;
  /** Reviewer-branch: steps after the active review step render as pending. */
  suppressCounts: boolean;
  /** Git state behind the Approve step (UI-only input); null while unknown. */
  approval?: ApprovalState | null;
}

export interface ApprovalState {
  /** Commits on the working copy (dev) that the approved version (main) lacks. */
  unapprovedCommits: number;
}

/**
 * The Approve step: where the working copy (dev) becomes the approved version
 * (main), the one a release is cut from. Not an engine operation, so its
 * status comes from git: done while nothing waits for approval, the step in
 * progress once the last pipeline step (data) is done and something does.
 */
export function computeApproveStatus(input: {
  approval: ApprovalState | null;
  dataState: StatusStepState | null;
  totalRecords: number;
}): StepStatus {
  if (!input.approval || input.totalRecords === 0) return 'pending';
  if (input.approval.unapprovedCommits === 0) return 'complete';
  if (input.dataState === 'complete') return 'active';
  return 'pending';
}

// Pure function: no Vue reactivity or store access.
export function computeStepStatus(
  step: WorkflowStepInfo,
  _stepIndex: number,
  _allSteps: WorkflowStepInfo[],
  ctx: StepStatusContext,
): StepStatus {
  const { steps, searchStale, totalRecords, managedStepStatus, suppressCounts } = ctx;

  // Managed review steps take precedence (task-derived status)
  if (managedStepStatus != null) {
    return managedStepStatus;
  }

  if (step.id === 'review_definition') {
    return 'active';
  }

  if (step.id === 'approve') {
    if (searchStale || suppressCounts) return 'pending';
    return computeApproveStatus({
      approval: ctx.approval ?? null,
      dataState: steps?.data?.state ?? null,
      totalRecords,
    });
  }

  if (step.id === 'search') {
    return steps?.search?.state === 'complete' ? 'complete' : 'active';
  }

  if (!steps) return 'pending';
  // Search must be complete before any downstream step can show progress.
  if (searchStale || totalRecords === 0) return 'pending';
  if (suppressCounts) return 'pending';

  const operations = step.operations ?? [step.id];
  const opSteps = operations.map((op) => steps[op]).filter(Boolean) as StatusStep[];
  if (opSteps.length === 0) return 'pending';

  // The pipeline is in progress at one step: the engine says `waiting`, not
  // `in_progress`, for a step whose records sit behind earlier pending work.
  if (opSteps.some((s) => s.state === 'in_progress')) return 'active';
  if (opSteps.every((s) => s.state === 'complete')) return 'complete';
  return 'pending';
}

// ---------------------------------------------------------------------------
// Managed review: sidebar status for prescreen/screen from task state
// ---------------------------------------------------------------------------

export interface ManagedStepInput {
  hasActiveTask: boolean;
  hasCompletedTask: boolean;
  /** The engine's verdict for this review step (payload: steps[kind].state). */
  stepState: StatusStepState | null;
}

export function computeManagedStepStatus(input: ManagedStepInput): StepStatus {
  // A task in flight is work in progress, wherever the rest of the pipeline is.
  if (input.hasActiveTask) return 'active';
  // Records are ready to be launched, and nothing earlier is still pending.
  if (input.stepState === 'in_progress') return 'active';
  // A finished round only stays finished while the pipeline is past it. When
  // new records are still working their way here (a second search batch
  // reopening an earlier step), this step is "not yet" again, like every
  // other step after the one in progress.
  if (input.hasCompletedTask && input.stepState === 'complete') return 'complete';
  return 'pending';
}

// ---------------------------------------------------------------------------
// Managed review: workflow page phase stepper (launch → review → reconcile)
// ---------------------------------------------------------------------------

export type ReviewPhase = 'launch' | 'review' | 'reconcile';

export interface ReviewRoundInput {
  hasActiveTask: boolean;
  hasCompletedTask: boolean;
  /** Records currently eligible for this review kind (payload: steps[kind].pending_records). */
  eligibleCount: number;
}

/**
 * Whether the latest review round is finished.
 *
 * Managed review runs in rounds — launch a task over the eligible records,
 * both reviewers review, reconcile — and a project can need several: a second
 * search batch makes new records eligible after the first round is reconciled.
 * A round is finished once its task is reconciled and nothing new has become
 * eligible since. Treating "a task was ever completed" as finished instead kept
 * every phase ticked (and Reconcile clickable past its gate) while the second
 * round was still being reviewed.
 */
export function isReviewRoundComplete(input: ReviewRoundInput): boolean {
  return !input.hasActiveTask && input.hasCompletedTask && input.eligibleCount === 0;
}

export interface ReviewPhaseContext {
  currentPhase: ReviewPhase;
  hasActiveTask: boolean;
  /** The latest round is finished (see `isReviewRoundComplete`). */
  roundComplete: boolean;
  /** Every reviewer's committed pending_count is zero. */
  allReviewersDone: boolean;
  /** The current user's committed pending_count is zero (null if unknown). */
  myProgressDone: boolean | null;
  /**
   * The user sits on their own reviewer branch and the payload shows no
   * eligible records left in the working tree (decisions not yet committed
   * are visible here before reviewer_progress catches up).
   */
  onOwnBranchNothingEligible: boolean;
}

export function computeReviewPhaseStatus(
  phaseId: ReviewPhase,
  ctx: ReviewPhaseContext,
): 'complete' | 'active' | 'pending' {
  const {
    currentPhase,
    hasActiveTask,
    roundComplete,
    allReviewersDone,
    myProgressDone,
    onOwnBranchNothingEligible,
  } = ctx;

  if (phaseId === 'launch') {
    if (hasActiveTask || roundComplete) return 'complete';
    return currentPhase === 'launch' ? 'active' : 'pending';
  }

  if (phaseId === 'review') {
    if (roundComplete) return 'complete';
    if (hasActiveTask) {
      if (allReviewersDone) return 'complete';
      if (myProgressDone) return 'complete';
      if (onOwnBranchNothingEligible) return 'complete';
      return currentPhase === 'review' ? 'active' : 'pending';
    }
    return 'pending';
  }

  // reconcile
  if (roundComplete) return 'complete';
  if (hasActiveTask && allReviewersDone && currentPhase === 'reconcile') return 'active';
  return 'pending';
}

export interface ReviewPhaseAccess {
  hasActiveTask: boolean;
  roundComplete: boolean;
  /** The current user's work is saved and shared (`useReconcileGate`). */
  reconcileGateOpen: boolean;
}

/** Whether the workflow stepper lets the user open a phase. */
export function canEnterReviewPhase(phaseId: ReviewPhase, access: ReviewPhaseAccess): boolean {
  if (phaseId === 'launch') return true;
  // There is something to review only while a task is in flight, or to look
  // back on once its round is finished. New records waiting for a launch are
  // not reviewable yet: decisions on them must come from reviewer branches.
  if (phaseId === 'review') return access.hasActiveTask || access.roundComplete;
  // Reconciliation reads each reviewer's decisions from the remote, so the
  // current user's must be saved and shared before they head there.
  if (access.roundComplete) return true;
  return access.hasActiveTask && access.reconcileGateOpen;
}

// ---------------------------------------------------------------------------
// Prescreen / Screen page completion
// ---------------------------------------------------------------------------

/**
 * A review step is finished when nothing is pending for it and at least one
 * record has been decided (sits in its output states).
 */
export function isReviewStepComplete(step: StatusStep | null | undefined): boolean {
  return !!step && step.pending_records === 0 && step.processed_records > 0;
}

// ---------------------------------------------------------------------------
// PDFs page stage machine (retrieve → upload → prepare → fix → summary)
// ---------------------------------------------------------------------------

export type PdfStageId = 'retrieve' | 'upload' | 'prepare' | 'fix' | 'summary';
export type PdfStageState = 'locked' | 'active' | 'complete';

export interface PdfCounts {
  prescreenIncluded: number;
  needsRetrieval: number;
  imported: number;
  needsPrep: number;
  prepared: number;
  notAvailable: number;
}

export function derivePdfCounts(steps: StepsByOperation | null): PdfCounts {
  const count = (op: string, state: string) => steps?.[op]?.state_counts?.[state] ?? 0;
  return {
    prescreenIncluded: count('pdf_get', 'rev_prescreen_included'),
    needsRetrieval: count('pdf_get', 'pdf_needs_manual_retrieval'),
    imported: count('pdf_prep', 'pdf_imported'),
    needsPrep: count('pdf_prep', 'pdf_needs_manual_preparation'),
    prepared: count('pdf_prep', 'pdf_prepared'),
    notAvailable: count('pdf_get', 'pdf_not_available'),
  };
}

export function pdfAnyActivity(counts: PdfCounts): boolean {
  return (
    counts.needsRetrieval +
      counts.imported +
      counts.prepared +
      counts.needsPrep +
      counts.notAvailable >
    0
  );
}

export function computePdfStages(
  counts: PdfCounts,
  missingOnDiskCount: number,
): Record<PdfStageId, PdfStageState> {
  if (!pdfAnyActivity(counts)) {
    return {
      retrieve: 'active',
      upload: 'locked',
      prepare: 'locked',
      fix: 'locked',
      summary: 'locked',
    };
  }
  const uploadDone = counts.needsRetrieval === 0;
  const prepareDone = uploadDone && counts.imported === 0;
  const fixDone = prepareDone && counts.needsPrep === 0;
  return {
    retrieve: 'complete',
    upload: uploadDone ? 'complete' : 'active',
    prepare: !uploadDone ? 'locked' : counts.imported === 0 ? 'complete' : 'active',
    fix: !prepareDone ? 'locked' : counts.needsPrep === 0 ? 'complete' : 'active',
    summary: !fixDone ? 'locked' : missingOnDiskCount === 0 ? 'complete' : 'active',
  };
}

export function pdfsAllDone(counts: PdfCounts, missingOnDiskCount: number): boolean {
  return (
    pdfAnyActivity(counts) &&
    counts.needsRetrieval === 0 &&
    counts.imported === 0 &&
    counts.needsPrep === 0 &&
    missingOnDiskCount === 0 &&
    counts.prepared > 0
  );
}

// ---------------------------------------------------------------------------
// Preprocessing page stage completion (load → prep → dedupe)
// ---------------------------------------------------------------------------

export interface PreprocessingStages {
  loadCompleted: boolean;
  prepCompleted: boolean;
  dedupeCompleted: boolean;
}

export function computePreprocessingStages(
  steps: StepsByOperation | null,
  totalRecords: number,
): PreprocessingStages {
  if (!steps) {
    return { loadCompleted: false, prepCompleted: false, dedupeCompleted: false };
  }
  const count = (op: string, state: string) => steps[op]?.state_counts?.[state] ?? 0;
  const loadCompleted = count('load', 'md_retrieved') === 0 && totalRecords > 0;
  // md_needs_manual_preparation is a valid prep outcome (surfaced in a
  // separate "needs attention" bucket) — only md_imported gates prep here.
  const prepCompleted = loadCompleted && count('prep', 'md_imported') === 0;
  const dedupeCompleted = prepCompleted && count('dedupe', 'md_prepared') === 0;
  return { loadCompleted, prepCompleted, dedupeCompleted };
}

// ---------------------------------------------------------------------------
// Next-step routing from the engine's next_operation
// ---------------------------------------------------------------------------

/**
 * Map the engine's `next_operation` (a pipeline operation name) to the UI
 * workflow step that hosts it, using the steps' `operations` metadata.
 */
export function stepForOperation(
  operation: string | null,
  allSteps: WorkflowStepInfo[],
): WorkflowStepInfo | null {
  if (!operation) return null;
  return allSteps.find((s) => (s.operations ?? [s.id]).includes(operation)) ?? null;
}
