import { ConflictException, ForbiddenException } from '@nestjs/common';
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
    purchasingStoppedByRole: null,
    suspendedAt: null,
    suspendedByUserId: null,
    suspendedByName: null,
    suspendedByRole: null,
    suspensionReason: null,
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
    const notificationCreateMany = vi.fn(async (_args: { data: { targetRole: string; type: string }[] }) => ({ count: 1 }));
    const fakeTx = {
      notification: { createMany: notificationCreateMany },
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
        purchasingStoppedByRole: 'NISSAN_NZ' as const,
        purchasingStopReason: 'Credit review',
      })),
      resumePurchasing: vi.fn(async () => ({ ...baseDealer, status: 'APPROVED' as const })),
      returnForInfo: vi.fn(async () => ({ ...baseDealer, status: 'RETURNED_FOR_INFO' as const, returnReason: 'Need street no' })),
      reject: vi.fn(async () => ({ ...baseDealer, status: 'REJECTED' as const, returnReason: 'Not authorised' })),
      suspend: vi.fn(async () => ({
        ...baseDealer,
        status: 'SUSPENDED' as const,
        suspendedAt: now,
        suspendedByName: 'Jane Reviewer',
        suspendedByRole: 'NISSAN_FINANCIAL_SERVICES' as const,
        suspensionReason: 'Licence lapsed',
      })),
      reinstate: vi.fn(async () => ({ ...baseDealer, status: 'APPROVED' as const })),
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
        notificationCreateMany,
      }));
  }

  it('registers a dealer application, auto-maps compliance centre, tells both Nissan approvers & audits', async () => {
    const { service, dealersRepo, usersRepo, audit, mail, notificationCreateMany } = await makeHarness();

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
    const targets = notificationCreateMany.mock.calls.flatMap(([args]) => args.data.map((n) => n.targetRole));
    expect(targets.sort()).toEqual(['AUTOHUB_ADMIN', 'NISSAN_FINANCIAL_SERVICES', 'NISSAN_NZ']);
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
    const { service, dealersRepo, mail, audit, notificationCreateMany } = await makeHarness();

    const res = await runAs(nfsStaff, () => service.approve(baseDealer.id, 'NISSAN_FINANCIAL_SERVICES', {}));

    expect(res.status).toBe('PENDING_APPROVAL');
    expect(res.approvals).toEqual({
      NFS: { at: now, byUserId: null, byName: 'Jane Reviewer', legacy: false },
      NNZ: null,
      complete: false,
      waitingOn: ['NNZ'],
    });
    // The other organisation is told its approval is needed.
    expect(notificationCreateMany.mock.calls.flatMap(([args]) => args.data)).toEqual([
      expect.objectContaining({ type: 'DEALER_APPROVAL_PROGRESS', targetRole: 'NISSAN_NZ' }),
    ]);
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

    const res = await runAs(nnzStaff, () => service.approve(baseDealer.id, 'NISSAN_NZ', undefined));

    expect(res.status).toBe('APPROVED');
    expect(res.approvals.complete).toBe(true);
    expect(res.approvals.waitingOn).toEqual([]);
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

    await expect(runAs(nfsStaff, () => service.approve(baseDealer.id, 'NISSAN_FINANCIAL_SERVICES', {}))).rejects.toThrow(
      'Nissan Financial Services has already approved this dealer.',
    );
    expect(dealersRepo.recordApproval).not.toHaveBeenCalled();
  });

  it('lets each Nissan organisation approve only for itself, and only Nissan staff review', async () => {
    const { service, dealersRepo } = await makeHarness();
    const admin: Principal = { userId: 'admin-1', sessionId: 's1', email: 'ops@autohub.co.nz', role: 'AUTOHUB_ADMIN', dealerId: null };

    await expect(runAs(nnzStaff, () => service.approve(baseDealer.id, 'NISSAN_FINANCIAL_SERVICES', {}))).rejects.toThrow(
      'Only Nissan Financial Services staff can give this approval.',
    );
    await expect(runAs(admin, () => service.approve(baseDealer.id, 'NISSAN_NZ', {}))).rejects.toThrow(ForbiddenException);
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
      expect.objectContaining({ reason: 'Credit review', userId: nnzStaff.userId, role: 'NISSAN_NZ' }),
    );
    expect(mail.enqueue).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ to: baseDealer.primaryContactEmail, subject: 'Purchases stopped for your dealership' }),
    );
    expect(stopped.purchasingStop).toEqual({ at: now, byName: 'Jane Reviewer', org: 'NNZ', reason: 'Credit review' });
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
    const resumed = await runAs(nfsStaff, () => service.resumePurchasing(baseDealer.id, { note: 'Review done' }));
    expect(resumed.purchasing.allowed).toBe(true);
    expect(audit.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: AuditAction.DealerPurchasingResumed }),
    );
  });

  it('only stops approved dealerships that are not already stopped', async () => {
    const { service, dealersRepo } = await makeHarness();

    await expect(runAs(nfsStaff, () => service.stopPurchasing(baseDealer.id, { reason: 'x' }))).rejects.toThrow(
      'Only an approved dealer can be restricted.',
    );

    dealersRepo.findById.mockResolvedValueOnce({ ...baseDealer, status: 'APPROVED', purchasingStoppedAt: now, purchasingStoppedByName: 'X' });
    await expect(runAs(nfsStaff, () => service.stopPurchasing(baseDealer.id, { reason: 'x' }))).rejects.toThrow(ConflictException);

    await expect(runAs(nfsStaff, () => service.resumePurchasing(baseDealer.id, undefined))).rejects.toThrow(
      'This dealer is not restricted.',
    );
    expect(dealersRepo.stopPurchasing).not.toHaveBeenCalled();
    expect(dealersRepo.resumePurchasing).not.toHaveBeenCalled();
  });

  it('Nissan suspends an approved dealership, revoking its users\' sessions, and can reinstate it', async () => {
    const { service, dealersRepo, sessionsService, audit, mail } = await makeHarness();
    dealersRepo.findById.mockResolvedValueOnce({ ...baseDealer, status: 'APPROVED' });

    const res = await runAs(nfsStaff, () => service.suspend(baseDealer.id, { reason: 'Licence lapsed' }));

    expect(res.status).toBe('SUSPENDED');
    expect(res.suspension).toEqual({ at: now, byName: 'Jane Reviewer', org: 'NFS', reason: 'Licence lapsed' });
    expect(sessionsService.revokeAllForUser).toHaveBeenCalledTimes(1);
    expect(mail.enqueue).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ subject: 'Your dealership has been suspended' }),
    );

    // Only a suspended dealership is reinstated.
    await expect(runAs(nnzStaff, () => service.reinstate(baseDealer.id, undefined))).rejects.toThrow(
      'This dealer is not suspended.',
    );
    dealersRepo.findById.mockResolvedValueOnce({ ...baseDealer, status: 'SUSPENDED' });
    const reinstated = await runAs(nnzStaff, () => service.reinstate(baseDealer.id, { note: 'Licence renewed' }));
    expect(reinstated.status).toBe('APPROVED');
    expect(audit.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: AuditAction.DealerReinstated }),
    );
  });

  it('shows a dealership approved before dual approval as approved by both (legacy)', async () => {
    const { service, dealersRepo } = await makeHarness();
    dealersRepo.findById.mockResolvedValueOnce({ ...baseDealer, status: 'APPROVED', approvedAt: now, approvedByName: null });

    const res = await runAs(nfsStaff, () => service.findOne(baseDealer.id));

    const legacy = { at: now, byUserId: null, byName: 'Approved before dual approval', legacy: true };
    expect(res.approvals).toEqual({ NFS: legacy, NNZ: legacy, complete: true, waitingOn: [] });
  });
});
