/** One CSV record and the 1-based line of the file it starts on. */
export interface CsvRecord {
  readonly line: number;
  readonly fields: readonly string[];
}

/** The text is not well-formed CSV: an unclosed quote, or a quote in the middle of a field. */
export class CsvSyntaxError extends Error {
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(`line ${line}: ${message}`);
    this.name = 'CsvSyntaxError';
  }
}

/**
 * Parses RFC 4180 CSV: comma separated, fields optionally wrapped in double quotes, `""` for a
 * quote inside a quoted field, CRLF, LF or CR line endings, and line breaks allowed inside quotes.
 * A leading UTF-8 byte order mark is ignored. Lines that are completely empty are skipped.
 * Values are returned exactly as written, without trimming.
 *
 * Throws `CsvSyntaxError` for malformed input instead of guessing what was meant.
 */
export function parseCsv(text: string): CsvRecord[] {
  const input = text.startsWith('﻿') ? text.slice(1) : text;
  const records: CsvRecord[] = [];

  let fields: string[] = [];
  let field = '';
  let line = 1;
  let recordLine = 1;
  let inQuotes = false;
  /** The current field began with a quote (so it may only end with one). */
  let quoted = false;
  /** The closing quote of the current field has been read. */
  let closed = false;

  const endField = () => {
    fields.push(field);
    field = '';
    quoted = false;
    closed = false;
  };
  const endRecord = () => {
    const blank = fields.length === 0 && field === '' && !quoted;
    endField();
    if (!blank) records.push({ line: recordLine, fields });
    fields = [];
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;

    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
          closed = true;
        }
      } else {
        if (ch === '\n' || (ch === '\r' && input[i + 1] !== '\n')) line++;
        field += ch;
      }
      continue;
    }

    if (ch === ',') {
      endField();
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') i++;
      endRecord();
      line++;
      recordLine = line;
    } else if (closed) {
      throw new CsvSyntaxError('text after a closing quote; wrap the whole value in quotes', line);
    } else if (ch === '"') {
      if (field !== '' || quoted) {
        throw new CsvSyntaxError('quote inside a value that is not wrapped in quotes', line);
      }
      inQuotes = true;
      quoted = true;
    } else {
      field += ch;
    }
  }

  if (inQuotes) throw new CsvSyntaxError('a quoted value is never closed', recordLine);
  if (field !== '' || fields.length > 0 || quoted) endRecord();
  return records;
}
