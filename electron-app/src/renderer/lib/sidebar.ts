import { WORKFLOW_STEPS, type RecordCounts, type WorkflowStepInfo } from '../types/project';

export const PIPELINE_STEPS = WORKFLOW_STEPS.filter((s) => s.id !== 'review_definition');

/**
 * The states in which a step has passed records on to a later step: its
 * outputs that a later pipeline step takes as input. The sidebar's "completed
 * at this step" count sums them.
 *
 * Outputs that drop records (terminal) are not passed on, and neither is the
 * last record step's output (data: synthesized), which no step takes: those
 * records are the review's result. Counting them showed a permanent "+n" on
 * Data, the look of records not approved yet, after everything was approved.
 */
export function forwardedStates(step: WorkflowStepInfo): (keyof RecordCounts)[] {
  const index = PIPELINE_STEPS.findIndex((s) => s.id === step.id);
  if (index === -1) return [];
  const terminal = new Set(step.terminalOutputStates ?? []);
  const takenLater = new Set(PIPELINE_STEPS.slice(index + 1).flatMap((s) => s.inputStates));
  return step.outputStates.filter((s) => !terminal.has(s) && takenLater.has(s));
}
