import { describe, expect, it } from 'vitest';
import { formatNzDay, nzMidnight, nzMidnightOfIsoDate, nzParts } from './nz-time.js';

describe('NZ calendar helpers', () => {
  it('finds NZ midnight in summer (NZDT, UTC+13) and winter (NZST, UTC+12)', () => {
    expect(new Date(nzMidnightOfIsoDate('2026-12-14')).toISOString()).toBe('2026-12-13T11:00:00.000Z');
    expect(new Date(nzMidnightOfIsoDate('2026-07-01')).toISOString()).toBe('2026-06-30T12:00:00.000Z');
  });

  it('handles the daylight-saving change days', () => {
    // NZDT starts on 27 Sep 2026 and ends on 5 Apr 2026: midnight is still the start of the day.
    expect(new Date(nzMidnight(2026, 8, 27)).toISOString()).toBe('2026-09-26T12:00:00.000Z');
    expect(new Date(nzMidnight(2026, 8, 28)).toISOString()).toBe('2026-09-27T11:00:00.000Z');
    expect(new Date(nzMidnight(2026, 3, 5)).toISOString()).toBe('2026-04-04T11:00:00.000Z');
    expect(new Date(nzMidnight(2026, 3, 6)).toISOString()).toBe('2026-04-05T12:00:00.000Z');
  });

  it('rolls months over and reads instants in NZ time', () => {
    expect(nzMidnight(2026, 12, 1)).toBe(nzMidnight(2027, 0, 1));
    expect(nzParts(Date.parse('2026-11-30T12:30:00Z'))).toMatchObject({ year: 2026, month: 11, day: 1 });
    expect(formatNzDay(Date.parse('2026-11-30T12:30:00Z'))).toBe('1 Dec 2026');
  });
});
