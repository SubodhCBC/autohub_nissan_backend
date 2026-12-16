import { CsvSyntaxError, parseCsv } from '../../common/csv/csv-parse.js';
import { compactChassisKey, MAX_VEHICLE_IMAGES } from '../vehicles/chassis-key.js';
import { parseAuctionGrade } from '../vehicles/nps-fields.js';

// Vehicle data file (CSV) that NFS Japan places on the shared drive, as set out in
// "Nissan NZ Used Import Programme: Vehicle Data and Photo File Specification" v1.0 (sections 2, 4, 5).
// The specification has been sent to Nissan Japan: change a rule here only together with it.

/** Column names, exactly as written and in this order (section 2). */
export const NFS_VEHICLE_CSV_COLUMNS = [
  'chassis_number',
  'make',
  'model',
  'grade',
  'model_year',
  'body_type',
  'doors',
  'vehicle_cost_jpy',
  'japan_location',
  'yard_location',
  'odometer_km',
  'colour',
  'transmission',
  'fuel_type',
  'drive_type',
  'engine_cc',
  'auction_grade',
  'interior_grade',
  'exterior_grade',
  'inspection_date',
  'condition_summary',
  'known_defects',
  'photo_count',
  'nfs_reference',
] as const;

export type NfsVehicleCsvColumn = (typeof NFS_VEHICLE_CSV_COLUMNS)[number];

export const MAX_VEHICLES_PER_FILE = 500;
export const MIN_PHOTOS_PER_VEHICLE = 1;
/** Section 3: at least 1, at most 20. The portal's own per-vehicle limit is the same number. */
export const MAX_PHOTOS_PER_VEHICLE = MAX_VEHICLE_IMAGES;
export const MAX_CONDITION_SUMMARY_LENGTH = 500;

export const BODY_TYPES = ['Hatchback', 'Sedan', 'SUV', 'Wagon', 'MPV', 'Van', 'Ute', 'Kei'] as const;
export const JAPAN_LOCATIONS = ['Yokohama', 'Kobe', 'Nagoya', 'Osaka'] as const;
export const TRANSMISSIONS = ['Automatic', 'Manual'] as const;
export const FUEL_TYPES = ['Petrol', 'Diesel', 'Hybrid', 'Plug-in Hybrid', 'Electric'] as const;
export const DRIVE_TYPES = ['2WD', '4WD'] as const;
export const CONDITION_GRADES = ['A', 'B', 'C', 'D', 'E'] as const;

/** Section 4: capital letters, digits and single hyphens between them; nothing else. */
const CHASSIS_NUMBER = /^[A-Z0-9]+(?:-[A-Z0-9]+)*$/;
const PLAIN_DIGITS = /^\d+$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
/** "English text only": Japanese and other CJK script, including full-width forms. */
const CJK_TEXT = /[　-ヿ㐀-䶿一-鿿豈-﫿＀-￯]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;

/** Longest values the `vehicles` table holds (see prisma/schema.prisma). */
const MAX_LENGTH: Partial<Record<NfsVehicleCsvColumn, number>> = {
  chassis_number: 64,
  make: 64,
  model: 120,
  grade: 120,
  colour: 64,
  yard_location: 200,
  nfs_reference: 64,
};
const MAX_KNOWN_DEFECT_LENGTH = 200;
const MAX_INT = 2_147_483_647;
/** Bounds the `vehicles` table checks (vehicles_doors_chk, vehicles_year_chk). */
const MAX_DOORS = 6;
const MIN_MODEL_YEAR = 1990;
const MAX_MODEL_YEAR = 2100;

/** One vehicle that passed every check, in the units and spellings the portal stores. */
export interface NfsVehicleRow {
  /** Line of the file the row starts on (the header is line 1). */
  readonly line: number;
  readonly chassisNumber: string;
  readonly make: string;
  readonly model: string;
  readonly grade: string;
  readonly modelYear: number;
  readonly bodyType: (typeof BODY_TYPES)[number];
  readonly doors: number | null;
  readonly vehicleCostJpy: number;
  readonly japanLocation: (typeof JAPAN_LOCATIONS)[number];
  readonly yardLocation: string | null;
  readonly odometerKm: number;
  readonly colour: string;
  readonly transmission: (typeof TRANSMISSIONS)[number];
  readonly fuelType: (typeof FUEL_TYPES)[number];
  readonly driveType: (typeof DRIVE_TYPES)[number];
  readonly engineCc: number;
  readonly auctionGrade: string | null;
  readonly interiorGrade: (typeof CONDITION_GRADES)[number] | null;
  readonly exteriorGrade: (typeof CONDITION_GRADES)[number] | null;
  /** YYYY-MM-DD. */
  readonly inspectionDate: string | null;
  readonly conditionSummary: string | null;
  readonly knownDefects: readonly string[];
  readonly photoCount: number;
  readonly nfsReference: string | null;
}

