import { describe, expect, it } from 'vitest';
import { describeAutomationMethod } from './prescreenAutomation';

describe('describeAutomationMethod', () => {
  it('names the version, the model and the stopping rule', () => {
    expect(
      describeAutomationMethod({
        asreview_version: '3.1.2',
        model: 'elas_u5',
        stopping_rule: 'n_consecutive_irrelevant',
        stopping_n: 50,
        not_screened_count: 12,
      }),
    ).toBe('ASReview 3.1.2, elas_u5, stopped after 50 irrelevant in a row');
  });

  it('says when a reviewer stopped before the rule fired', () => {
    expect(
      describeAutomationMethod({
        asreview_version: '3.1.2',
        model: 'elas_u5',
        stopping_rule: 'n_consecutive_irrelevant',
        stopping_n: 50,
        stopped_early: true,
        not_screened_count: 12,
      }),
    ).toBe('ASReview 3.1.2, elas_u5, stopping rule 50 irrelevant in a row, stopped before it fired');
  });

  it('leaves out what the audit does not record', () => {
    expect(describeAutomationMethod({ not_screened_count: 1 })).toBe('ASReview');
  });
});
