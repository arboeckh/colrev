import { describe, it, expect } from 'vitest';
import { PIPELINE_STEPS, forwardedStates } from './sidebar';
import { WORKFLOW_STEPS } from '../types/project';

describe('PIPELINE_STEPS', () => {
  it('does not include review_definition', () => {
    expect(PIPELINE_STEPS.some((s) => s.id === 'review_definition')).toBe(false);
  });

  it('WORKFLOW_STEPS includes review_definition', () => {
    expect(WORKFLOW_STEPS.some((s) => s.id === 'review_definition')).toBe(true);
  });

  it('contains all pipeline steps in order', () => {
    const ids = PIPELINE_STEPS.map((s) => s.id);
    expect(ids).toEqual(['search', 'preprocessing', 'prescreen', 'pdfs', 'screen', 'data', 'approve']);
  });
});

describe('forwardedStates', () => {
  const step = (id: string) => PIPELINE_STEPS.find((s) => s.id === id)!;

  it('counts the outputs a later step takes, not those that drop records', () => {
    expect(forwardedStates(step('search'))).toEqual(['md_retrieved']);
    expect(forwardedStates(step('prescreen'))).toEqual(['rev_prescreen_included']);
    expect(forwardedStates(step('pdfs'))).toEqual(['pdf_prepared']);
    expect(forwardedStates(step('screen'))).toEqual(['rev_included']);
  });

  it('passes nothing on from data: synthesized records are the result', () => {
    expect(forwardedStates(step('data'))).toEqual([]);
    expect(forwardedStates(step('approve'))).toEqual([]);
  });
});