export interface NfsFieldError {
  readonly column: NfsVehicleCsvColumn | null;
  readonly message: string;
}

/** A vehicle the batch report lists as rejected; the rest of the batch still loads. */
export interface NfsRejectedRow {
  readonly line: number;
  /** As written in the file, when there was one. */
  readonly chassisNumber: string | null;
  readonly errors: readonly NfsFieldError[];
}

/** A problem that rejects the whole file (section 5, "Whole batch rejected"). */
export interface NfsBatchError {
  readonly line: number | null;
  readonly message: string;
}

export type NfsVehicleCsvResult =
  | { readonly batchRejected: true; readonly batchErrors: readonly NfsBatchError[] }
  | {
      readonly batchRejected: false;
      readonly accepted: readonly NfsVehicleRow[];
      readonly rejected: readonly NfsRejectedRow[];
    };

/**
 * Checks an NFS Japan vehicle data file against the specification.
 *
 * The whole file is rejected when it is not UTF-8 or well-formed CSV, when the header is not the
 * 24 columns in order, when it has no vehicles or more than 500, or when a chassis number appears
 * twice. Otherwise each row is checked on its own: a row with any error is rejected with every
 * error listed, and the rows that pass are returned ready to load.
 */
export function validateNfsVehicleCsv(content: Uint8Array): NfsVehicleCsvResult {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    return rejectBatch(null, 'The file is not UTF-8 encoded. Save it as "CSV UTF-8".');
  }

  let records;
  try {
    records = parseCsv(text);
  } catch (error) {
    if (error instanceof CsvSyntaxError) return rejectBatch(error.line, `The file is not valid CSV: ${error.message}.`);
    throw error;
  }

  const [header, ...rows] = records;
  if (!header) return rejectBatch(null, 'The file is empty.');

  const headerErrors = checkHeader(header.fields);
  if (headerErrors.length > 0) return { batchRejected: true, batchErrors: headerErrors.map((message) => ({ line: 1, message })) };

  if (rows.length === 0) return rejectBatch(null, 'The file has column names but no vehicles.');
  if (rows.length > MAX_VEHICLES_PER_FILE) {
    return rejectBatch(null, `The file has ${rows.length} vehicles; the most allowed in one file is ${MAX_VEHICLES_PER_FILE}.`);
  }

  const duplicates = findDuplicateChassisNumbers(rows);
  if (duplicates.length > 0) return { batchRejected: true, batchErrors: duplicates };

  const accepted: NfsVehicleRow[] = [];
  const rejected: NfsRejectedRow[] = [];
  for (const row of rows) {
    const result = checkRow(row.line, row.fields);
    if ('errors' in result) rejected.push(result);
    else accepted.push(result);
  }
  return { batchRejected: false, accepted, rejected };
}

function rejectBatch(line: number | null, message: string): NfsVehicleCsvResult {
  return { batchRejected: true, batchErrors: [{ line, message }] };
}

function checkHeader(fields: readonly string[]): string[] {
  const names = fields.map((name) => name.trim());
  const expected: readonly string[] = NFS_VEHICLE_CSV_COLUMNS;
  if (names.length === expected.length && names.every((name, i) => name === expected[i])) return [];

  const errors: string[] = [];
  const missing = expected.filter((name) => !names.includes(name));
  const unknown = names.filter((name) => !expected.includes(name));
  if (missing.length > 0) errors.push(`Missing column(s): ${missing.join(', ')}.`);
  if (unknown.length > 0) errors.push(`Unknown column name(s): ${unknown.map((n) => (n === '' ? '(blank)' : n)).join(', ')}.`);
  if (errors.length === 0) {
    errors.push(
      names.length === expected.length
        ? 'The columns are not in the required order.'
        : 'A column name appears more than once.',
    );
  }
  return errors;
}

