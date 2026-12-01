// Project and record type definitions

import type { RecordStateName, RecordPayload } from './generated/rpc';

// Re-export the generated state-name union under the legacy alias so existing
// call sites keep working while we finish the migration to generated types.
export type RecordStatus = RecordStateName;

// The generated `RecordPayload` only types core identity fields and uses
// `[key: string]: unknown` for bib passthrough (matches the backend's
// `extra="allow"` contract). To keep existing components that read
// `record.title`/`record.author`/... compiling, we widen the alias with the
// commonly-read optional string fields. Treat this as a temporary shim
// during the migration to typed call<M>; unknown-typed fields from the
// backend should eventually be narrowed at their call sites.
export type Record = RecordPayload & {
  title?: string;
  author?: string;
  year?: string;
  journal?: string;
  booktitle?: string;
  abstract?: string;
  doi?: string;
  url?: string;
  file?: string;
};

export interface RecordCounts {
  md_retrieved: number;
  md_imported: number;
  md_needs_manual_preparation: number;
  md_prepared: number;
  md_processed: number;
  rev_prescreen_excluded: number;
  rev_prescreen_included: number;
  pdf_needs_manual_retrieval: number;
  pdf_imported: number;
  pdf_not_available: number;
  pdf_needs_manual_preparation: number;
  pdf_prepared: number;
  rev_excluded: number;
  rev_included: number;
  rev_synthesized: number;
  total: number;
}

export interface GitStatus {
  branch: string;
  is_clean: boolean;
  uncommitted_changes: number;
  untracked_files: string[];
  modified_files: string[];
  staged_files: string[];
  ahead: number;
  behind: number;
  main_ahead: number;
  main_behind: number;
  remote_url: string | null;
  last_commit: {
    hash: string;
    message: string;
    author: string;
    date: string;
  } | null;
}

// Overall record counts (records that have ever been in each state)
export interface OverallRecordCounts {
  md_retrieved: number;
  md_imported: number;
  md_prepared: number;
  md_processed: number;
  rev_prescreen_excluded: number;
  rev_prescreen_included: number;
  pdf_not_available: number;
  pdf_imported: number;
  pdf_prepared: number;
  rev_excluded: number;
  rev_included: number;
  rev_synthesized: number;
}

// Server-derived per-step status (engine-owned; see Python
// colrev/ui_jsonrpc/framework/operation_graph.py). One entry for `search`
// plus one per pipeline operation (load, prep, dedupe, prescreen, pdf_get,
// pdf_prep, screen, data).
// `waiting`: records are pending for the step, but an earlier step still has
// pending records — the pipeline is at that earlier step, not this one.
export type StatusStepState = 'locked' | 'ready' | 'in_progress' | 'waiting' | 'complete';

export interface StatusStep {
  operation: string;
  state: StatusStepState;
  runnable: boolean;
  reason: string | null;
  needs_rerun: boolean;
  needs_rerun_reason: string | null;
  pending_records: number;
  processed_records: number;
  processed_ever: number;
  input_states: string[];
  output_states: string[];
  // Current record count per state involved in this operation
  state_counts: globalThis.Record<string, number>;
}

export interface StaleSource {
  platform: string | null;
  filename: string;
  reason: string | null;
}

export interface ProjectStatus {
  project_id?: string;
  path?: string;
  // Overall counts - records that have ever been in each state
  overall: OverallRecordCounts;
  // Currently counts - records currently in each state (this is what we need for workflow progress)
  currently: RecordCounts;
  total_records: number;
  next_operation: string | null;
  // Engine-derived per-step status — the single source of truth for
  // "is this step done / runnable / next" (WP-06).
  steps: StatusStep[];
  // Search staleness, derived server-side. The renderer keeps NO
  // independent staleness flag.
  search_stale: boolean;
  stale_sources: StaleSource[];
  completeness_condition: boolean;
  atomic_steps: number;
  completed_atomic_steps: number;
  has_changes: boolean;
  duplicates_removed: number;
  nr_origins: number;
  screening_statistics: globalThis.Record<string, unknown>;
  // Legacy field for backwards compatibility (maps to 'currently')
  records?: RecordCounts;
}

export interface Project {
  id: string;
  path: string;
  status: ProjectStatus | null;
  settings: ProjectSettings | null;
}

export interface ProjectSettings {
  project: {
    title: string;
    review_type?: string;
    authors: Array<{
      name: string;
      initials: string;
      email?: string;
    }>;
    keywords?: string[];
    protocol?: {
      url?: string;
    };
  };
  sources: SearchSource[];
  search: {
    retrieve_forthcoming: boolean;
  };
  prep: {
    prep_rounds: Array<{
      name: string;
      prep_package_endpoints: Array<{
        endpoint: string;
      }>;
    }>;
  };
  dedupe: {
    dedupe_package_endpoints: Array<{
      endpoint: string;
    }>;
  };
  prescreen: {
    prescreen_package_endpoints: Array<{
      endpoint: string;
    }>;
  };
  pdf_get: {
    pdf_path_type: string;
    pdf_required_for_screen_and_synthesis: boolean;
    pdf_get_package_endpoints: Array<{
      endpoint: string;
    }>;
  };
  pdf_prep: {
    pdf_prep_package_endpoints: Array<{
      endpoint: string;
    }>;
  };
  screen: {
    screen_package_endpoints: Array<{
      endpoint: string;
    }>;
    criteria?: globalThis.Record<string, ScreenCriterion>;
  };
  data: {
    data_package_endpoints: Array<{
      endpoint: string;
    }>;
  };
}

