import type { PrescreenAutomationMethod } from '@/types/generated/rpc';

/**
 * The method behind a prescreen's "not screened" exclusions, as a review
 * reports it (PRISMA 2020: "records marked as ineligible by automation
 * tools"): "ASReview 3.1.2, elas_u5, stopped after 50 irrelevant in a row".
 * A round where a reviewer stopped before the rule fired says so:
 * "ASReview 3.1.2, elas_u5, stopping rule 50 irrelevant in a row, stopped
 * before it fired".
 */
export function describeAutomationMethod(method: PrescreenAutomationMethod): string {
  const parts = [method.asreview_version ? `ASReview ${method.asreview_version}` : 'ASReview'];
  if (method.model) parts.push(method.model);
  if (method.stopping_n != null) {
    parts.push(
      method.stopped_early
        ? `stopping rule ${method.stopping_n} irrelevant in a row, stopped before it fired`
        : `stopped after ${method.stopping_n} irrelevant in a row`,
    );
  }
  return parts.join(', ');
}