/**
 * Section 4: two rows with the same chassis number stop the whole batch. Numbers that differ
 * only in case, spaces or hyphens count as the same, because photos and existing listings are
 * matched on that compact form.
 */
function findDuplicateChassisNumbers(rows: readonly { line: number; fields: readonly string[] }[]): NfsBatchError[] {
  const linesByKey = new Map<string, { raw: string; lines: number[] }>();
  for (const row of rows) {
    const raw = (row.fields[0] ?? '').trim();
    const key = compactChassisKey(raw);
    if (!key) continue;
    const entry = linesByKey.get(key);
    if (entry) entry.lines.push(row.line);
    else linesByKey.set(key, { raw, lines: [row.line] });
  }
  return [...linesByKey.values()]
    .filter((entry) => entry.lines.length > 1)
    .map((entry) => ({
      line: entry.lines[0]!,
      message: `Chassis number ${entry.raw} appears more than once (lines ${entry.lines.join(', ')}).`,
    }));
}

function checkRow(line: number, fields: readonly string[]): NfsVehicleRow | NfsRejectedRow {
  const rawChassis = fields[0]?.trim() || null;
  if (fields.length !== NFS_VEHICLE_CSV_COLUMNS.length) {
    return {
      line,
      chassisNumber: rawChassis,
      errors: [
        {
          column: null,
          message: `The row has ${fields.length} values but there are ${NFS_VEHICLE_CSV_COLUMNS.length} columns. Wrap any value that contains a comma in double quotes.`,
        },
      ],
    };
  }

  const errors: NfsFieldError[] = [];
  const value = Object.fromEntries(NFS_VEHICLE_CSV_COLUMNS.map((name, i) => [name, fields[i]!])) as Record<
    NfsVehicleCsvColumn,
    string
  >;
  const fail = (column: NfsVehicleCsvColumn, message: string) => {
    errors.push({ column, message });
    return null;
  };

  /** Trimmed text, null when blank. Reports a missing required value, CJK text and line breaks. */
  const text = (column: NfsVehicleCsvColumn, required: boolean, maxLength = MAX_LENGTH[column]): string | null => {
    const v = value[column].trim();
    if (v === '') return required ? fail(column, 'is required') : null;
    if (CONTROL_CHARS.test(v)) return fail(column, 'must be on one line, without tabs or line breaks');
    if (CJK_TEXT.test(v)) return fail(column, 'must be in English');
    if (maxLength !== undefined && v.length > maxLength) return fail(column, `must be at most ${maxLength} characters`);
    return v;
  };

  const wholeNumber = (column: NfsVehicleCsvColumn, required: boolean, min: number, max: number): number | null => {
    const v = value[column].trim();
    if (v === '') return required ? fail(column, 'is required') : null;
    if (!PLAIN_DIGITS.test(v)) return fail(column, `must be a whole number written as plain digits (no commas, symbols or spaces); got "${v}"`);
    const n = Number(v);
    if (n < min || n > max) return fail(column, `must be between ${min} and ${max}; got ${v}`);
    return n;
  };

  /** Matches an allowed value regardless of case and returns its canonical spelling. */
  const oneOf = <T extends string>(column: NfsVehicleCsvColumn, required: boolean, allowed: readonly T[]): T | null => {
    const v = value[column].trim();
    if (v === '') return required ? fail(column, 'is required') : null;
    const match = allowed.find((a) => a.toLowerCase() === v.toLowerCase());
    return match ?? fail(column, `must be one of ${allowed.join(', ')}; got "${v}"`);
  };

  const chassisNumber = (() => {
    const v = value.chassis_number;
    if (v.trim() === '') return fail('chassis_number', 'is required');
    if (v !== v.trim() || /\s/.test(v)) return fail('chassis_number', 'must not contain spaces');
    if (v !== v.toUpperCase()) return fail('chassis_number', 'must use capital letters only');
    if (!CHASSIS_NUMBER.test(v)) return fail('chassis_number', 'may contain only letters, numbers and hyphens (no /, ., _ or other symbols)');
    if (v.length > MAX_LENGTH.chassis_number!) return fail('chassis_number', `must be at most ${MAX_LENGTH.chassis_number} characters`);
    return v;
  })();

  const make = text('make', true);
  const model = text('model', true);
  const grade = text('grade', true);

  const modelYear = (() => {
    const v = value.model_year.trim();
    if (v === '') return fail('model_year', 'is required');
    if (!/^\d{4}$/.test(v)) return fail('model_year', `must be 4 digits, for example 2023; got "${v}"`);
    const year = Number(v);
    return year >= MIN_MODEL_YEAR && year <= MAX_MODEL_YEAR
      ? year
      : fail('model_year', `must be between ${MIN_MODEL_YEAR} and ${MAX_MODEL_YEAR}; got ${v}`);
  })();

  const bodyType = oneOf('body_type', true, BODY_TYPES);
  const doors = wholeNumber('doors', false, 1, MAX_DOORS);
  const vehicleCostJpy = wholeNumber('vehicle_cost_jpy', true, 1, MAX_INT);
  const japanLocation = oneOf('japan_location', true, JAPAN_LOCATIONS);
  const yardLocation = text('yard_location', false);
  const odometerKm = wholeNumber('odometer_km', true, 0, MAX_INT);
  const colour = text('colour', true);
  const transmission = oneOf('transmission', true, TRANSMISSIONS);
  const fuelType = oneOf('fuel_type', true, FUEL_TYPES);
  const driveType = oneOf('drive_type', true, DRIVE_TYPES);

  const engineCc = (() => {
    const cc = wholeNumber('engine_cc', true, 0, MAX_INT);
    if (cc === null || fuelType === null) return cc;
    if (fuelType === 'Electric' && cc !== 0) return fail('engine_cc', 'must be 0 for a fully electric vehicle');
    if (fuelType !== 'Electric' && cc === 0) return fail('engine_cc', `must be more than 0 for a ${fuelType} vehicle (0 is only for fully electric)`);
    return cc;
  })();

  const auctionGrade = (() => {
    const v = value.auction_grade.trim();
    if (v === '') return null;
    return parseAuctionGrade(v) ?? fail('auction_grade', `must be an auction sheet grade such as 5, 4.5, 4, 3.5, R or RA; got "${v}"`);
  })();

  const interiorGrade = oneOf('interior_grade', false, CONDITION_GRADES);
  const exteriorGrade = oneOf('exterior_grade', false, CONDITION_GRADES);

  const inspectionDate = (() => {
    const v = value.inspection_date.trim();
    if (v === '') return null;
    return isCalendarDate(v) ? v : fail('inspection_date', `must be a real date written YYYY-MM-DD, for example 2026-12-10; got "${v}"`);
  })();

  const conditionSummary = text('condition_summary', false, MAX_CONDITION_SUMMARY_LENGTH);

  const knownDefects = (() => {
    const v = text('known_defects', false, Number.POSITIVE_INFINITY);
    if (v === null) return [];
    const defects = v
      .split('|')
      .map((d) => d.trim())
      .filter(Boolean);
    const tooLong = defects.find((d) => d.length > MAX_KNOWN_DEFECT_LENGTH);
    if (tooLong) {
      fail('known_defects', `each defect must be at most ${MAX_KNOWN_DEFECT_LENGTH} characters`);
      return [];
    }
    return defects;
  })();

  const photoCount = wholeNumber('photo_count', true, MIN_PHOTOS_PER_VEHICLE, MAX_PHOTOS_PER_VEHICLE);
  const nfsReference = text('nfs_reference', false);

  if (errors.length > 0) return { line, chassisNumber: rawChassis, errors };

  // Every required value was checked above; a null here would already have recorded an error.
  return {
    line,
    chassisNumber: chassisNumber!,
    make: make!,
    model: model!,
    grade: grade!,
    modelYear: modelYear!,
    bodyType: bodyType!,
    doors,
    vehicleCostJpy: vehicleCostJpy!,
    japanLocation: japanLocation!,
    yardLocation,
    odometerKm: odometerKm!,
    colour: colour!,
    transmission: transmission!,
    fuelType: fuelType!,
    driveType: driveType!,
    engineCc: engineCc!,
    auctionGrade,
    interiorGrade,
    exteriorGrade,
    inspectionDate,
    conditionSummary,
    knownDefects,
    photoCount: photoCount!,
    nfsReference,
  };
}

function isCalendarDate(value: string): boolean {
  const m = ISO_DATE.exec(value);
  if (!m) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
