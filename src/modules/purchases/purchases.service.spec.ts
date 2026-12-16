import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Principal } from '../../common/context/principal.js';
import { RequestContext } from '../../common/context/request-context.js';
import { AppConfig } from '../../config/app-config.js';
import { DatabaseService, type Tx } from '../../database/database.service.js';
import { AuditAction } from '../audit/audit-actions.js';
import { AuditService } from '../audit/audit.service.js';
import { MailService } from '../mail/mail.service.js';
import { DEFAULT_PROGRAMME_SETTINGS } from '../pricing/pricing.defaults.js';
import { PricingService } from '../pricing/pricing.service.js';
import { calculateComponentC, calculateLandedPrice } from '../pricing/pricing-calculator.js';
import { SettingsService } from '../settings/settings.service.js';
import { BlobStorageService } from '../storage/blob-storage.service.js';
import { VehiclesRepository, type VehicleWithRelations } from '../vehicles/vehicles.repository.js';
import { PURCHASE_STATUS_STEPS } from './purchase-flow.js';
import { PurchasesRepository, type PurchaseWithRelations } from './purchases.repository.js';
import { PurchasesService } from './purchases.service.js';

function runAs<T>(principal: Omit<Principal, 'email'> & { readonly email?: string }, fn: () => Promise<T>): Promise<T> {
  return RequestContext.run(
    {
      requestId: 'req-pur-1',
      clientIp: '127.0.0.1',
      userAgent: 'vitest',
      principal: { email: 'user@autohub.test', ...principal },
    },
    fn,
  );
}