export interface SearchSource {
  endpoint: string;
  search_type: 'API' | 'DB' | 'TOC' | 'BACKWARD_SEARCH' | 'FORWARD_SEARCH' | 'OTHER' | 'FILES' | 'MD';
  search_parameters: globalThis.Record<string, unknown>;
  filename: string;
  search_string?: string;
  search_results_path?: string;
  platform?: string;
  // Per-source staleness metadata
  record_count?: number;
  last_run_timestamp?: string | null;
  is_stale?: boolean;
  stale_reason?: string | null;
}

export interface ScreenCriterion {
  explanation: string;
  comment?: string;
  criterion_type?: 'inclusion_criterion' | 'exclusion_criterion';
}

// Branch delta comparison
export interface BranchDelta {
  base_branch: string;
  current_branch: string;
  source_branch: string;
  new_record_count: number;
  removed_record_count: number;
  changed_record_count: number;
  delta_by_state: globalThis.Record<string, number>;
  /** Current states of the records whose status differs from the approved version. */
  changed_by_state?: globalThis.Record<string, number>;
  source_branch_counts: globalThis.Record<string, number>;
}

// Workflow step definitions
export type WorkflowStep =
  | 'review_definition'
  | 'search'
  | 'preprocessing'
  | 'load'
  | 'prep'
  | 'dedupe'
  | 'prescreen'
  | 'pdf_get'
  | 'pdf_prep'
  | 'pdfs'
  | 'screen'
  | 'data'
  | 'approve';

export interface WorkflowStepInfo {
  id: WorkflowStep;
  label: string;
  description: string;
  route: string;
  // Record states that feed into this step (records waiting for this operation)
  // When all these counts are 0, the step is "complete" (no pending work)
  inputStates: (keyof RecordCounts)[];
  // Record states that indicate this step has processed records
  // Used to determine if the step has ever been run
  outputStates: (keyof RecordCounts)[];
  // Subset of outputStates that represent records dropped out of the workflow
  // (e.g. rev_prescreen_excluded, pdf_not_available, rev_excluded).
  // These count as "processed" but not as "forwarded" to later steps.
  terminalOutputStates?: (keyof RecordCounts)[];
  // Whether this is a grouped/combined step
  isGrouped?: boolean;
  // Sub-steps if this is a grouped step
  subSteps?: WorkflowStep[];
  // Distinguishes gate/lifecycle steps (launch, reconcile) from record-processing steps.
  // Gate steps derive status from managed task state, not record counts.
  stepKind?: 'gate' | 'processing';
  // Links this step to a managed review kind for status derivation
  managedReviewKind?: 'prescreen' | 'screen';
  // Engine operations hosted by this UI step (keys into the status payload's
  // `steps`). Grouped steps list several; defaults to [id] when omitted.
  operations?: string[];
}

export const WORKFLOW_STEPS: WorkflowStepInfo[] = [
  {
    id: 'review_definition',
    label: 'Definition',
    description: 'Define review scope and criteria',
    route: 'review-definition',
    inputStates: [],
    outputStates: [],
  },
  {
    id: 'search',
    label: 'Search',
    description: 'Configure and run searches',
    route: 'search',
    inputStates: [],
    outputStates: ['md_retrieved'],
    operations: ['search'],
  },
  {
    id: 'preprocessing',
    label: 'Preprocessing',
    description: 'Load, prepare, and deduplicate records',
    route: 'preprocessing',
    inputStates: ['md_retrieved', 'md_imported', 'md_needs_manual_preparation', 'md_prepared'],
    outputStates: ['md_processed'],
    operations: ['load', 'prep', 'dedupe'],
  },
  {
    id: 'prescreen',
    label: 'Prescreen',
    description: 'Launch, review, and reconcile abstract screening',
    route: 'prescreen',
    inputStates: ['md_processed'],
    outputStates: ['rev_prescreen_included', 'rev_prescreen_excluded'],
    terminalOutputStates: ['rev_prescreen_excluded'],
    managedReviewKind: 'prescreen',
    operations: ['prescreen'],
  },
  {
    id: 'pdfs',
    label: 'PDFs',
    description: 'Retrieve and prepare PDFs',
    route: 'pdfs',
    inputStates: [
      'rev_prescreen_included',
      'pdf_needs_manual_retrieval',
      'pdf_imported',
      'pdf_needs_manual_preparation',
    ],
    outputStates: ['pdf_prepared', 'pdf_not_available'],
    terminalOutputStates: ['pdf_not_available'],
    operations: ['pdf_get', 'pdf_prep'],
  },
  {
    id: 'screen',
    label: 'Screen',
    description: 'Launch, review, and reconcile full-text screening',
    route: 'screen',
    inputStates: ['pdf_prepared'],
    outputStates: ['rev_included', 'rev_excluded'],
    terminalOutputStates: ['rev_excluded'],
    managedReviewKind: 'screen',
    operations: ['screen'],
  },
  {
    id: 'data',
    label: 'Data',
    description: 'Data extraction',
    route: 'data',
    inputStates: ['rev_included'],
    // Synthesized records are the review's result, not records that dropped
    // out: they count as completed here, so they are not terminal.
    outputStates: ['rev_synthesized'],
    operations: ['data'],
  },
  {
    // Not an engine operation: approving moves the working copy (dev) into
    // the approved version (main), the only version a release is cut from.
    // Its status comes from git (see `computeApproveStatus`).
    id: 'approve',
    label: 'Approve',
    description: 'Approve your changes for the next release',
    route: 'approve',
    inputStates: [],
    outputStates: [],
    operations: [],
  },
];
