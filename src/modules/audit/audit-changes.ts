/**
 * Before → after values for audit rows. Write sites put `changes` in the row's metadata; the audit
 * API returns them (with readable labels) so a reader sees what a value was and what it became.
 */

/** A display-ready value: objects and lists are flattened to text. */
export type AuditValue = string | number | boolean | null;

export interface AuditChange {
  /** Dot path of the field, e.g. `customsRate` or `pricing.componentBItems[Freight].amountNZD`. */
  readonly field: string;
  readonly from: AuditValue;
  readonly to: AuditValue;
}

/** Keeps one audit row small: a bulk settings edit records the first changes only. */
export const MAX_AUDIT_CHANGES = 100;
const MAX_TEXT = 500;

/**
 * Changes between two rows for the given fields, comparing display values. Fields that are not on
 * both rows (relations, computed values) are skipped.
 */
export function fieldChanges(
  before: object,
  after: object,
  fields: readonly string[],
): AuditChange[] {
  const b = before as Record<string, unknown>;
  const a = after as Record<string, unknown>;
  const changes: AuditChange[] = [];
  for (const field of fields) {
    if (!(field in b) || !(field in a)) continue;
    const from = toAuditValue(b[field]);
    const to = toAuditValue(a[field]);
    if (from !== to) changes.push({ field, from, to });
  }
  return changes.slice(0, MAX_AUDIT_CHANGES);
}

/**
 * Leaf-by-leaf changes between two JSON-like values (settings). Lists of objects with an `id` are
 * matched by id, so a reordered list is not reported as changed and an edited item shows only the
 * field that changed; the item is named by its label, location or name when it has one.
 */
export function deepChanges(before: unknown, after: unknown, path = ''): AuditChange[] {
  const changes: AuditChange[] = [];
  walk(before, after, path, changes);
  return changes.slice(0, MAX_AUDIT_CHANGES);
}

/** Adds `changes` (and a truncation flag) to audit metadata only when something changed. */
export function changesMetadata(changes: readonly AuditChange[]): {
  changes?: Array<{ field: string; from: AuditValue; to: AuditValue }>;
  changesTruncated?: boolean;
} {
  if (changes.length === 0) return {};
  return {
    changes: changes.map((c) => ({ field: c.field, from: c.from, to: c.to })),
    ...(changes.length >= MAX_AUDIT_CHANGES ? { changesTruncated: true } : {}),
  };
}

function walk(before: unknown, after: unknown, path: string, out: AuditChange[]): void {
  if (out.length >= MAX_AUDIT_CHANGES) return;

  if (isKeyedList(before) && isKeyedList(after)) {
    const beforeById = new Map(before.map((item) => [item.id, item]));
    const afterById = new Map(after.map((item) => [item.id, item]));
    for (const item of before) {
      const next = afterById.get(item.id);
      const itemPath = `${path}[${itemName(next ?? item)}]`;
      if (next) walk(item, next, itemPath, out);
      else out.push({ field: itemPath, from: summarise(item), to: null });
    }
    for (const item of after) {
      if (!beforeById.has(item.id)) {
        out.push({ field: `${path}[${itemName(item)}]`, from: null, to: summarise(item) });
      }
    }
    return;
  }

  if (isPlainObject(before) && isPlainObject(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of keys) {
      if (key === 'id') continue;
      walk(before[key], after[key], path ? `${path}.${key}` : key, out);
    }
    return;
  }

  const from = toAuditValue(before);
  const to = toAuditValue(after);
  if (from !== to) out.push({ field: path, from, to });
}

/** A display value for one stored value. Dates without a time are shown as YYYY-MM-DD. */
export function toAuditValue(value: unknown): AuditValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return clip(value);
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) {
    const iso = value.toISOString();
    return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso;
  }
  if (Array.isArray(value)) {
    return value.every((v) => v === null || ['string', 'number', 'boolean'].includes(typeof v))
      ? clip(value.join(', '))
      : clip(JSON.stringify(value));
  }
  // Prisma Decimal and similar value objects print themselves.
  if (typeof value === 'object' && value.constructor?.name === 'Decimal') {
    return (value as { toString(): string }).toString();
  }
  return clip(JSON.stringify(value));
}

