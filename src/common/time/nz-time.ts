/** The programme's calendar: New Zealand (NZST/NZDT). Day and month boundaries follow it, as the portal does. */
export const NZ_TIME_ZONE = 'Pacific/Auckland';

const partsFormat = new Intl.DateTimeFormat('en-NZ', {
  timeZone: NZ_TIME_ZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
});

/** The NZ calendar date (month 0-based) and wall-clock time of an instant. */
export function nzParts(ms: number): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(partsFormat.formatToParts(new Date(ms)).find((p) => p.type === type)?.value);
  return {
    year: get('year'),
    month: get('month') - 1,
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  };
}

/** How far NZ wall-clock time is ahead of UTC at an instant (12 h or 13 h). */
function nzOffsetMs(ms: number): number {
  const p = nzParts(ms);
  const wall = Date.UTC(p.year, p.month, p.day, p.hour, p.minute, p.second);
  return wall - Math.floor(ms / 1000) * 1000;
}

/**
 * The instant NZ local midnight starts on a calendar date (month 0-based; out-of-range days and
 * months roll over, as in Date.UTC). Daylight-saving changes happen at 02:00/03:00, never at
 * midnight, so midnight always exists exactly once.
 */
export function nzMidnight(year: number, month: number, day: number): number {
  const wall = Date.UTC(year, month, day);
  let guess = wall - nzOffsetMs(wall);
  guess = wall - nzOffsetMs(guess);
  return guess;
}

/** `YYYY-MM-DD` read as an NZ calendar date → the instant its NZ midnight starts. */
export function nzMidnightOfIsoDate(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  return nzMidnight(y, m - 1, d);
}

const dayLabel = new Intl.DateTimeFormat('en-NZ', { timeZone: NZ_TIME_ZONE, day: 'numeric', month: 'short', year: 'numeric' });

/** e.g. "1 Dec 2026", in NZ time. */
export function formatNzDay(ms: number): string {
  return dayLabel.format(new Date(ms));
}
