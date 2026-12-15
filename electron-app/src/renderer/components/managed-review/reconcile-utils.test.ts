import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import type { ReconciliationPreviewItem } from '@/types/generated/rpc';
import ReviewerAnswersStrip from './ReviewerAnswersStrip.vue';
import { selectedReviewerFor } from './reconcile-utils';

function item(a: string, b: string): ReconciliationPreviewItem {
  return {
    id: 'r1',
    title: 'Title',
    author: 'Author',
    year: '2024',
    status: 'conflict',
    blocked_reasons: [],
    reviewers: [
      { role: 'reviewer_a', github_login: 'alice', branch_name: 'a', status: a, criteria: {}, criteria_string: '' },
      { role: 'reviewer_b', github_login: 'bob', branch_name: 'b', status: b, criteria: {}, criteria_string: '' },
    ],
  } as ReconciliationPreviewItem;
}

describe('selectedReviewerFor', () => {
  it('sides with the reviewer who decided that way', () => {
    const conflict = item('rev_prescreen_included', 'rev_prescreen_excluded');
    expect(selectedReviewerFor(conflict, 'include', 'prescreen')).toBe('reviewer_a');
    expect(selectedReviewerFor(conflict, 'exclude', 'prescreen')).toBe('reviewer_b');
  });

  it('excludes with a reviewer who never read the record', () => {
    const conflict = item('rev_prescreen_included', 'not_screened');
    expect(selectedReviewerFor(conflict, 'exclude', 'prescreen')).toBe('reviewer_b');
    expect(selectedReviewerFor(conflict, 'include', 'prescreen')).toBe('reviewer_a');
  });
});

describe('ReviewerAnswersStrip', () => {
  it('says "Not screened" for a reviewer who stopped before the record, not "Pending"', () => {
    const wrapper = mount(ReviewerAnswersStrip, {
      props: { reviewers: item('rev_prescreen_included', 'not_screened').reviewers, kind: 'prescreen' },
    });
    expect(wrapper.get('[data-testid="reviewer-answer-reviewer_b"]').text()).toContain('Not screened');
    expect(wrapper.get('[data-testid="reviewer-answer-reviewer_a"]').text()).toContain('Include');
  });
});
