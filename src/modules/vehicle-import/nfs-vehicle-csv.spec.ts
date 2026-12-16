import { describe, expect, it } from 'vitest';
import {
  MAX_VEHICLES_PER_FILE,
  NFS_VEHICLE_CSV_COLUMNS,
  validateNfsVehicleCsv,
  type NfsRejectedRow,
  type NfsVehicleCsvResult,
} from './nfs-vehicle-csv.js';

const HEADER = NFS_VEHICLE_CSV_COLUMNS.join(',');

/** The sample batch sent with the specification (docs/vehicles_2026-12-16_B01.csv). */
const SAMPLE_BATCH = `${HEADER}
E13-051829,Nissan,Note e-Power,X FOUR,2023,Hatchback,5,1500000,Yokohama,Yokohama Yard Bay 3,24500,Brilliant White Pearl,Automatic,Hybrid,4WD,1198,4.5,B,B,2026-12-08,"Clean vehicle, full service history",Minor scratch rear bumper | Stone chips on bonnet,10,NFS-JP-88231
P15-284910,Nissan,Kicks e-Power,X FOUR,2022,SUV,5,2190000,Yokohama,,24900,Sunlight Yellow,Automatic,Hybrid,4WD,1198,4.5,A,A,2026-12-07,Excellent condition,,8,NFS-JP-88232
ZE1-112408,Nissan,Leaf,e+ G,2021,Hatchback,5,1650000,Kobe,Kobe Yard Bay 1,29500,Pearl White,Automatic,Electric,2WD,0,4,B,B,2026-12-06,Battery health 11 bars,Small dent driver door,12,NFS-JP-88233
SNT33-007215,Nissan,X-Trail e-Power,G e-4ORCE,2023,SUV,5,3250000,Nagoya,,19800,Diamond Black,Automatic,Hybrid,4WD,1497,5,A,A,2026-12-09,"As new, one owner",,11,
GC28-104552,Nissan,Serena e-Power,Highway Star V,2021,MPV,5,1980000,Osaka,Osaka Yard Bay 7,36800,Brilliant Silver,Automatic,Hybrid,2WD,1198,3.5,C,B,2026-12-05,Average condition for age,Wear on driver seat | Scuffs on rear bumper | Chip in windscreen,9,NFS-JP-88235
`;

const VALID_ROW: Record<string, string> = {
  chassis_number: 'E13-051829',
  make: 'Nissan',
  model: 'Note e-Power',
  grade: 'X FOUR',
  model_year: '2023',
  body_type: 'Hatchback',
  doors: '5',
  vehicle_cost_jpy: '1500000',
  japan_location: 'Yokohama',
  yard_location: '',
  odometer_km: '24500',
  colour: 'Brilliant White Pearl',
  transmission: 'Automatic',
  fuel_type: 'Hybrid',
  drive_type: '4WD',
  engine_cc: '1198',
  auction_grade: '',
  interior_grade: '',
  exterior_grade: '',
  inspection_date: '',
  condition_summary: '',
  known_defects: '',
  photo_count: '3',
  nfs_reference: '',
};

const quote = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const rowLine = (overrides: Record<string, string> = {}) =>
  NFS_VEHICLE_CSV_COLUMNS.map((c) => quote(overrides[c] ?? VALID_ROW[c]!)).join(',');
const file = (...lines: string[]) => new TextEncoder().encode(`${lines.join('\r\n')}\r\n`);

function loaded(result: NfsVehicleCsvResult) {
  if (result.batchRejected) throw new Error(`batch rejected: ${JSON.stringify(result.batchErrors)}`);
  return result;
}

/** The errors of the only (rejected) row in a one-vehicle file. */
function rowErrors(overrides: Record<string, string>): NfsRejectedRow['errors'] {
  const { accepted, rejected } = loaded(validateNfsVehicleCsv(file(HEADER, rowLine(overrides))));
  expect(accepted).toHaveLength(0);
  expect(rejected).toHaveLength(1);
  return rejected[0]!.errors;
}

function batchMessages(content: Uint8Array): string[] {
  const result = validateNfsVehicleCsv(content);
  if (!result.batchRejected) throw new Error('expected the whole batch to be rejected');
  return result.batchErrors.map((e) => e.message);
}

