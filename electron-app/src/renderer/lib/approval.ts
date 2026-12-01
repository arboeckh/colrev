/**
 * Approving and releasing, as the Approve and Release pages present them.
 *
 * Work happens on the working copy (the `dev` branch). Approving merges it into
 * the approved version (`main`); a release tags the approved version. So only
 * approved work can ever be released. Pure functions, no store access.
 */
import type { BranchDelta } from '@/types/project';

export type UnapprovedSummary =
  /** No `dev` branch: the approved version is all there is. */
  | { kind: 'no-working-copy' }
  /** Saved work on the working copy that the approved version lacks. */
  | { kind: 'pending'; unsavedChanges: number }
  /** Nothing saved waits, but there are unsaved changes. */
  | { kind: 'unsaved-only'; unsavedChanges: number }
  | { kind: 'all-approved' };

export function unapprovedSummary(input: {
  hasDevBranch: boolean;
  unapprovedCommits: number;
  unsavedChanges: number;
}): UnapprovedSummary {
  if (!input.hasDevBranch) return { kind: 'no-working-copy' };
  if (input.unapprovedCommits > 0) {
    return { kind: 'pending', unsavedChanges: input.unsavedChanges };
  }
  if (input.unsavedChanges > 0) {
    return { kind: 'unsaved-only', unsavedChanges: input.unsavedChanges };
  }
  return { kind: 'all-approved' };
}

/**
 * Records that are new, moved on or gone since the approved version; null while
 * unknown. This, not the number of commits, is what the pages call unapproved:
 * a commit is how work is saved, and means nothing to whoever approves it.
 */
export function unapprovedRecordCount(delta: BranchDelta | null): number | null {
  if (!delta) return null;
  return delta.new_record_count + delta.changed_record_count + delta.removed_record_count;
}

/**
 * The unapproved work, named: "129 records", or "Changes" when no record moved
 * (settings, the definition, record details) or the count is not known.
 */
export function unapprovedSubject(delta: BranchDelta | null): string {
  const count = unapprovedRecordCount(delta);
  if (!count) return 'Changes';
  return `${count} record${count !== 1 ? 's' : ''}`;
}

/** Records the approved version holds; null while unknown. */
export function approvedRecordCount(delta: BranchDelta | null): number | null {
  if (!delta) return null;
  const working = Object.values(delta.source_branch_counts).reduce((sum, n) => sum + n, 0);
  return working - delta.new_record_count + delta.removed_record_count;
}

// Records that got past each gate, by the state they are in now. A record
// excluded at screen got past prescreen.
const PRESCREEN_PASSED = [
  'rev_prescreen_included',
  'pdf_needs_manual_retrieval',
  'pdf_imported',
  'pdf_not_available',
  'pdf_needs_manual_preparation',
  'pdf_prepared',
  'rev_included',
  'rev_excluded',
  'rev_synthesized',
];
const SCREEN_PASSED = ['rev_included', 'rev_synthesized'];
const DATA_EXTRACTED = ['rev_synthesized'];

/**
 * Records that have passed every step and wait at Approve: the new or changed
 * records in the Data step's output, the same records the sidebar counts as
 * completed at Data. Null while unknown.
 *
 * Fewer than `unapprovedRecordCount`: that also counts the records still on
 * their way through the earlier steps and those excluded, which approving
 * takes along but which have not reached Approve.
 */
export function readyToApproveCount(delta: BranchDelta | null): number | null {
  if (!delta) return null;
  return DATA_EXTRACTED.reduce(
    (total, s) => total + (delta.delta_by_state[s] ?? 0) + (delta.changed_by_state?.[s] ?? 0),
    0,
  );
}

/** "3 records", for the records that wait at Approve; null when none do or it is not known. */
export function readyToApproveSubject(delta: BranchDelta | null): string | null {
  const count = readyToApproveCount(delta);
  if (!count) return null;
  return `${count} record${count !== 1 ? 's' : ''}`;
}

export interface ApprovalFunnel {
  newRecords: number;
  stages: { label: string; count: number }[];
}

/** How far the records not yet in the approved version got; null when there are none. */
export function approvalFunnel(delta: BranchDelta | null): ApprovalFunnel | null {
  if (!delta || delta.new_record_count === 0) return null;
  const sum = (states: string[]) =>
    states.reduce((total, s) => total + (delta.delta_by_state[s] ?? 0), 0);
  return {
    newRecords: delta.new_record_count,
    stages: [
      { label: 'Searched', count: delta.new_record_count },
      { label: 'Prescreened', count: sum(PRESCREEN_PASSED) },
      { label: 'Screened', count: sum(SCREEN_PASSED) },
      { label: 'Synthesized', count: sum(DATA_EXTRACTED) },
    ],
  };
}

export type ReleaseReadiness =
  | { ready: true }
  | {
      ready: false;
      /**
       * `not-uploaded`: the last approval is on this computer only, so a
       * release would tag a version collaborators cannot see.
       * `behind`: a collaborator approved a newer version; release from that.
       * `diverged`: both happened.
       */
      reason: 'not-uploaded' | 'behind' | 'diverged';
    };

/** Whether a release can be cut from the local approved version (`main`). */
export function releaseReadiness(input: { mainAhead: number; mainBehind: number }): ReleaseReadiness {
  if (input.mainAhead > 0 && input.mainBehind > 0) return { ready: false, reason: 'diverged' };
  if (input.mainAhead > 0) return { ready: false, reason: 'not-uploaded' };
  if (input.mainBehind > 0) return { ready: false, reason: 'behind' };
  return { ready: true };
}
