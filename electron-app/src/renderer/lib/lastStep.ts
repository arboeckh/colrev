import { PIPELINE_STEPS } from './sidebar';
import type { StepStatus } from './stepStatus';
import type { WorkflowStep } from '../types/project';

/**
 * The step each review was at when it was last open on this computer.
 *
 * Home shows a step for every review, and reading it live would take a
 * `get_status` call per review, which the serial backend makes the list wait
 * for. So an open review notes its step here and home shows that note.
 * Keyed by path: ids repeat across accounts, paths do not.
 */
const STORAGE_KEY = 'colrev:last-steps';

/** The step the review is at, as the sidebar marks it. */
export function currentStepLabel(statusOf: (step: WorkflowStep) => StepStatus): string {
  const statuses = PIPELINE_STEPS.map((step) => ({ label: step.label, status: statusOf(step.id) }));
  const active = statuses.find((s) => s.status === 'active' || s.status === 'warning');
  const next = active ?? statuses.find((s) => s.status !== 'complete');
  return next?.label ?? 'Approved';
}

function readAll(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function writeAll(steps: Record<string, string>): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(steps));
  } catch {
    // Storage full or blocked: home shows no step, nothing else depends on it.
  }
}

export function getLastStep(path: string): string | null {
  const label = readAll()[path];
  return typeof label === 'string' ? label : null;
}

export function rememberLastStep(path: string, label: string): void {
  writeAll({ ...readAll(), [path]: label });
}

/** A review added again under the same path must not inherit the old note. */
export function forgetLastStep(path: string): void {
  const { [path]: _forgotten, ...rest } = readAll();
  writeAll(rest);
}