describe('validateNfsVehicleCsv', () => {
  it('accepts every vehicle of the sample batch, typed and normalized', () => {
    const { accepted, rejected } = loaded(validateNfsVehicleCsv(new TextEncoder().encode(SAMPLE_BATCH)));
    expect(rejected).toEqual([]);
    expect(accepted.map((v) => v.chassisNumber)).toEqual([
      'E13-051829',
      'P15-284910',
      'ZE1-112408',
      'SNT33-007215',
      'GC28-104552',
    ]);
    expect(accepted[0]).toEqual({
      line: 2,
      chassisNumber: 'E13-051829',
      make: 'Nissan',
      model: 'Note e-Power',
      grade: 'X FOUR',
      modelYear: 2023,
      bodyType: 'Hatchback',
      doors: 5,
      vehicleCostJpy: 1_500_000,
      japanLocation: 'Yokohama',
      yardLocation: 'Yokohama Yard Bay 3',
      odometerKm: 24_500,
      colour: 'Brilliant White Pearl',
      transmission: 'Automatic',
      fuelType: 'Hybrid',
      driveType: '4WD',
      engineCc: 1198,
      auctionGrade: '4.5',
      interiorGrade: 'B',
      exteriorGrade: 'B',
      inspectionDate: '2026-12-08',
      conditionSummary: 'Clean vehicle, full service history',
      knownDefects: ['Minor scratch rear bumper', 'Stone chips on bonnet'],
      photoCount: 10,
      nfsReference: 'NFS-JP-88231',
    });
    expect(accepted[1]).toMatchObject({ yardLocation: null, knownDefects: [] });
    expect(accepted[2]).toMatchObject({ fuelType: 'Electric', engineCc: 0 });
    expect(accepted[3]).toMatchObject({ nfsReference: null });
  });

  it('accepts a byte order mark, any letter case in listed values, and spaces around values', () => {
    const content = new TextEncoder().encode(
      `﻿${HEADER}\n${rowLine({ body_type: 'suv', japan_location: ' kobe ', fuel_type: 'plug-in hybrid', drive_type: '2wd', interior_grade: 'a', auction_grade: 'ra' })}\n`,
    );
    const { accepted } = loaded(validateNfsVehicleCsv(content));
    expect(accepted[0]).toMatchObject({
      bodyType: 'SUV',
      japanLocation: 'Kobe',
      fuelType: 'Plug-in Hybrid',
      driveType: '2WD',
      interiorGrade: 'A',
      auctionGrade: 'RA',
    });
  });

  describe('rejects the whole batch', () => {
    it('when the file is not UTF-8', () => {
      // "Yokohama" followed by a lone 0xFF byte, as a Shift-JIS or ANSI export might write it.
      const bytes = new Uint8Array([...new TextEncoder().encode(`${HEADER}\nYokohama`), 0xff]);
      expect(batchMessages(bytes)).toEqual(['The file is not UTF-8 encoded. Save it as "CSV UTF-8".']);
    });

    it('when the file is empty or has no vehicles', () => {
      expect(batchMessages(new Uint8Array())).toEqual(['The file is empty.']);
      expect(batchMessages(file(HEADER))).toEqual(['The file has column names but no vehicles.']);
    });

    it('when a column is missing, misnamed or out of order', () => {
      const missing = NFS_VEHICLE_CSV_COLUMNS.filter((c) => c !== 'photo_count').join(',');
      expect(batchMessages(file(missing, rowLine()))).toEqual(['Missing column(s): photo_count.']);

      const renamed = HEADER.replace('colour', 'color');
      expect(batchMessages(file(renamed, rowLine()))).toEqual(['Missing column(s): colour.', 'Unknown column name(s): color.']);

      const swapped = HEADER.replace('make,model', 'model,make');
      expect(batchMessages(file(swapped, rowLine()))).toEqual(['The columns are not in the required order.']);

      expect(batchMessages(file(`${HEADER},make`, rowLine()))).toEqual(['A column name appears more than once.']);
    });

    it('when a chassis number appears twice, including written differently', () => {
      const messages = batchMessages(
        file(
          HEADER,
          rowLine(),
          rowLine({ chassis_number: 'P15-284910' }),
          rowLine({ chassis_number: 'E13051829' }),
        ),
      );
      expect(messages).toEqual(['Chassis number E13-051829 appears more than once (lines 2, 4).']);
    });

    it('when the file has more than 500 vehicles', () => {
      const rows = Array.from({ length: MAX_VEHICLES_PER_FILE + 1 }, (_, i) => rowLine({ chassis_number: `E13-${String(i).padStart(6, '0')}` }));
      expect(batchMessages(file(HEADER, ...rows))).toEqual([`The file has 501 vehicles; the most allowed in one file is 500.`]);
    });

    it('when the CSV quoting is broken', () => {
      expect(batchMessages(file(HEADER, `${rowLine()},"unclosed`))).toEqual([
        'The file is not valid CSV: line 2: a quoted value is never closed.',
      ]);
    });
  });

  describe('rejects only the vehicle', () => {
    it('when a required value is missing, listing every problem in the row', () => {
      expect(rowErrors({ model: '', odometer_km: ' ', photo_count: '' })).toEqual([
        { column: 'model', message: 'is required' },
        { column: 'odometer_km', message: 'is required' },
        { column: 'photo_count', message: 'is required' },
      ]);
    });

    it('when numbers have currency symbols, commas, decimals or signs', () => {
      for (const cost of ['¥1,500,000', '1500000.00', '-5', '1 500 000']) {
        expect(rowErrors({ vehicle_cost_jpy: cost })[0]).toMatchObject({ column: 'vehicle_cost_jpy' });
      }
      expect(rowErrors({ vehicle_cost_jpy: '0' })[0]!.message).toBe('must be between 1 and 2147483647; got 0');
    });

    it('when a value is not one of the allowed values', () => {
      expect(rowErrors({ body_type: 'Coupe' })).toEqual([
        { column: 'body_type', message: 'must be one of Hatchback, Sedan, SUV, Wagon, MPV, Van, Ute, Kei; got "Coupe"' },
      ]);
      expect(rowErrors({ japan_location: 'Tokyo' })[0]).toMatchObject({ column: 'japan_location' });
      expect(rowErrors({ transmission: 'CVT' })[0]).toMatchObject({ column: 'transmission' });
      expect(rowErrors({ fuel_type: 'Gasoline' })[0]).toMatchObject({ column: 'fuel_type' });
      expect(rowErrors({ drive_type: 'AWD' })[0]).toMatchObject({ column: 'drive_type' });
      expect(rowErrors({ exterior_grade: 'F' })[0]).toMatchObject({ column: 'exterior_grade' });
      expect(rowErrors({ auction_grade: 'X' })[0]).toMatchObject({ column: 'auction_grade' });
    });

    it('when the chassis number breaks the section 4 rules', () => {
      expect(rowErrors({ chassis_number: 'e13-051829' })).toEqual([{ column: 'chassis_number', message: 'must use capital letters only' }]);
      expect(rowErrors({ chassis_number: ' E13-051829' })[0]!.message).toBe('must not contain spaces');
      expect(rowErrors({ chassis_number: 'E13 051829' })[0]!.message).toBe('must not contain spaces');
      for (const bad of ['E13_051829', 'E13/051829', 'E13.051829', 'E13--051829', '-E13051829']) {
        expect(rowErrors({ chassis_number: bad })[0]!.message).toMatch(/only letters, numbers and hyphens/);
      }
    });

    it('when engine_cc does not fit the fuel type', () => {
      expect(rowErrors({ fuel_type: 'Electric', engine_cc: '1198' })).toEqual([
        { column: 'engine_cc', message: 'must be 0 for a fully electric vehicle' },
      ]);
      expect(rowErrors({ engine_cc: '0' })[0]!.message).toMatch(/must be more than 0 for a Hybrid vehicle/);
    });

    it('when dates are not real YYYY-MM-DD dates', () => {
      for (const date of ['08/12/2026', '2026-12-8', '2026-02-30', '2026-13-01']) {
        expect(rowErrors({ inspection_date: date })[0]).toMatchObject({ column: 'inspection_date' });
      }
      expect(rowErrors({ model_year: '23' })[0]).toMatchObject({ column: 'model_year' });
      expect(rowErrors({ model_year: '1985' })[0]!.message).toBe('must be between 1990 and 2100; got 1985');
    });

    it('when doors is outside what the vehicles table holds', () => {
      expect(rowErrors({ doors: '7' })[0]!.message).toBe('must be between 1 and 6; got 7');
    });

    it('when photo_count is outside 1 to 20', () => {
      expect(rowErrors({ photo_count: '0' })[0]!.message).toBe('must be between 1 and 20; got 0');
      expect(rowErrors({ photo_count: '21' })[0]!.message).toBe('must be between 1 and 20; got 21');
    });

    it('when text is not English, spans lines or is too long', () => {
      expect(rowErrors({ colour: 'パールホワイト' })).toEqual([{ column: 'colour', message: 'must be in English' }]);
      expect(rowErrors({ condition_summary: 'Clean\nvehicle' })[0]!.message).toMatch(/must be on one line/);
      expect(rowErrors({ condition_summary: 'x'.repeat(501) })[0]!.message).toBe('must be at most 500 characters');
    });

    it('when the row has the wrong number of values, and keeps the other rows', () => {
      const { accepted, rejected } = loaded(
        validateNfsVehicleCsv(file(HEADER, rowLine({ chassis_number: 'P15-284910' }), `${rowLine()},extra`)),
      );
      expect(accepted.map((v) => v.chassisNumber)).toEqual(['P15-284910']);
      expect(rejected).toEqual([
        {
          line: 3,
          chassisNumber: 'E13-051829',
          errors: [
            {
              column: null,
              message: 'The row has 25 values but there are 24 columns. Wrap any value that contains a comma in double quotes.',
            },
          ],
        },
      ]);
    });
  });

  it('splits known defects on the vertical bar and drops empty parts', () => {
    const { accepted } = loaded(validateNfsVehicleCsv(file(HEADER, rowLine({ known_defects: ' Dent | | Scratch |' }))));
    expect(accepted[0]!.knownDefects).toEqual(['Dent', 'Scratch']);
  });
});
