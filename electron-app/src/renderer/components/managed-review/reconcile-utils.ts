import type { ReconciliationPreviewItem } from '@/types/generated/rpc';

export type ReviewerRole = 'reviewer_a' | 'reviewer_b';
export type ReconcileKind = 'prescreen' | 'screen';

const INCLUDE_STATUSES: Record<ReconcileKind, string> = {
  prescreen: 'rev_prescreen_included',
  screen: 'rev_included',
};

const EXCLUDE_STATUSES: Record<ReconcileKind, string> = {
  prescreen: 'rev_prescreen_excluded',
  screen: 'rev_excluded',
};

/**
 * A reviewer's status on a record they never read: they stopped an
 * ASReview-ranked prescreen before it (`stop_prescreen`). It counts as an
 * exclusion nobody made.
 */
export const NOT_SCREENED_STATUS = 'not_screened';

export function isNotScreened(status: string): boolean {
  return status === NOT_SCREENED_STATUS;
}

export function reviewerStatusMatchesDecision(
  status: string,
  decision: 'include' | 'exclude',
  kind: ReconcileKind,
): boolean {
  const target = decision === 'include' ? INCLUDE_STATUSES[kind] : EXCLUDE_STATUSES[kind];
  return status === target;
}

export function reviewerStatusToDecision(
  status: string,
  kind: ReconcileKind,
): 'include' | 'exclude' | null {
  if (status === INCLUDE_STATUSES[kind]) return 'include';
  if (status === EXCLUDE_STATUSES[kind]) return 'exclude';
  return null;
}

/**
 * The reviewer to side with for a decision. Against an inclusion, the
 * reviewer who never read the record stands for its exclusion: siding with
 * them records it as excluded, by whoever reconciles.
 */
export function selectedReviewerFor(
  item: ReconciliationPreviewItem,
  decision: 'include' | 'exclude',
  kind: ReconcileKind,
): ReviewerRole | null {
  const match =
    item.reviewers.find((reviewer) =>
      reviewerStatusMatchesDecision(reviewer.status, decision, kind),
    ) ??
    (decision === 'exclude'
      ? item.reviewers.find((reviewer) => isNotScreened(reviewer.status))
      : undefined);
  return match ? (match.role as ReviewerRole) : null;
}
