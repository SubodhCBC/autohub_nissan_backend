import { describe, expect, it } from 'vitest';
import {
  batchCreateVehiclesSchema,
  batchVehicleItemSchema,
  createVehicleSchema,
  updateVehicleSchema,
} from './vehicles.schemas.js';
import { nextStockIds, parseTransmission, stockIdPrefix } from './nps-fields.js';

describe('vehicles schemas', () => {
  const validItem = {
    stockId: 'NIS-2026-9801',
    vinChassis: 'e13-091801',
    model: 'Note e-Power',
    grade: 'X',
    year: 2023,
    odometerKm: 14200,
    transmission: 'e-power drive',
    color: 'Brilliant White Pearl',
    fuelType: 'e-power',
    driveType: '2wd',
    engineCc: 1200,
    auctionGrade: '4.5',
    interiorGrade: 'a',
    exteriorGrade: 'b',
    carCostJPY: 1_500_000,
    japanLocation: 'Yokohama',
  };

  it('normalises VIN and enum casing on vehicle creation', () => {
    const parsed = createVehicleSchema.parse(validItem);
    expect(parsed.vinChassis).toBe('E13-091801');
    expect(parsed.make).toBe('Nissan');
    expect(parsed.transmission).toBe('e-Power Drive');
    expect(parsed.fuelType).toBe('e-Power');
    expect(parsed.interiorGrade).toBe('A');
    expect(parsed.publish).toBe(false);
  });

  it('rejects webpage image links and future inspection dates', () => {
    expect(() =>
      createVehicleSchema.parse({
        ...validItem,
        images: [{ url: 'https://www.pinterest.com/pin/123456/' }],
      }),
    ).toThrow(/web page/i);

    expect(() =>
      createVehicleSchema.parse({
        ...validItem,
        inspectionDate: '2099-01-01',
      }),
    ).toThrow(/future/i);
  });

  it('catches duplicate Stock IDs or VINs within a batch', () => {
    expect(() =>
      batchCreateVehiclesSchema.parse({
        publish: true,
        vehicles: [validItem, { ...validItem, stockId: 'nis-2026-9801', vinChassis: 'E13-999999' }],
      }),
    ).toThrow(/Duplicate Stock ID/i);

    expect(() =>
      batchCreateVehiclesSchema.parse({
        publish: false,
        vehicles: [validItem, { ...validItem, stockId: 'NIS-2026-9802', vinChassis: 'E13-091801' }],
      }),
    ).toThrow(/Duplicate Chassis No/i);
  });

  it('rejects empty updates', () => {
    expect(() => updateVehicleSchema.parse({})).toThrow();
  });

  describe('NPS vehicle sheet fields', () => {
    const npsItem = {
      vinChassis: 'k13-123456',
      model: 'March',
      grade: '12X',
      odometerKm: 84_000,
      transmission: 'dat',
      color: 'White',
      fuelType: 'gasoline',
      firstRegistration: '2021/3',
      inspectionExpiry: 'deregistered',
      auctionCondition: '3.5 cc',
      welfareVehicle: 'non-taxable',
      vehicleHistory: 'rental',
      doors: 5,
      lotNo: '1042',
      modelCode: '5BA-K13',
      remarks: 'Minor scratches',
      memo: 'Bought at USS Tokyo',
      carCostJPY: 380_000,
      japanLocation: 'Yokohama',
    };

    it('normalises the sheet values and derives year, auction grade and make', () => {
      const parsed = createVehicleSchema.parse(npsItem);
      expect(parsed.stockId).toBeUndefined();
      expect(parsed.transmission).toBe('DAT');
      expect(parsed.fuelType).toBe('Gasoline');
      expect(parsed.firstRegistration).toBe('2021.03');
      expect(parsed.year).toBe(2021);
      expect(parsed.inspectionExpiry).toBe('Deregistered');
      expect(parsed.auctionCondition).toBe('3.5 CC');
      expect(parsed.auctionGrade).toBe('3.5');
      expect(parsed.welfareVehicle).toBe('Non-taxable');
      expect(parsed.vehicleHistory).toBe('Rental');
      expect(parsed.make).toBe('Nissan');
      expect(parsed.driveType).toBeUndefined();
      expect(createVehicleSchema.parse({ ...npsItem, model: 'Probox Van' }).make).toBe('Toyota');
    });

    it('treats empty optional cells as not given', () => {
      const parsed = batchVehicleItemSchema.parse({ ...npsItem, transmission: '', lotNo: '  ', memo: '' });
      expect(parsed.transmission).toBeUndefined();
      expect(parsed.lotNo).toBeUndefined();
      expect(parsed.memo).toBeUndefined();
      expect(parsed.vehicleCharges).toBeUndefined();
    });

    it('accepts other auction transmission codes and rejects unknown ones', () => {
      expect(createVehicleSchema.parse({ ...npsItem, transmission: '6 fmt' }).transmission).toBe('6FMT');
      expect(() => createVehicleSchema.parse({ ...npsItem, transmission: 'Tiptronic' })).toThrow(/transmission code/);
    });

    it('requires First Registration or year, and an auction grade or condition', () => {
      const { firstRegistration: _r, ...noRegistration } = npsItem;
      expect(() => createVehicleSchema.parse(noRegistration)).toThrow(/First Registration/);
      expect(createVehicleSchema.parse({ ...noRegistration, year: 2020 }).year).toBe(2020);

      const { auctionCondition: _c, ...noCondition } = npsItem;
      expect(() => createVehicleSchema.parse(noCondition)).toThrow(/Auction Grade \/ Condition/);
      expect(createVehicleSchema.parse({ ...noCondition, auctionGrade: 's' }).auctionGrade).toBe('S');
    });

    it('rejects bad dates, grades and list values', () => {
      expect(() => createVehicleSchema.parse({ ...npsItem, firstRegistration: '1985.01' })).toThrow(/between 1990/);
      expect(() => createVehicleSchema.parse({ ...npsItem, firstRegistration: '2021.13' })).toThrow(/YYYY.MM/);
      expect(() => createVehicleSchema.parse({ ...npsItem, inspectionExpiry: 'soon' })).toThrow(/Deregistered/);
      expect(() => createVehicleSchema.parse({ ...npsItem, auctionCondition: '7 AA' })).toThrow(/auction grade/);
      expect(() => createVehicleSchema.parse({ ...npsItem, vehicleHistory: 'Taxi' })).toThrow(/Vehicle history/);
      expect(() => createVehicleSchema.parse({ ...npsItem, doors: 9 })).toThrow();
    });

    it('allows a batch row without a Stock ID and still catches a repeated chassis', () => {
      const batch = batchCreateVehiclesSchema.parse({ vehicles: [npsItem, { ...npsItem, vinChassis: 'K13-999999' }] });
      expect(batch.vehicles.map((v) => v.stockId)).toEqual([undefined, undefined]);
      expect(() => batchCreateVehiclesSchema.parse({ vehicles: [npsItem, npsItem] })).toThrow(/Duplicate Chassis No/);
    });

    it('lets an update clear optional fields and keeps First Registration and year in step', () => {
      const parsed = updateVehicleSchema.parse({ memo: '', driveType: null, firstRegistration: '2019.07', auctionCondition: 'r' });
      expect(parsed.memo).toBeNull();
      expect(parsed.driveType).toBeNull();
      expect(parsed.year).toBe(2019);
      expect(parsed.auctionCondition).toBe('R');
      expect(parsed.auctionGrade).toBe('R');
      expect(updateVehicleSchema.parse({ remarks: 'Fine' }).memo).toBeUndefined();
    });

    it('takes a body type from the NFS Japan list in any case, and lets an update clear it', () => {
      expect(createVehicleSchema.parse({ ...npsItem, bodyType: 'hatchback' }).bodyType).toBe('Hatchback');
      expect(createVehicleSchema.parse({ ...npsItem, bodyType: ' suv ' }).bodyType).toBe('SUV');
      expect(createVehicleSchema.parse(npsItem).bodyType).toBeUndefined();
      expect(batchVehicleItemSchema.parse({ ...npsItem, bodyType: '' }).bodyType).toBeUndefined();
      expect(() => createVehicleSchema.parse({ ...npsItem, bodyType: 'Coupe' })).toThrow(/Body type must be one of/);

      expect(updateVehicleSchema.parse({ bodyType: 'kei' }).bodyType).toBe('Kei');
      expect(updateVehicleSchema.parse({ bodyType: null }).bodyType).toBeNull();
      expect(updateVehicleSchema.parse({ bodyType: '' }).bodyType).toBeNull();
      expect(updateVehicleSchema.parse({ remarks: 'Fine' }).bodyType).toBeUndefined();
      expect(() => updateVehicleSchema.parse({ bodyType: 'Coupe' })).toThrow(/Body type must be one of/);
    });
  });
});

describe('NPS stock IDs', () => {
  it('continues after the highest number in use, starting above 9000', () => {
    expect(nextStockIds(stockIdPrefix(2026), 0, 2)).toEqual(['NIS-2026-9001', 'NIS-2026-9002']);
    expect(nextStockIds(stockIdPrefix(2026), 9041, 1)).toEqual(['NIS-2026-9042']);
    expect(nextStockIds(stockIdPrefix(2027), 12_345, 1)).toEqual(['NIS-2027-12346']);
  });

  it('keeps legacy transmission values readable', () => {
    expect(parseTransmission('manual')).toBe('Manual');
    expect(parseTransmission('cvt')).toBe('CVT');
    expect(parseTransmission('')).toBeNull();
  });
});
