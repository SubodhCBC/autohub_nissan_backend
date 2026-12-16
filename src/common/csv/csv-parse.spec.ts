import { describe, expect, it } from 'vitest';
import { CsvSyntaxError, parseCsv } from './csv-parse.js';

describe('parseCsv', () => {
  it('splits records and fields and reports the line each record starts on', () => {
    expect(parseCsv('a,b,c\r\n1,2,3\n4,,6')).toEqual([
      { line: 1, fields: ['a', 'b', 'c'] },
      { line: 2, fields: ['1', '2', '3'] },
      { line: 3, fields: ['4', '', '6'] },
    ]);
  });

  it('reads quoted values with commas, escaped quotes and line breaks', () => {
    expect(parseCsv('x,"a, ""b""\nc",y\nnext,1,2')).toEqual([
      { line: 1, fields: ['x', 'a, "b"\nc', 'y'] },
      { line: 3, fields: ['next', '1', '2'] },
    ]);
  });

  it('ignores a byte order mark, blank lines and the final line break, and keeps spaces', () => {
    expect(parseCsv('﻿a,b\n\n 1 ,2\n')).toEqual([
      { line: 1, fields: ['a', 'b'] },
      { line: 3, fields: [' 1 ', '2'] },
    ]);
  });

  it('keeps a row of empty values and a trailing empty value', () => {
    expect(parseCsv(',\na,')).toEqual([
      { line: 1, fields: ['', ''] },
      { line: 2, fields: ['a', ''] },
    ]);
    expect(parseCsv('""')).toEqual([{ line: 1, fields: [''] }]);
  });

  it('rejects malformed quoting with the line it is on', () => {
    expect(() => parseCsv('a,b\n1,"open')).toThrow(new CsvSyntaxError('a quoted value is never closed', 2));
    expect(() => parseCsv('a,b\n1,ab"c')).toThrow(/line 2: quote inside a value/);
    expect(() => parseCsv('"a"b,c')).toThrow(/line 1: text after a closing quote/);
  });
});
