import { describe, expect, it } from 'vitest';
import { csvEscape, toCsv } from './csv.js';

describe('csv helper', () => {
  it('escapes quotes, commas, and newlines while preserving finite numbers', () => {
    expect(csvEscape('plain')).toBe('plain');
    expect(csvEscape('a, "b"')).toBe('"a, ""b"""');
    expect(csvEscape(-125.5)).toBe('-125.5');
    expect(csvEscape(null)).toBe('');
  });

  it('neutralizes spreadsheet formula triggers on strings', () => {
    expect(csvEscape('=CMD()')).toBe("'=CMD()");
    expect(csvEscape('+1+1')).toBe("'+1+1");
    expect(csvEscape('-2+3')).toBe("'-2+3");
    expect(csvEscape('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvEscape('\tcmd')).toBe("'\tcmd");
  });

  it('formats CRLF CSV documents with headers', () => {
    expect(toCsv(['col_a', 'col_b'], [['=evil', 42]])).toBe("col_a,col_b\r\n'=evil,42\r\n");
  });
});
