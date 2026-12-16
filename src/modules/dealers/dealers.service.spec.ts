import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import type { Principal } from '../../common/context/principal.js';
import { RequestContext } from '../../common/context/request-context.js';
import { DatabaseService, type Tx } from '../../database/database.service.js';
import type { Dealer } from '../../generated/prisma/client.js';
import { AuditAction } from '../audit/audit-actions.js';
import { AuditService } from '../audit/audit.service.js';
import { MailService } from '../mail/mail.service.js';
import { DEFAULT_PROGRAMME_SETTINGS } from '../pricing/pricing.defaults.js';
import { PricingService } from '../pricing/pricing.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { UsersRepository, type UserRecord } from '../users/users.repository.js';
import { DealersRepository } from './dealers.repository.js';
import { DealersService } from './dealers.service.js';

function runAs<T>(principal: Principal, fn: () => Promise<T>): Promise<T> {
  return RequestContext.run(
    { requestId: 'req-dealer-1', clientIp: '127.0.0.1', userAgent: 'vitest', principal },
    fn,
  );
}

describe('DealersService', () => {
  const now = new Date('2026-12-10T00:00:00Z');
  const baseDealer: Dealer = {
    id: '01950000-0000-7000-8000-000000000010',
    dealerCode: 'NZ-NIS-HST08',
    legalName: "Hawke's Bay Nissan Hastings Ltd",
    nzbn: '9429041175302',
    address: '301 Heretaunga Street West, Hastings',
    location: 'Hastings',
    region: "Hawke's Bay",
    complianceCentreId: 'WLG',
    cvsOption: 'AUTOHUB_MANAGED',
    status: 'PENDING_APPROVAL',
    primaryContactName: 'Mere Tipene',
    primaryContactEmail: 'mere@hbnissan.co.nz',
    primaryContactPhone: '+64 6 878 4100',
    termsAcceptedVersion: 'v1.1 (Dec 2026)',
    termsAcceptedAt: now,
    emailVerified: false,
    returnReason: null,
    returnedAt: null,
    approvedAt: null,
    approvedByUserId: null,
    approvedByName: null,
    nfsApprovedAt: null,
    nfsApprovedByUserId: null,
    nfsApprovedByName: null,
    nnzApprovedAt: null,
    nnzApprovedByUserId: null,
    nnzApprovedByName: null,
    purchasingStoppedAt: null,
    purchasingStoppedByUserId: null,
    purchasingStoppedByName: null,
    purchasingStopReason: null,
    createdAt: now,
    updatedAt: now,
  };

  const nfsStaff: Principal = {
    userId: 'nfs-1',
    sessionId: 's-nfs',
    email: 'reviewer@nissan-fs.example',
    role: 'NISSAN_FINANCIAL_SERVICES',
    dealerId: null,
  };
  const nnzStaff: Principal = {
    userId: 'nnz-1',
    sessionId: 's-nnz',
    email: 'reviewer@nissan-nz.example',
    role: 'NISSAN_NZ',
    dealerId: null,
  };

  function makeHarness() {
    const notificationCreate = vi.fn(async (_args: { data: { targetRole: string } }) => ({ id: 'notif-1' }));
    const fakeTx = {
      notification: { create: notificationCreate, createMany: vi.fn(async () => ({ count: 1 })) },
    } as unknown as Tx;

    const db = {
      asSystem: vi.fn(async (work: (tx: Tx) => Promise<unknown>) => work(fakeTx)),
      asCurrentUser: vi.fn(async (work: (tx: Tx) => Promise<unknown>) => work(fakeTx)),
    };

    const dealersRepo = {
      findRegistrationConflict: vi.fn(async () => null),
      create: vi.fn(async () => baseDealer),
      findById: vi.fn(async () => baseDealer),
      list: vi.fn(async () => [baseDealer]),
      lockForReview: vi.fn(async () => true),
      recordApproval: vi.fn(async (_tx: Tx, _id: string, data: { organisation: string; completes: boolean }) => ({
        ...baseDealer,
        ...(data.organisation === 'NISSAN_FINANCIAL_SERVICES'
          ? { nfsApprovedAt: now, nfsApprovedByName: 'Jane Reviewer' }
          : { nnzApprovedAt: now, nnzApprovedByName: 'Jane Reviewer' }),
        ...(data.completes ? { status: 'APPROVED' as const, approvedAt: now, approvedByName: 'Jane Reviewer' } : {}),
      })),
      stopPurchasing: vi.fn(async () => ({
        ...baseDealer,
        status: 'APPROVED' as const,
        purchasingStoppedAt: now,
        purchasingStoppedByName: 'Jane Reviewer',
      })),
      resumePurchasing: vi.fn(async () => ({ ...baseDealer, status: 'APPROVED' as const })),
      returnForInfo: vi.fn(async () => ({ ...baseDealer, status: 'RETURNED_FOR_INFO' as const, returnReason: 'Need street no' })),
      reject: vi.fn(async () => ({ ...baseDealer, status: 'REJECTED' as const, returnReason: 'Not authorised' })),
      adminUpdate: vi.fn(async () => ({ ...baseDealer, status: 'SUSPENDED' as const })),
      resubmit: vi.fn(async () => ({ ...baseDealer, status: 'PENDING_APPROVAL' as const })),
      updateContact: vi.fn(async () => ({ ...baseDealer, status: 'APPROVED' as const, primaryContactPhone: '+64 6 878 9999' })),
    };

    const userRecord: UserRecord = {
      id: '01950000-0000-7000-8000-000000000020',
      email: 'mere@hbnissan.co.nz',
      fullName: 'Mere Tipene',
      role: 'DEALER',
      status: 'PENDING_ACTIVATION',
      dealerId: baseDealer.id,
      lastLoginAt: null,
      createdAt: now,
    };

    const usersRepo = {
      create: vi.fn(async () => userRecord),
      findById: vi.fn(async () => ({ ...userRecord, fullName: 'Jane Reviewer' })),
      userIdsForDealer: vi.fn(async () => [userRecord.id]),
    };

    const settingsService = {
      getSnapshot: vi.fn(async () => ({ ...DEFAULT_PROGRAMME_SETTINGS, updatedAt: now })),
    };
    const sessionsService = {
      revokeAllForUser: vi.fn(async () => 1),
    };
    const audit = { record: vi.fn(async () => undefined) };
    const mail = { enqueue: vi.fn(async () => undefined) };

    return Test.createTestingModule({
      providers: [
        DealersService,
        PricingService,
        { provide: DatabaseService, useValue: db },
        { provide: DealersRepository, useValue: dealersRepo },
        { provide: UsersRepository, useValue: usersRepo },
        { provide: SettingsService, useValue: settingsService },
        { provide: SessionsService, useValue: sessionsService },
        { provide: AuditService, useValue: audit },
        { provide: MailService, useValue: mail },
      ],
    })
      .compile()
      .then((moduleRef) => ({
        service: moduleRef.get(DealersService),
        dealersRepo,
        usersRepo,
        sessionsService,
        audit,
        mail,
        notificationCreate,
      }));
  }

  it('registers a dealer application, auto-maps compliance centre, tells both Nissan approvers & audits', async () => {
    const { service, dealersRepo, usersRepo, audit, mail, notificationCreate } = await makeHarness();

    const res = await service.register({
      legalTradingName: baseDealer.legalName,
      dealerCode: baseDealer.dealerCode,
      nzbn: baseDealer.nzbn!,
      address: baseDealer.address,
      location: 'Hastings',
      region: "Hawke's Bay",
      primaryContactName: 'Mere Tipene',
      primaryContactEmail: 'mere@hbnissan.co.nz',
      primaryContactPhone: '+64 6 878 4100',
      cvsOption: 'AUTOHUB_MANAGED',
      termsAccepted: true,
    });

    expect(res.complianceCentreId).toBe('WLG');
    expect(dealersRepo.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ complianceCentreId: 'WLG' }),
    );
    expect(usersRepo.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ role: 'DEALER', dealerId: baseDealer.id }),
    );
    const recipients = mail.enqueue.mock.calls.map((call) => (call as unknown as [Tx, { to: string }])[1].to);
    expect(recipients).toEqual([
      'mere@hbnissan.co.nz',
      DEFAULT_PROGRAMME_SETTINGS.email.nissanFinancialServices.email,
      DEFAULT_PROGRAMME_SETTINGS.email.nissanNz.email,
    ]);
    const targets = notificationCreate.mock.calls.map(([args]) => args.data.targetRole);
    expect(targets).toEqual(['NISSAN_FINANCIAL_SERVICES', 'NISSAN_NZ', 'AUTOHUB_ADMIN']);
    expect(audit.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: AuditAction.DealerRegistered }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: AuditAction.TermsAccepted }),
    );
  });

  it('rejects duplicate registration details with 409 Conflict', async () => {
    const { service, dealersRepo } = await makeHarness();
    dealersRepo.findRegistrationConflict.mockResolvedValueOnce({ field: 'nzbn' } as never);

    await expect(
      service.register({
        legalTradingName: baseDealer.legalName,
        dealerCode: baseDealer.dealerCode,
        nzbn: baseDealer.nzbn!,
        address: baseDealer.address,
        location: 'Hastings',
        region: "Hawke's Bay",
        primaryContactName: 'Mere Tipene',
        primaryContactEmail: 'mere@hbnissan.co.nz',
        primaryContactPhone: '+64 6 878 4100',
        termsAccepted: true,
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('records the first Nissan approval without approving the dealership', async () => {
    const { service, dealersRepo, mail, audit } = await makeHarness();

    const res = await runAs(nfsStaff, () => service.approve(baseDealer.id, {}));

    expect(res.status).toBe('PENDING_APPROVAL');
    expect(res.nissanApprovals.nissanFinancialServices).toEqual({ approvedAt: now, approvedBy: 'Jane Reviewer' });
    expect(res.nissanApprovals.nissanNz).toBeNull();
    expect(res.purchasing).toEqual({ allowed: false, blockedReason: 'PENDING_APPROVAL' });
    expect(dealersRepo.lockForReview).toHaveBeenCalledWith(expect.anything(), baseDealer.id);
    expect(dealersRepo.recordApproval).toHaveBeenCalledWith(
      expect.anything(),
      baseDealer.id,
      expect.objectContaining({ organisation: 'NISSAN_FINANCIAL_SERVICES', completes: false, name: 'Jane Reviewer' }),
    );
    expect(mail.enqueue).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: AuditAction.DealerApprovalRecorded }),
    );
  });

  it('approves the dealership when the second Nissan organisation approves, and tells the dealer', async () => {
    const { service, dealersRepo, mail, audit } = await makeHarness();
    dealersRepo.findById.mockResolvedValueOnce({ ...baseDealer, nfsApprovedAt: now, nfsApprovedByName: 'Ana NFS' });

    const res = await runAs(nnzStaff, () => service.approve(baseDealer.id, {}));

    expect(res.status).toBe('APPROVED');
    expect(res.purchasing).toEqual({ allowed: true, blockedReason: null });
    expect(dealersRepo.recordApproval).toHaveBeenCalledWith(
      expect.anything(),
      baseDealer.id,
      expect.objectContaining({ organisation: 'NISSAN_NZ', completes: true }),
    );
    expect(mail.enqueue).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ to: baseDealer.primaryContactEmail, subject: 'Your dealership has been approved' }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: AuditAction.DealerApproved }),
    );
  });

  it('refuses a second approval from the same Nissan organisation', async () => {
    const { service, dealersRepo } = await makeHarness();
    dealersRepo.findById.mockResolvedValueOnce({ ...baseDealer, nfsApprovedAt: now, nfsApprovedByName: 'Ana NFS' });

    await expect(runAs(nfsStaff, () => service.approve(baseDealer.id, {}))).rejects.toThrow(ConflictException);
    expect(dealersRepo.recordApproval).not.toHaveBeenCalled();
  });

  it('lets only Nissan staff review an application', async () => {
    const { service, dealersRepo } = await makeHarness();
    const admin: Principal = { userId: 'admin-1', sessionId: 's1', email: 'ops@autohub.co.nz', role: 'AUTOHUB_ADMIN', dealerId: null };

    await expect(runAs(admin, () => service.approve(baseDealer.id, {}))).rejects.toThrow(ForbiddenException);
    await expect(runAs(admin, () => service.reject(baseDealer.id, { reason: 'No' }))).rejects.toThrow(ForbiddenException);
    expect(dealersRepo.lockForReview).not.toHaveBeenCalled();
  });

  it('stops an approved dealership from purchasing, emails the dealer and can resume it', async () => {
    const { service, dealersRepo, mail, audit } = await makeHarness();
    dealersRepo.findById.mockResolvedValueOnce({ ...baseDealer, status: 'APPROVED' });

    const stopped = await runAs(nnzStaff, () => service.stopPurchasing(baseDealer.id, { reason: 'Credit review' }));

    expect(stopped.purchasing).toEqual({ allowed: false, blockedReason: 'PURCHASING_STOPPED' });
    expect(dealersRepo.stopPurchasing).toHaveBeenCalledWith(
      expect.anything(),
      baseDealer.id,
      expect.objectContaining({ reason: 'Credit review', userId: nnzStaff.userId }),
    );
    expect(mail.enqueue).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ to: baseDealer.primaryContactEmail, subject: 'Purchases stopped for your dealership' }),
    );
    expect(audit.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: AuditAction.DealerPurchasingStopped }),
    );

    dealersRepo.findById.mockResolvedValueOnce({
      ...baseDealer,
      status: 'APPROVED',
      purchasingStoppedAt: now,
      purchasingStoppedByName: 'Jane Reviewer',
    });
    const resumed = await runAs(nfsStaff, () => service.resumePurchasing(baseDealer.id));
    expect(resumed.purchasing.allowed).toBe(true);
    expect(audit.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: AuditAction.DealerPurchasingResumed }),
    );
  });

  it('only stops approved dealerships that are not already stopped', async () => {
    const { service, dealersRepo } = await makeHarness();

    await expect(runAs(nfsStaff, () => service.stopPurchasing(baseDealer.id, {}))).rejects.toThrow(BadRequestException);

    dealersRepo.findById.mockResolvedValueOnce({ ...baseDealer, status: 'APPROVED', purchasingStoppedAt: now, purchasingStoppedByName: 'X' });
    await expect(runAs(nfsStaff, () => service.stopPurchasing(baseDealer.id, {}))).rejects.toThrow(ConflictException);

    await expect(runAs(nfsStaff, () => service.resumePurchasing(baseDealer.id))).rejects.toThrow(ConflictException);
    expect(dealersRepo.stopPurchasing).not.toHaveBeenCalled();
    expect(dealersRepo.resumePurchasing).not.toHaveBeenCalled();
  });

  it('revokes all user sessions when an approved dealership is suspended', async () => {
    const { service, dealersRepo, sessionsService } = await makeHarness();
    dealersRepo.findById.mockResolvedValueOnce({ ...baseDealer, status: 'APPROVED' });

    const res = await runAs(
      { userId: 'admin-1', sessionId: 's1', email: 'ops@autohub.co.nz', role: 'AUTOHUB_ADMIN', dealerId: null },
      () => service.adminUpdate(baseDealer.id, { status: 'SUSPENDED' }),
    );

    expect(res.status).toBe('SUSPENDED');
    expect(sessionsService.revokeAllForUser).toHaveBeenCalledTimes(1);
  });
});
