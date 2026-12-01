import { beforeEach, describe, expect, it, vi } from 'vitest';
import { currentStepLabel, forgetLastStep, getLastStep, rememberLastStep } from './lastStep';
import type { StepStatus } from './stepStatus';
import type { WorkflowStep } from '../types/project';

const statuses = (map: Partial<Record<WorkflowStep, StepStatus>>, rest: StepStatus) => (id: WorkflowStep) =>
  map[id] ?? rest;

let stored: Record<string, string>;
beforeEach(() => {
  stored = {};
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => stored[k] ?? null,
    setItem: (k: string, v: string) => void (stored[k] = v),
  });
});

describe('currentStepLabel', () => {
  it('is the step in progress', () => {
    expect(
      currentStepLabel(statuses({ search: 'complete', preprocessing: 'complete', prescreen: 'active' }, 'pending')),
    ).toBe('Prescreen');
  });

  it('is the first step not done when none is in progress', () => {
    expect(currentStepLabel(statuses({ search: 'complete' }, 'pending'))).toBe('Preprocessing');
  });

  it('says approved once every step is done', () => {
    expect(currentStepLabel(statuses({}, 'complete'))).toBe('Approved');
  });
});

describe('the remembered step', () => {
  it('is kept per path and can be forgotten', () => {
    rememberLastStep('/a/lit-review', 'Prescreen');
    rememberLastStep('/b/lit-review', 'Data');
    forgetLastStep('/a/lit-review');
    expect(getLastStep('/a/lit-review')).toBeNull();
    expect(getLastStep('/b/lit-review')).toBe('Data');
  });

  it('survives unreadable or blocked storage', () => {
    stored['colrev:last-steps'] = '{broken';
    expect(getLastStep('/a')).toBeNull();
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
    });
    expect(() => rememberLastStep('/a', 'Data')).not.toThrow();
    expect(getLastStep('/a')).toBeNull();
  });
});
