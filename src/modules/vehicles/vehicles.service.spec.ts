import { BadRequestException, ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import type { Principal } from '../../common/context/principal.js';
import { RequestContext } from '../../common/context/request-context.js';
import { DatabaseService, type Tx } from '../../database/database.service.js';
import { AuditAction } from '../audit/audit-actions.js';
import { AuditService } from '../audit/audit.service.js';
import { DEFAULT_PROGRAMME_SETTINGS } from '../pricing/pricing.defaults.js';
import { PricingService } from '../pricing/pricing.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { BlobStorageService } from '../storage/blob-storage.service.js';
import { VehicleExpiryWorker } from './vehicle-expiry.worker.js';
import { VehiclePhotosService } from './vehicle-photos.service.js';
import { VehiclesRepository, type VehicleWithRelations } from './vehicles.repository.js';
import { VehiclesService } from './vehicles.service.js';

function runAs<T>(principal: Principal, fn: () => Promise<T>): Promise<T> {
  return RequestContext.run(
    { requestId: 'req-veh-1', clientIp: '127.0.0.1', userAgent: 'vitest', principal },
    fn,
  );
}

describe('VehiclesService & VehicleExpiryWorker', () => {
  const now = new Date('2026-12-10T00:00:00Z');
  const baseVehicle: VehicleWithRelations = {
    id: '01950000-0000-7000-8000-000000000100',
    stockId: 'NIS-2026-9801',
    vinChassis: 'E13-091801',
    make: 'Nissan',
    model: 'Note e-Power',
    grade: 'X',
    year: 2023,
    odometerKm: 14200,
    odometerUnit: 'km',
    transmission: 'e-Power Drive',
    color: 'White',
    fuelType: 'e-Power',
    driveType: '2WD',
    engineCc: 1200,
    fuelEconomy: null,
    auctionGrade: '4.5',
    interiorGrade: 'A',
    exteriorGrade: 'B',
    lotNo: null,
    modelCode: null,
    doors: null,
    meter: null,
    firstRegistration: null,
    inspectionExpiry: null,
    welfareVehicle: null,
    vehicleHistory: null,
    auctionCondition: null,
    remarks: null,
    memo: null,
    overallCondition: null,
    conditionSummary: null,
    inspectionDate: null,
    conditionReportUrl: null,
    location: 'Yokohama Yard',
    japanLocation: 'Yokohama',
    knownDefects: [],
    carCostJPY: 1_500_000,
    stockReference: null,
    bodyType: null,
    yardLocation: null,
    nfsReference: null,
    importBatchId: null,
    importFlag: null,
    status: 'AVAILABLE',
    publishedAt: now,
    listingExpiresAt: new Date(now.getTime() + 72 * 3_600_000),
    withdrawnAutomatic: null,
    withdrawalReason: null,
    withdrawnAt: null,
    withdrawnBy: null,
    soldAt: null,
    soldToDealerId: null,
    createdAt: now,
    updatedAt: now,
    images: [
      {
        id: 'img-1',
        vehicleId: '01950000-0000-7000-8000-000000000100',
        sortOrder: 0,
        storedFileId: 'file-pending',
        externalUrl: null,
        createdAt: now,
        storedFile: {
          id: 'file-pending',
          status: 'PENDING_SCAN',
          container: 'quarantine',
          blobName: '2026/12/file-pending.jpg',
          originalName: 'car.jpg',
        },
      },
      {
        id: 'img-2',
        vehicleId: '01950000-0000-7000-8000-000000000100',
        sortOrder: 1,
        storedFileId: 'file-clean',
        externalUrl: null,
        createdAt: now,
        storedFile: {
          id: 'file-clean',
          status: 'CLEAN',
          container: 'clean',
          blobName: '2026/12/file-clean.jpg',
          originalName: 'car2.jpg',
        },
      },
    ],
    charges: [{ id: 'chg-1', vehicleId: '01950000-0000-7000-8000-000000000100', label: 'Tyres', amountNzd: '250.00' as never, sortOrder: 0 }],
    documents: [],
    purchase: null,
  };

  async function buildHarness() {
    const fakeTx = {
      dealer: { findUnique: vi.fn(async () => ({ location: 'Tauranga', complianceCentreId: 'AKL' as const })) },
      user: { findUnique: vi.fn(async () => ({ fullName: 'Jane Admin' })) },
      storedFile: { findMany: vi.fn(async () => []) },
      notification: { create: vi.fn(async () => ({ id: 'notif-1' })) },
      vehicle: {
        findMany: vi.fn(async () => [{ id: baseVehicle.id, stockId: baseVehicle.stockId, year: 2023, model: 'Note', publishedAt: now, listingExpiresAt: now }]),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      $queryRaw: vi.fn(async () => [{ acquired: true }]),
    } as unknown as Tx;

    const db = {
      asSystem: vi.fn(async (work: (tx: Tx) => Promise<unknown>) => work(fakeTx)),
      asCurrentUser: vi.fn(async (work: (tx: Tx) => Promise<unknown>) => work(fakeTx)),
    };

    const repo = {
      list: vi.fn(async () => [baseVehicle]),
      findById: vi.fn(async () => baseVehicle),
      findActiveConflicts: vi.fn(async (): Promise<{ stockId: string; vinChassis: string }[]> => []),
      create: vi.fn(async () => baseVehicle),
      update: vi.fn(async () => baseVehicle),
      publish: vi.fn(async () => baseVehicle),
      withdraw: vi.fn(async () => ({ ...baseVehicle, status: 'WITHDRAWN' as const })),
    };

    const settingsService = {
      getSnapshot: vi.fn(async () => ({ ...DEFAULT_PROGRAMME_SETTINGS, updatedAt: now })),
    };
    const storageService = {
      createReadUrl: vi.fn(async (_c: string, blob: string) => ({ url: `https://blob.test/clean/${blob}?sas=1`, expiresAt: now })),
    };
    const audit = { record: vi.fn(async () => undefined) };
    // No saved auto-match photos waiting in these tests.
    const photos = {
      autoAttachFromQueue: vi.fn(async () => null),
      loadImageHashes: vi.fn(async () => new Map<string, string>()),
      appendImages: vi.fn(async () => ({ added: 0, duplicates: 0, overLimit: 0 })),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        VehiclesService,
        VehicleExpiryWorker,
        PricingService,
        { provide: DatabaseService, useValue: db },
        { provide: VehiclesRepository, useValue: repo },
        { provide: SettingsService, useValue: settingsService },
        { provide: BlobStorageService, useValue: storageService },
        { provide: AuditService, useValue: audit },
        { provide: VehiclePhotosService, useValue: photos },
      ],
    }).compile();

    return {
      service: moduleRef.get(VehiclesService),
      worker: moduleRef.get(VehicleExpiryWorker),
      repo,
      audit,
      fakeTx,
    };
  }

  it('hides internal Japan costs from dealers and omits SAS URLs for unscanned images', async () => {
    const { service } = await buildHarness();

    const dealerRes = await runAs(
      { userId: 'u1', sessionId: 's1', email: 'dealer@auckland.co.nz', role: 'DEALER', dealerId: 'd1' },
      () => service.findOne(baseVehicle.id),
    );
    expect(dealerRes.totalBuyPriceNZD).toBe(25_362.33);
    expect(dealerRes).not.toHaveProperty('carCostJPY');
    expect(dealerRes).not.toHaveProperty('priceBreakdown');
    expect(dealerRes.componentCPreview?.autohubDelivery.totalNZD).toBe(770); // 520 delivery + 250 tyres
    expect(dealerRes.images[0]?.url).toBeNull(); // PENDING_SCAN never gets a signed URL
    expect(dealerRes.images[1]?.url).toContain('sas=1'); // CLEAN gets signed URL

    const adminRes = await runAs(
      { userId: 'a1', sessionId: 's2', email: 'ops@autohub.co.nz', role: 'AUTOHUB_ADMIN', dealerId: null },
      () => service.findOne(baseVehicle.id),
    );
    expect(adminRes).toHaveProperty('carCostJPY', 1_500_000);
    expect(adminRes).toHaveProperty('priceBreakdown.fobJPY', 1_650_000);
  });

  it('rejects unknown Japan locations and duplicate Stock IDs', async () => {
    const { service, repo } = await buildHarness();
    const admin: Principal = { userId: 'a1', sessionId: 's2', email: 'ops@autohub.co.nz', role: 'AUTOHUB_ADMIN', dealerId: null };

    await expect(
      runAs(admin, () =>
        service.create({
          stockId: 'NIS-NEW',
          vinChassis: 'E13-NEW',
          make: 'Nissan',
          model: 'Note',
          grade: 'X',
          year: 2023,
          odometerKm: 1000,
          odometerUnit: 'km',
          transmission: 'Automatic',
          color: 'White',
          fuelType: 'Petrol',
          driveType: '2WD',
          engineCc: 1200,
          auctionGrade: '4',
          interiorGrade: 'B',
          exteriorGrade: 'B',
          japanLocation: 'Sapporo',
          knownDefects: [],
          carCostJPY: 1_000_000,
          images: [],
          vehicleCharges: [],
          supportingDocuments: [],
          publish: false,
        }),
      ),
    ).rejects.toThrow(BadRequestException);

    repo.findActiveConflicts.mockResolvedValueOnce([{ stockId: 'NIS-2026-9801', vinChassis: 'OTHER' }]);
    await expect(
      runAs(admin, () =>
        service.create({
          stockId: 'NIS-2026-9801',
          vinChassis: 'E13-NEW',
          make: 'Nissan',
          model: 'Note',
          grade: 'X',
          year: 2023,
          odometerKm: 1000,
          odometerUnit: 'km',
          transmission: 'Automatic',
          color: 'White',
          fuelType: 'Petrol',
          driveType: '2WD',
          engineCc: 1200,
          auctionGrade: '4',
          interiorGrade: 'B',
          exteriorGrade: 'B',
          japanLocation: 'Yokohama',
          knownDefects: [],
          carCostJPY: 1_000_000,
          images: [],
          vehicleCharges: [],
          supportingDocuments: [],
          publish: false,
        }),
      ),
    ).rejects.toThrow(ConflictException);
  });

  it('auto-withdraws expired listings in VehicleExpiryWorker with advisory lock', async () => {
    const { worker, audit } = await buildHarness();
    const count = await worker.sweepExpired();
    expect(count).toBe(1);
    expect(audit.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: AuditAction.VehicleAutoWithdrawn }),
    );
  });
});
