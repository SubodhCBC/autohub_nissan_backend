import { describe, expect, it } from 'vitest';
import { calculateLandedPrice } from '../pricing/pricing-calculator.js';
import { DEFAULT_PRICING_CONFIG } from '../pricing/pricing.defaults.js';
import { toVehicleResponse } from './vehicle.response.js';
import type { VehicleWithRelations } from './vehicles.repository.js';

describe('toVehicleResponse', () => {
  const now = new Date('2026-12-18T00:00:00Z');
  const importedVehicle: VehicleWithRelations = {
    id: '01950000-0000-7000-8000-000000000200',
    stockId: 'NIS-2026-9041',
    vinChassis: 'E13-048291',
    make: 'Nissan',
    model: 'Note e-Power',
    grade: 'X Package',
    year: 2022,
    odometerKm: 28_400,
    odometerUnit: 'km',
    transmission: 'e-Power',
    color: 'Pearl White',
    fuelType: 'Hybrid',
    driveType: null,
    engineCc: 1198,
    fuelEconomy: '4.5 L/100km',
    auctionGrade: '4.5',
    interiorGrade: null,
    exteriorGrade: null,
    lotNo: null,
    modelCode: null,
    doors: 5,
    meter: null,
    firstRegistration: null,
    inspectionExpiry: null,
    welfareVehicle: null,
    vehicleHistory: null,
    auctionCondition: null,
    remarks: null,
    memo: 'Internal note',
    overallCondition: null,
    conditionSummary: null,
    inspectionDate: null,
    conditionReportUrl: null,
    location: 'Yokohama Yard Bay 3',
    japanLocation: 'Yokohama',
    knownDefects: [],
    carCostJPY: 2_186_175,
    stockReference: null,
    bodyType: 'Hatchback',
    yardLocation: 'Yokohama Yard Bay 3',
    nfsReference: 'NFS-JP-88231',
    importBatchId: '01950000-0000-7000-8000-000000000300',
    importFlag: 'photo_count is 6 but 5 photos were supplied',
    status: 'DRAFT',
    publishedAt: null,
    listingExpiresAt: null,
    withdrawnAutomatic: null,
    withdrawalReason: null,
    withdrawnAt: null,
    withdrawnBy: null,
    soldAt: null,
    soldToDealerId: null,
    createdAt: now,
    updatedAt: now,
    images: [],
    charges: [],
    documents: [],
    purchase: null,
  };

  const shared = {
    priceBreakdown: calculateLandedPrice(importedVehicle.carCostJPY, 'Yokohama', DEFAULT_PRICING_CONFIG, now),
    images: [],
    supportingDocuments: [],
    componentCPreview: null,
  };

  it('gives dealers the body type but none of the NFS Japan or import fields', () => {
    const dealer = toVehicleResponse(importedVehicle, { ...shared, includeInternalPricing: false });
    expect(dealer.bodyType).toBe('Hatchback');
    for (const key of ['yardLocation', 'nfsReference', 'importFlag', 'importBatchId', 'memo', 'priceBreakdown']) {
      expect(dealer).not.toHaveProperty(key);
    }
  });

  it('gives Heiwa Auto the yard and NFS reference, but not the import flag, batch or memo', () => {
    const heiwa = toVehicleResponse(importedVehicle, { ...shared, includeInternalPricing: true, includeMemo: false });
    expect(heiwa).toMatchObject({ bodyType: 'Hatchback', yardLocation: 'Yokohama Yard Bay 3', nfsReference: 'NFS-JP-88231' });
    for (const key of ['importFlag', 'importBatchId', 'memo']) expect(heiwa).not.toHaveProperty(key);
  });

  it('gives AutoHub staff every field, including why the import flagged the vehicle', () => {
    const staff = toVehicleResponse(importedVehicle, { ...shared, includeInternalPricing: true, includeMemo: true });
    expect(staff).toMatchObject({
      bodyType: 'Hatchback',
      yardLocation: 'Yokohama Yard Bay 3',
      nfsReference: 'NFS-JP-88231',
      importFlag: 'photo_count is 6 but 5 photos were supplied',
      importBatchId: '01950000-0000-7000-8000-000000000300',
      memo: 'Internal note',
    });
  });

  it('returns null, not a missing key, for vehicles entered by hand', () => {
    const manual = { ...importedVehicle, bodyType: null, yardLocation: null, nfsReference: null, importBatchId: null, importFlag: null };
    const staff = toVehicleResponse(manual, { ...shared, includeInternalPricing: true, includeMemo: true });
    expect(staff).toMatchObject({ bodyType: null, yardLocation: null, nfsReference: null, importFlag: null, importBatchId: null });
  });
});
