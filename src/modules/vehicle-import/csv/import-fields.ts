import { MIN_REG_YEAR, NPS_HISTORY, NPS_INSPECTION_DEREGISTERED, NPS_WELFARE, currentProgrammeYear, parseAuctionCondition } from '../../vehicles/nps-fields.js';

/**
 * The vehicle list import's fixed table (/admin/upload): its columns, in order, and the checks the
 * browser runs on every edit. The frontend copy is IMPORT_FIELDS in
 * src/app/(main)/(admin)/admin/upload/_components/constants.ts: change both together. The keys are
 * the POST /vehicles/batch field names.
 */
export const IMPORT_FIELD_KEYS = [
  'lotNo',
  'vinChassis',
  'model',
  'modelCode',
  'grade',
  'doors',
  'transmission',
  'color',
  'fuelType',
  'odometerKm',
  'meter',
  'firstRegistration',
  'inspectionExpiry',
  'welfareVehicle',
  'vehicleHistory',
  'auctionCondition',
  'carCostJPY',
  'japanLocation',
  'remarks',
  'memo',
] as const;

export type ImportFieldKey = (typeof IMPORT_FIELD_KEYS)[number];

/** A row's values: every field, as text, or null when empty. */
export type ImportValues = Record<ImportFieldKey, string | null>;

export const IMPORT_TRANSMISSIONS = ['FAT', 'DAT', 'CAT', '5FMT', '5DMT', 'CVT'] as const;
export const IMPORT_FUELS = ['Gasoline', 'Diesel', 'Hybrid', 'Electric'] as const;
export const IMPORT_DOORS = ['2', '3', '4', '5'] as const;

type Check =
  | { readonly kind: 'text'; readonly max: number }
  | { readonly kind: 'options'; readonly options: readonly string[] }
  | { readonly kind: 'whole'; readonly min: number; readonly max: number }
  | { readonly kind: 'yearMonth' }
  | { readonly kind: 'inspection' }
  | { readonly kind: 'auctionCondition' }
  | { readonly kind: 'location' };

export interface ImportField {
  readonly key: ImportFieldKey;
  readonly header: string;
  readonly required: boolean;
  readonly check: Check;
  /** Shown to the column matcher: what the values look like. */
  readonly format: string;
}

const text = (max: number): Check => ({ kind: 'text', max });

export const IMPORT_FIELDS: readonly ImportField[] = [
  { key: 'lotNo', header: 'Lot No.', required: false, check: text(32), format: 'text, at most 32 characters' },
  { key: 'vinChassis', header: 'Chassis No.', required: true, check: text(64), format: 'chassis number, e.g. K13-099647' },
  { key: 'model', header: 'Model', required: true, check: text(120), format: 'Nissan model name, e.g. Note' },
  { key: 'modelCode', header: 'Model code', required: false, check: text(64), format: 'model code, e.g. DBA-E12' },
  { key: 'grade', header: 'Grade', required: true, check: text(120), format: 'trim, e.g. X or Highway Star' },
  { key: 'doors', header: 'Doors', required: false, check: { kind: 'options', options: IMPORT_DOORS }, format: 'number of doors: 2, 3, 4 or 5' },
  {
    key: 'transmission',
    header: 'Transmission',
    required: false,
    check: { kind: 'options', options: IMPORT_TRANSMISSIONS },
    format: `transmission code: ${IMPORT_TRANSMISSIONS.join(', ')}`,
  },
  { key: 'color', header: 'Colour', required: true, check: text(64), format: 'body colour' },
  { key: 'fuelType', header: 'Fuel', required: true, check: { kind: 'options', options: IMPORT_FUELS }, format: IMPORT_FUELS.join(', ') },
  {
    key: 'odometerKm',
    header: 'Mileage (km)',
    required: true,
    check: { kind: 'whole', min: 0, max: 5_000_000 },
    format: 'mileage in km (or in 1,000 km when the header says so)',
  },
  { key: 'meter', header: 'Meter', required: false, check: text(64), format: 'odometer note: replaced, tampered, unknown' },
  { key: 'firstRegistration', header: 'First registration', required: true, check: { kind: 'yearMonth' }, format: 'year and month, e.g. 2018.11 or R4.11' },
  { key: 'inspectionExpiry', header: 'Inspection expiry', required: false, check: { kind: 'inspection' }, format: 'Deregistered or year and month' },
  {
    key: 'welfareVehicle',
    header: 'Welfare vehicle',
    required: false,
    check: { kind: 'options', options: NPS_WELFARE },
    format: NPS_WELFARE.join(' or '),
  },
  {
    key: 'vehicleHistory',
    header: 'Vehicle history',
    required: false,
    check: { kind: 'options', options: NPS_HISTORY },
    format: NPS_HISTORY.join(', '),
  },
  { key: 'auctionCondition', header: 'Auction condition', required: true, check: { kind: 'auctionCondition' }, format: 'auction grade, e.g. 4 BB, 3.5 CC, R CB' },
  {
    key: 'carCostJPY',
    header: 'Asking price (¥)',
    required: true,
    check: { kind: 'whole', min: 1, max: 1_000_000_000 },
    format: 'price in yen (or in ¥1,000 when the header says so)',
  },
  { key: 'japanLocation', header: 'Japan location', required: false, check: { kind: 'location' }, format: 'storage yard in Japan (optional: without one the location charge is 0)' },
  { key: 'remarks', header: 'Remarks', required: false, check: text(500), format: 'free text shown to dealers' },
  { key: 'memo', header: 'Memo (internal)', required: false, check: text(500), format: 'internal free text' },
];

