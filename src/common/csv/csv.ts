const FORMULA_TRIGGER = /^[=+\-@\t\r]/;

/**
 * Escapes one CSV cell per RFC 4180 and neutralizes spreadsheet formula injection
 * (`=`, `+`, `-`, `@`, tab, CR) on string values.
 */
export function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }

  let raw: string;
  if (value instanceof Date) {
    raw = value.toISOString();
  } else if (typeof value === 'string') {
    raw = value;
  } else if (typeof value === 'boolean' || typeof value === 'bigint') {
    raw = String(value);
  } else if (typeof value === 'object') {
    raw = JSON.stringify(value);
  } else {
    raw = '';
  }
  const safe = FORMULA_TRIGGER.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function toCsvRows(rows: readonly (readonly unknown[])[]): string {
  const lines = rows.map((row) => row.map(csvEscape).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

export function toCsv(headers: readonly string[], rows: readonly (readonly unknown[])[]): string {
  return toCsvRows([headers, ...rows]);
}
