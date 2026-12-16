import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import type { Principal } from '../../common/context/principal.js';
import { RequestContext } from '../../common/context/request-context.js';
import { DatabaseService, type Tx } from '../../database/database.service.js';
import { AuditAction } from '../audit/audit-actions.js';
import { AuditService } from '../audit/audit.service.js';
import { DEFAULT_PROGRAMME_SETTINGS } from '../pricing/pricing.defaults.js';
import { SettingsRepository, type ProgrammeSettingsRecord } from './settings.repository.js';
import { SettingsService } from './settings.service.js';

function runAs<T>(principal: Principal, fn: () => Promise<T>): Promise<T> {
  return RequestContext.run(
    { requestId: 'req-test-1', clientIp: '127.0.0.1', userAgent: 'vitest', principal },
    fn,
  );
}

describe('SettingsService', () => {
  const stored: ProgrammeSettingsRecord = {
    ...DEFAULT_PROGRAMME_SETTINGS,
    updatedAt: new Date('2026-12-10T00:00:00Z'),
  };

  async function buildHarness() {
    const fakeTx = {} as Tx;
    const db = {
      asSystem: vi.fn(async (work: (tx: Tx) => Promise<unknown>) => work(fakeTx)),
      asCurrentUser: vi.fn(async (work: (tx: Tx) => Promise<unknown>) => work(fakeTx)),
    };
    const repo = {
      ensureSeeded: vi.fn(async () => undefined),
      findCurrent: vi.fn(async () => stored),
      update: vi.fn(async (_tx: Tx, input: { listingHours?: number }) => ({
        ...stored,
        listingHours: input.listingHours ?? stored.listingHours,
      })),
    };
    const audit = {
      record: vi.fn(async () => undefined),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        SettingsService,
        { provide: DatabaseService, useValue: db },
        { provide: SettingsRepository, useValue: repo },
        { provide: AuditService, useValue: audit },
      ],
    }).compile();

    return {
      service: moduleRef.get(SettingsService),
      db,
      repo,
      audit,
    };
  }

  it('seeds default programme settings on module init', async () => {
    const { service, repo } = await buildHarness();
    await service.onModuleInit();
    expect(repo.ensureSeeded).toHaveBeenCalledTimes(1);
  });

  it('returns dealer-safe view to dealers and full view to AutoHub admins', async () => {
    const { service } = await buildHarness();

    const dealerView = await runAs(
      { userId: 'u1', sessionId: 's1', email: 'd@dealer.co.nz', role: 'DEALER', dealerId: 'd1' },
      () => service.getForCurrentUser(),
    );
    expect(dealerView).not.toHaveProperty('pricing');
    expect(dealerView).not.toHaveProperty('email');
    expect(dealerView).toHaveProperty('componentBLabels');

    const adminView = await runAs(
      { userId: 'u2', sessionId: 's2', email: 'ops@autohub.co.nz', role: 'AUTOHUB_ADMIN', dealerId: null },
      () => service.getForCurrentUser(),
    );
    expect(adminView).toHaveProperty('pricing');
    expect(adminView).toHaveProperty('email');
  });

  it('updates settings inside asCurrentUser and records an audit event', async () => {
    const { service, db, audit } = await buildHarness();

    const res = await runAs(
      { userId: 'u2', sessionId: 's2', email: 'ops@autohub.co.nz', role: 'AUTOHUB_ADMIN', dealerId: null },
      () => service.update({ listingHours: 96 }),
    );

    expect(db.asCurrentUser).toHaveBeenCalledTimes(1);
    expect(res.listingHours).toBe(96);
    expect(audit.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: AuditAction.SettingsUpdated,
        outcome: 'SUCCESS',
        metadata: expect.objectContaining({ updatedSections: ['listingHours'], listingHours: 96 }),
      }),
    );
  });
});