function summarise(item: Record<string, unknown>): string {
  const { id: _id, ...rest } = item;
  return clip(
    Object.entries(rest)
      .map(([k, v]) => `${k}: ${toAuditValue(v) ?? '—'}`)
      .join(', '),
  );
}

function itemName(item: Record<string, unknown>): string {
  for (const key of ['label', 'name', 'location', 'dealerLocation']) {
    if (typeof item[key] === 'string' && item[key]) {
      const centre = typeof item.complianceCentreId === 'string' ? `${item.complianceCentreId} → ` : '';
      return `${centre}${item[key]}`;
    }
  }
  if (typeof item.minCarCostJPY === 'number') return `from ¥${item.minCarCostJPY}`;
  return String(item.id);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

function isKeyedList(value: unknown): value is Array<Record<string, unknown> & { id: string }> {
  return (
    Array.isArray(value) &&
    value.every((item) => isPlainObject(item) && typeof item.id === 'string')
  );
}

function clip(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
}

// --- reading back -------------------------------------------------------------------

/** One change as the audit API returns it. */
export interface AuditChangeView extends AuditChange {
  /** Readable name of the field, e.g. "Pricing › Component B items › Freight › Amount (NZD)". */
  readonly label: string;
}

/**
 * The before → after list of one audit row: the recorded `changes`, or, for rows written before
 * changes were recorded, the from/to pairs those rows already kept (status and role changes).
 */
export function auditChangesOf(metadata: unknown): AuditChangeView[] {
  if (!isPlainObject(metadata)) return [];
  const recorded = metadata.changes;
  const changes: AuditChange[] = Array.isArray(recorded)
    ? recorded.filter(isAuditChange)
    : legacyChanges(metadata);
  return changes.map((c) => ({ field: c.field, label: fieldLabel(c.field), from: c.from, to: c.to }));
}

function legacyChanges(m: Record<string, unknown>): AuditChange[] {
  const pairs: Array<[string, unknown, unknown]> = [
    ['status', m.fromStatus, m.toStatus],
    ['status', m.from, m.to],
    ['role', m.roleFrom, m.roleTo],
    ['dealerId', m.dealerFrom, m.dealerTo],
  ];
  return pairs
    .filter(([, from, to]) => (from !== undefined || to !== undefined) && from !== to)
    .map(([field, from, to]) => ({ field, from: toAuditValue(from), to: toAuditValue(to) }));
}

function isAuditChange(value: unknown): value is AuditChange {
  if (!isPlainObject(value) || typeof value.field !== 'string') return false;
  return isAuditValue(value.from) && isAuditValue(value.to);
}

function isAuditValue(value: unknown): value is AuditValue {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value);
}

const FIELD_LABELS: Record<string, string> = {
  jpyPerNzd: 'Exchange rate (JPY per 1 NZD)',
  listingHours: 'Buy Now listing window (hours)',
  termsVersion: 'Terms version',
  componentC: 'Component C',
  componentBItems: 'Component B items',
  complianceCentreId: 'Compliance centre',
  cvsOption: 'CVS option',
  vinChassis: 'VIN / chassis',
  stockId: 'Stock ID',
  dealerId: 'Dealership',
  nissanNz: 'Nissan NZ',
  nissanFinancialServices: 'Nissan Financial Services',
  autohubCc: 'AutoHub CC',
  etaDate: 'ETA date',
  lotNo: 'Lot no.',
};

/** `pricing.componentBItems[Freight].amountNZD` → `Pricing › Component B items › Freight › Amount (NZD)`. */
export function fieldLabel(path: string): string {
  const parts: string[] = [];
  for (const segment of path.split('.')) {
    const match = /^([^[]*)((?:\[[^\]]*\])*)$/.exec(segment);
    const key = match?.[1] ?? segment;
    if (key) parts.push(keyLabel(key));
    for (const item of (match?.[2] ?? '').matchAll(/\[([^\]]*)\]/g)) parts.push(item[1] ?? '');
  }
  return parts.join(' › ');
}

function keyLabel(key: string): string {
  const known = FIELD_LABELS[key];
  if (known) return known;
  const unit = /^(.+?)(NZD|JPY)$/.exec(key);
  const base = unit ? unit[1]! : key;
  const words = base
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .toLowerCase();
  const text = words.charAt(0).toUpperCase() + words.slice(1);
  return unit ? `${text} (${unit[2]})` : text;
}