describe('PurchasesService', () => {
  const now = new Date('2026-12-10T00:00:00Z');
  // The service reads the real clock (listing expiry); pin it to the fixtures' `now`,
  // otherwise the 72-hour listing in these fixtures "expires" a few days after they were written.
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
  });
  afterAll(() => {
    vi.useRealTimers();
  });
  const dealerId = '01950000-0000-7000-8000-0000000000d1';
  const userId = '01950000-0000-7000-8000-0000000000u1';
  const vehicleId = '01950000-0000-7000-8000-0000000000v1';
  const purchaseId = '01950000-0000-7000-8000-0000000000p1';

  const baseVehicle: VehicleWithRelations = {
    id: vehicleId,
    stockId: 'NIS-2026-0001',
    vinChassis: 'E13-000001',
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
        vehicleId,
        sortOrder: 0,
        storedFileId: 'file-img-clean',
        externalUrl: null,
        createdAt: now,
        storedFile: {
          id: 'file-img-clean',
          status: 'CLEAN',
          container: 'clean',
          blobName: '2026/12/car.jpg',
          originalName: 'car.jpg',
        },
      },
    ],
    charges: [{ id: 'chg-1', vehicleId, label: 'Tyres', amountNzd: '200.00' as never, sortOrder: 0 }],
    documents: [],
    purchase: null,
  };

  const priceSnapshot = calculateLandedPrice(1_500_000, 'Yokohama', DEFAULT_PROGRAMME_SETTINGS.pricing, now);
  const componentC = calculateComponentC(
    [{ id: 'chg-1', label: 'Tyres', amountNZD: 200 }],
    { location: 'Tauranga', complianceCentreId: 'AKL' },
    'SELF_COLLECTION',
    DEFAULT_PROGRAMME_SETTINGS.componentC,
  );

  const basePurchase: PurchaseWithRelations = {
    id: purchaseId,
    purchaseNumber: 'PUR-NZ-2026-001',
    vehicleId,
    dealerId,
    purchasedByUserId: userId,
    purchasedAt: now,
    priceSnapshot: priceSnapshot as never,
    componentC: componentC as never,
    fulfilment: 'SELF_COLLECTION',
    deliveryAddress: '12 Port Access Road, Auckland',
    termsVersion: DEFAULT_PROGRAMME_SETTINGS.termsVersion,
    status: 'PURCHASE_CONFIRMED',
    vesselName: null,
    voyageNumber: null,
    etaDate: null,
    createdAt: now,
    updatedAt: now,
    vehicle: { ...baseVehicle, status: 'SOLD', soldToDealerId: dealerId },
    dealer: {
      id: dealerId,
      dealerCode: 'NZ-TRG-01',
      legalName: 'Tauranga Nissan Ltd',
      address: '99 Cameron Road, Tauranga',
      location: 'Tauranga',
      region: 'Bay of Plenty',
      complianceCentreId: 'AKL',
      primaryContactName: 'Sam Dealer',
      primaryContactEmail: 'sam@tauranganissan.co.nz',
      primaryContactPhone: '+64 7 555 0100',
    },
    statusHistory: PURCHASE_STATUS_STEPS.map((step, i) => ({
      id: `step-${i + 1}`,
      purchaseId,
      stepOrder: step.order,
      status: step.status,
      label: step.label,
      completedAt: i === 0 ? now : null,
      notes: i === 0 ? 'Purchase confirmed via Buy Now' : null,
      updatedBy: i === 0 ? 'Sam Dealer' : null,
      updatedByUserId: i === 0 ? userId : null,
    })),
    documents: [],
  };

  function makeService(overrides: {
    txOverrides?: Partial<Record<string, unknown>>;
    repoOverrides?: Partial<Record<string, unknown>>;
    vehiclesOverrides?: Partial<Record<string, unknown>>;
  } = {}) {
    const tx = {
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: userId,
          fullName: 'Sam Dealer',
          role: 'DEALER',
          status: 'ACTIVE',
          dealerId,
        }),
      },
      dealerUserRestriction: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      dealer: {
        findUnique: vi.fn().mockResolvedValue({
          id: dealerId,
          dealerCode: 'NZ-TRG-01',
          legalName: 'Tauranga Nissan Ltd',
          status: 'APPROVED',
          address: '99 Cameron Road, Tauranga',
          location: 'Tauranga',
          region: 'Bay of Plenty',
          complianceCentreId: 'AKL',
          purchasingStoppedAt: null,
        }),
      },
      storedFile: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'file-doc-1',
          status: 'PENDING_SCAN',
          originalName: 'invoice.pdf',
        }),
      },
      notification: {
        createMany: vi.fn().mockResolvedValue({ count: 3 }),
      },
      ...overrides.txOverrides,
    } as unknown as Tx;

    const db = {
      asSystem: vi.fn((fn: (t: Tx) => Promise<unknown>) => fn(tx)),
      asCurrentUser: vi.fn((fn: (t: Tx) => Promise<unknown>) => fn(tx)),
    };
    const purchasesRepo = {
      findById: vi.fn().mockResolvedValue(basePurchase),
      list: vi.fn().mockResolvedValue([basePurchase]),
      nextPurchaseNumber: vi.fn().mockResolvedValue('PUR-NZ-2026-001'),
      lockVehicleRow: vi.fn().mockResolvedValue(true),
      markVehicleSold: vi.fn().mockResolvedValue(true),
      createPurchase: vi.fn().mockResolvedValue(basePurchase),
      advanceStatus: vi.fn().mockResolvedValue(true),
      updateShipping: vi.fn().mockResolvedValue(basePurchase),
      addDocument: vi.fn().mockResolvedValue(undefined),
      removeDocument: vi.fn().mockResolvedValue(1),
      findUserNames: vi.fn().mockResolvedValue(new Map([[userId, 'Sam Dealer']])),
      ...overrides.repoOverrides,
    };
    const vehiclesRepo = {
      findById: vi.fn().mockResolvedValue(baseVehicle),
      ...overrides.vehiclesOverrides,
    };
    const settingsService = {
      getSnapshot: vi.fn().mockResolvedValue({ ...DEFAULT_PROGRAMME_SETTINGS, updatedAt: now }),
    };
    const storage = {
      createReadUrl: vi.fn().mockResolvedValue({ url: 'https://blob.test/signed', expiresAt: now }),
    };
    const mail = {
      enqueue: vi.fn().mockResolvedValue(undefined),
      enqueueMany: vi.fn().mockResolvedValue(undefined),
    };
    const audit = {
      record: vi.fn().mockResolvedValue(undefined),
    };
    const config = {
      http: { corsAllowedOrigins: ['https://portal.nissan-autohub.co.nz'] },
    };

    const modulePromise = Test.createTestingModule({
      providers: [
        PurchasesService,
        PricingService,
        { provide: DatabaseService, useValue: db },
        { provide: PurchasesRepository, useValue: purchasesRepo },
        { provide: VehiclesRepository, useValue: vehiclesRepo },
        { provide: SettingsService, useValue: settingsService },
        { provide: BlobStorageService, useValue: storage },
        { provide: MailService, useValue: mail },
        { provide: AuditService, useValue: audit },
        { provide: AppConfig, useValue: config },
      ],
    })
      .compile()
      .then((m) => ({
        service: m.get(PurchasesService),
        tx,
        purchasesRepo,
        mail,
        audit,
      }));

    return modulePromise;
  }

  it('performs atomic Buy Now, queues Party A & B confirmation emails, and hides Japan pricing from dealer response', async () => {
    const { service, purchasesRepo, mail, audit } = await makeService();

    const result = await runAs(
      { userId, sessionId: 's1', role: 'DEALER', dealerId },
      () => service.buyNow({ vehicleId, fulfilment: 'SELF_COLLECTION', termsAccepted: true }),
    );

    expect(purchasesRepo.lockVehicleRow).toHaveBeenCalledWith(expect.anything(), vehicleId);
    expect(purchasesRepo.markVehicleSold).toHaveBeenCalledWith(expect.anything(), vehicleId, dealerId, expect.any(Date));
    expect(purchasesRepo.createPurchase).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        purchaseNumber: 'PUR-NZ-2026-001',
        deliveryAddress: '12 Port Access Road, Auckland',
        fulfilment: 'SELF_COLLECTION',
      }),
    );

    // Party A and Party B in one outbox insert.
    expect(mail.enqueueMany).toHaveBeenCalledTimes(1);
    expect(mail.enqueueMany).toHaveBeenCalledWith(expect.anything(), [
      expect.objectContaining({
        to: DEFAULT_PROGRAMME_SETTINGS.email.nissanJapan.email,
        cc: [DEFAULT_PROGRAMME_SETTINGS.email.autohubCc.email],
      }),
      expect.objectContaining({
        to: DEFAULT_PROGRAMME_SETTINGS.email.heiwaAuto.email,
        cc: [DEFAULT_PROGRAMME_SETTINGS.email.autohubCc.email],
      }),
    ]);

    expect(audit.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: AuditAction.BuyNowPurchased, outcome: 'SUCCESS' }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: AuditAction.PurchaseEmailsQueued, outcome: 'SUCCESS' }),
    );

    // Dealer privacy check
    expect(result.priceSnapshot).toEqual({
      totalBuyPriceNZD: priceSnapshot.totalBuyPriceNZD,
      calculatedAt: priceSnapshot.calculatedAt,
    });
    expect('carCostJPY' in result.vehicle).toBe(false);
    expect(result.componentC.totalNZD).toBe(200);
  });

  it('returns full Japan pricing to HEIWA_AUTO and falls back cleanly when users RLS omits buyer row', async () => {
    const { service } = await makeService({
      repoOverrides: {
        findUserNames: vi.fn().mockResolvedValue(new Map()),
      },
    });

    const result = await runAs(
      { userId: 'heiwa-1', sessionId: 's-h', role: 'HEIWA_AUTO', dealerId: null },
      () => service.findOne(purchaseId),
    );

    expect(result.purchasedByUserName).toBe('Sam Dealer');
    expect(result.vehicle.carCostJPY).toBe(1_500_000);
    expect('agentFeeJPY' in result.priceSnapshot).toBe(true);
  });

  it('blocks Buy Now from non-dealer callers, unapproved dealers, or concurrent buyers', async () => {
    const { service } = await makeService();

    await expect(
      runAs({ userId: 'admin-1', sessionId: 's-a', role: 'AUTOHUB_ADMIN', dealerId: null }, () =>
        service.buyNow({ vehicleId, fulfilment: 'SELF_COLLECTION', termsAccepted: true }),
      ),
    ).rejects.toThrow(ForbiddenException);

    const { service: pendingDealerSvc } = await makeService({
      txOverrides: {
        dealer: {
          findUnique: vi.fn().mockResolvedValue({
            id: dealerId,
            dealerCode: 'NZ-TRG-01',
            legalName: 'Tauranga Nissan Ltd',
            status: 'PENDING_APPROVAL',
            address: '99 Cameron Road, Tauranga',
            location: 'Tauranga',
            region: 'Bay of Plenty',
            complianceCentreId: 'AKL',
            purchasingStoppedAt: null,
          }),
        },
      },
    });
    await expect(
      runAs({ userId, sessionId: 's1', role: 'DEALER', dealerId }, () =>
        pendingDealerSvc.buyNow({ vehicleId, fulfilment: 'AUTOHUB_DELIVERY', termsAccepted: true }),
      ),
    ).rejects.toThrow(/awaiting approval from Nissan Financial Services and Nissan New Zealand/);

    const { service: stoppedDealerSvc, purchasesRepo: stoppedRepo } = await makeService({
      txOverrides: {
        dealer: {
          findUnique: vi.fn().mockResolvedValue({
            id: dealerId,
            dealerCode: 'NZ-TRG-01',
            legalName: 'Tauranga Nissan Ltd',
            status: 'APPROVED',
            address: '99 Cameron Road, Tauranga',
            location: 'Tauranga',
            region: 'Bay of Plenty',
            complianceCentreId: 'AKL',
            purchasingStoppedAt: new Date('2026-12-14T00:00:00Z'),
          }),
        },
      },
    });
    await expect(
      runAs({ userId, sessionId: 's1', role: 'DEALER', dealerId }, () =>
        stoppedDealerSvc.buyNow({ vehicleId, fulfilment: 'AUTOHUB_DELIVERY', termsAccepted: true }),
      ),
    ).rejects.toThrow(/Nissan has stopped purchases for your dealership/);
    expect(stoppedRepo.lockVehicleRow).not.toHaveBeenCalled();

    // Nissan restricted this one dealer user: the dealership can buy, this user cannot.
    const restrictionLookup = vi.fn().mockResolvedValue({ id: 'r-1' });
    const { service: restrictedUserSvc, purchasesRepo: restrictedRepo } = await makeService({
      txOverrides: { dealerUserRestriction: { findUnique: restrictionLookup } },
    });
    await expect(
      runAs({ userId, sessionId: 's1', role: 'DEALER', dealerId, email: 'sam@dealer.nz' }, () =>
        restrictedUserSvc.buyNow({ vehicleId, fulfilment: 'AUTOHUB_DELIVERY', termsAccepted: true }),
      ),
    ).rejects.toThrow(/Nissan has restricted your account from purchasing/);
    expect(restrictionLookup).toHaveBeenCalledWith(
      expect.objectContaining({ where: { dealerId_email: { dealerId, email: 'sam@dealer.nz' } } }),
    );
    expect(restrictedRepo.lockVehicleRow).not.toHaveBeenCalled();

    const { service: raceSvc } = await makeService({
      repoOverrides: { markVehicleSold: vi.fn().mockResolvedValue(false) },
    });
    await expect(
      runAs({ userId, sessionId: 's1', role: 'DEALER', dealerId }, () =>
        raceSvc.buyNow({ vehicleId, fulfilment: 'SELF_COLLECTION', termsAccepted: true }),
      ),
    ).rejects.toThrow(ConflictException);
  });

  it('enforces invoice gate for step 2, vessel gate for step 3, and retains last doc after step 1', async () => {
    const { service: noDocSvc } = await makeService();
    await expect(
      runAs({ userId: 'admin-1', sessionId: 's-a', role: 'AUTOHUB_ADMIN', dealerId: null }, () =>
        noDocSvc.advanceStatus(purchaseId, {}),
      ),
    ).rejects.toThrow(BadRequestException);

    const step2Purchase: PurchaseWithRelations = {
      ...basePurchase,
      status: 'EXPORT_PREPARATION',
      documents: [
        {
          id: 'doc-1',
          purchaseId,
          storedFileId: 'file-doc-1',
          name: 'invoice.pdf',
          docType: 'INVOICE_A_B',
          uploadedByUserId: 'admin-1',
          uploadedByName: 'AutoHub Staff',
          uploadedAt: now,
          storedFile: {
            id: 'file-doc-1',
            status: 'CLEAN',
            container: 'clean',
            blobName: '2026/12/invoice.pdf',
            originalName: 'invoice.pdf',
          },
        },
      ],
    };

    const { service: step2Svc } = await makeService({
      repoOverrides: { findById: vi.fn().mockResolvedValue(step2Purchase) },
    });

    // Cannot advance to VESSEL_BOOKED without vesselName
    await expect(
      runAs({ userId: 'admin-1', sessionId: 's-a', role: 'AUTOHUB_ADMIN', dealerId: null }, () =>
        step2Svc.advanceStatus(purchaseId, { notes: 'Booking soon' }),
      ),
    ).rejects.toThrow(BadRequestException);

    // Optimistic conflict rejected
    await expect(
      runAs({ userId: 'admin-1', sessionId: 's-a', role: 'AUTOHUB_ADMIN', dealerId: null }, () =>
        step2Svc.advanceStatus(purchaseId, { expectedStatus: 'PURCHASE_CONFIRMED', vesselName: 'MV Pacific' }),
      ),
    ).rejects.toThrow(ConflictException);

    // Cannot delete last document once past PURCHASE_CONFIRMED
    await expect(
      runAs({ userId: 'admin-1', sessionId: 's-a', role: 'AUTOHUB_ADMIN', dealerId: null }, () =>
        step2Svc.removeDocument(purchaseId, 'doc-1'),
      ),
    ).rejects.toThrow(BadRequestException);

    // Valid advance with vesselName succeeds
    await expect(
      runAs({ userId: 'admin-1', sessionId: 's-a', role: 'AUTOHUB_ADMIN', dealerId: null }, () =>
        step2Svc.advanceStatus(purchaseId, { vesselName: 'MV Pacific', etaDate: '2027-01-20' }),
      ),
    ).resolves.toMatchObject({ purchaseNumber: 'PUR-NZ-2026-001' });
  });

  it('rejects infected files when adding purchase documents', async () => {
    const { service } = await makeService({
      txOverrides: {
        storedFile: {
          findUnique: vi.fn().mockResolvedValue({
            id: 'file-infected',
            status: 'INFECTED',
            originalName: 'bad.pdf',
          }),
        },
      },
    });

    await expect(
      runAs({ userId: 'admin-1', sessionId: 's-a', role: 'AUTOHUB_ADMIN', dealerId: null }, () =>
        service.addDocument(purchaseId, { storedFileId: '01950000-0000-7000-8000-0000000000f9', type: 'INVOICE_A_B' }),
      ),
    ).rejects.toThrow(BadRequestException);
  });
});
