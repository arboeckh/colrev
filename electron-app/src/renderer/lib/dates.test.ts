import { describe, expect, it } from 'vitest';
import { formatDay, formatFullDate } from './dates';

const now = new Date(2026, 11, 1, 9, 0);
const at = (...args: [number, number, number, number?]) => new Date(...args).toISOString();

describe('formatDay', () => {
  it('counts calendar days, not 24-hour spans', () => {
    expect(formatDay(at(2026, 11, 1, 0), now)).toBe('Today');
    expect(formatDay(at(2026, 10, 30, 23), now)).toBe('Yesterday');
    expect(formatDay(at(2026, 10, 25, 8), now)).toBe('6 days ago');
  });

  it('names the date past a week, with the year once it differs', () => {
    expect(formatDay(at(2026, 10, 24), now)).not.toMatch(/ago|2026/);
    expect(formatDay(at(2025, 10, 24), now)).toContain('2025');
  });

  it('reads a clock running ahead as today, and no date as a dash', () => {
    expect(formatDay(at(2026, 11, 3), now)).toBe('Today');
    expect(formatDay(null, now)).toBe('–');
    expect(formatDay('not a date', now)).toBe('–');
    expect(formatFullDate('not a date')).toBeUndefined();
  });
});