export const FIELD_BY_KEY = new Map(IMPORT_FIELDS.map((f) => [f.key, f]));

export function emptyValues(): ImportValues {
  return Object.fromEntries(IMPORT_FIELD_KEYS.map((k) => [k, null])) as ImportValues;
}

export interface FieldProblem {
  /** A field key, or null for a problem with the whole row. */
  readonly field: ImportFieldKey | null;
  readonly message: string;
}

const number = (n: number) => n.toLocaleString('en-NZ');
const YEAR_MONTH = /^(\d{4})\.(\d{2})$/;

function checkYearMonth(value: string): string | null {
  const m = YEAR_MONTH.exec(value);
  if (!m) return 'YYYY.MM';
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (month < 1 || month > 12) return 'YYYY.MM';
  if (year < MIN_REG_YEAR) return `At least ${MIN_REG_YEAR}.01`;
  if (year > currentProgrammeYear()) return `At most ${currentProgrammeYear()}.12`;
  return null;
}

/** The message for one value, or null when it passes. `locations` are the Settings Japan locations. */
export function checkValue(field: ImportField, value: string | null, locations: readonly string[]): string | null {
  if (value === null || value.trim() === '') return field.required ? 'Required' : null;
  const check = field.check;
  switch (check.kind) {
    case 'text':
      return value.length > check.max ? `At most ${check.max} characters` : null;
    case 'options':
      return check.options.includes(value) ? null : 'Choose a value';
    case 'whole': {
      if (!/^\d+$/.test(value)) return 'Whole number';
      const n = Number(value);
      if (n < check.min) return `At least ${number(check.min)}`;
      if (n > check.max) return `At most ${number(check.max)}`;
      return null;
    }
    case 'yearMonth':
      return checkYearMonth(value);
    case 'inspection':
      if (value === NPS_INSPECTION_DEREGISTERED) return null;
      return YEAR_MONTH.test(value) && Number(value.slice(5)) >= 1 && Number(value.slice(5)) <= 12 ? null : 'Deregistered or YYYY.MM';
    case 'auctionCondition':
      if (value.length > 16) return 'At most 16 characters';
      return parseAuctionCondition(value)?.value === value ? null : 'Grade and condition, e.g. 4 BB or 3.5 CC';
    case 'location':
      return locations.includes(value) ? null : 'Choose a location';
  }
}

/** Every problem in one row's values, in table order. */
export function checkValues(values: ImportValues, locations: readonly string[]): FieldProblem[] {
  const problems: FieldProblem[] = [];
  for (const field of IMPORT_FIELDS) {
    const message = checkValue(field, values[field.key], locations);
    if (message) problems.push({ field: field.key, message });
  }
  return problems;
}

/** Row-level errors for chassis numbers on more than one row, naming the other lines. */
export function duplicateChassisProblems(
  rows: readonly { readonly line: number; readonly vinChassis: string | null }[],
): { problems: Map<number, FieldProblem[]>; duplicates: string[] } {
  const linesByChassis = new Map<string, number[]>();
  for (const row of rows) {
    const key = row.vinChassis?.trim().toUpperCase();
    if (!key) continue;
    linesByChassis.set(key, [...(linesByChassis.get(key) ?? []), row.line]);
  }
  const problems = new Map<number, FieldProblem[]>();
  const duplicates: string[] = [];
  for (const [chassis, lines] of linesByChassis) {
    if (lines.length < 2) continue;
    duplicates.push(chassis);
    for (const line of lines) {
      const others = lines.filter((l) => l !== line);
      problems.set(line, [
        { field: null, message: `Same chassis No. as ${others.length === 1 ? 'row' : 'rows'} ${others.join(', ')}` },
      ]);
    }
  }
  return { problems, duplicates };
}
