import { describe, it, expect } from 'vitest';
import {
  approvalFunnel,
  approvedRecordCount,
  releaseReadiness,
  unapprovedRecordCount,
  unapprovedSubject,
  unapprovedSummary,
} from './approval';
import type { BranchDelta } from '@/types/project';

const delta = (overrides: Partial<BranchDelta>): BranchDelta => ({
  base_branch: 'main',
  current_branch: 'dev',
  source_branch: 'dev',
  new_record_count: 0,
  removed_record_count: 0,
  changed_record_count: 0,
  delta_by_state: {},
  source_branch_counts: {},
  ...overrides,
});

describe('unapprovedSummary', () => {
  it('has nothing to approve without a working copy', () => {
    expect(unapprovedSummary({ hasDevBranch: false, unapprovedCommits: 0, unsavedChanges: 2 })).toEqual({
      kind: 'no-working-copy',
    });
  });

  it('waits for approval when saved work is not in the approved version', () => {
    expect(unapprovedSummary({ hasDevBranch: true, unapprovedCommits: 3, unsavedChanges: 1 })).toEqual({
      kind: 'pending',
      unsavedChanges: 1,
    });
  });

  it('tells unsaved work apart from everything approved', () => {
    expect(unapprovedSummary({ hasDevBranch: true, unapprovedCommits: 0, unsavedChanges: 2 })).toEqual({
      kind: 'unsaved-only',
      unsavedChanges: 2,
    });
    expect(unapprovedSummary({ hasDevBranch: true, unapprovedCommits: 0, unsavedChanges: 0 })).toEqual({
      kind: 'all-approved',
    });
  });
});

describe('unapproved and approved records', () => {
  const some = delta({
    new_record_count: 3,
    changed_record_count: 2,
    removed_record_count: 1,
    source_branch_counts: { md_processed: 6, rev_synthesized: 4 },
  });

  it('counts records that are new, moved on or gone', () => {
    expect(unapprovedRecordCount(some)).toBe(6);
    expect(unapprovedRecordCount(null)).toBeNull();
  });

  it('names records when some wait, and changes otherwise', () => {
    expect(unapprovedSubject(some)).toBe('6 records');
    expect(unapprovedSubject(delta({ new_record_count: 1 }))).toBe('1 record');
    expect(unapprovedSubject(delta({}))).toBe('Changes');
    expect(unapprovedSubject(null)).toBe('Changes');
  });

  it('counts what the approved version holds, at any step', () => {
    expect(approvedRecordCount(some)).toBe(8);
    expect(approvedRecordCount(null)).toBeNull();
  });
});

describe('approvalFunnel', () => {
  it('is null when no record is new', () => {
    expect(approvalFunnel(null)).toBeNull();
    expect(approvalFunnel(delta({}))).toBeNull();
  });

  it('counts how far the new records got', () => {
    const funnel = approvalFunnel(
      delta({
        new_record_count: 5,
        delta_by_state: { rev_prescreen_excluded: 2, rev_excluded: 1, rev_synthesized: 2 },
      }),
    );
    expect(funnel?.stages.map((s) => s.count)).toEqual([5, 3, 2, 2]);
  });
});

describe('releaseReadiness', () => {
  it('is ready when the approved version matches the remote', () => {
    expect(releaseReadiness({ mainAhead: 0, mainBehind: 0 })).toEqual({ ready: true });
  });

  it.each([
    [1, 0, 'not-uploaded'],
    [0, 2, 'behind'],
    [1, 2, 'diverged'],
  ] as const)('mainAhead %i, mainBehind %i: %s', (mainAhead, mainBehind, reason) => {
    expect(releaseReadiness({ mainAhead, mainBehind })).toEqual({ ready: false, reason });
  });
});
