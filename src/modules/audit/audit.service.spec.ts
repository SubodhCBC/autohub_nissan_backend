import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import { RequestContext } from '../../common/context/request-context.js';
import { DatabaseService, type Tx } from '../../database/database.service.js';
import { AuditAction } from './audit-actions.js';
import { AuditService, exportAuditLogsQuerySchema, listAuditLogsQuerySchema } from './audit.service.js';

describe('AuditService', () => {
  const occurredAt = new Date('2026-12-10T04:00:00Z');

  function makeService(rows: Record<string, unknown>[] = []) {
    const findMany = vi.fn().mockResolvedValue(rows);
    const createMany = vi.fn().mockResolvedValue({ count: 1 });
    const userFindMany = vi.fn().mockResolvedValue([{ id: 'u-1', fullName: 'Pat Buyer', email: 'pat@test.autohub.local' }]);
    const tx = {
      auditLog: {
        findMany,
        createMany,
      },
      user: { findMany: userFindMany },
    } as unknown as Tx;

    const db = {
      asCurrentUser: vi.fn((fn: (t: Tx) => Promise<unknown>) => fn(tx)),
      asSystem: vi.fn((fn: (t: Tx) => Promise<unknown>) => fn(tx)),
    };

    return Test.createTestingModule({
      providers: [AuditService, { provide: DatabaseService, useValue: db }],
    })
      .compile()
      .then((m) => ({ service: m.get(AuditService), findMany, createMany }));
  }

  it('validates extended filter and export query schemas', () => {
    expect(
      listAuditLogsQuerySchema.parse({
        actorRole: 'AUTOHUB_ADMIN',
        search: 'PUR-NZ',
        limit: 10,
      }),
    ).toMatchObject({ actorRole: 'AUTOHUB_ADMIN', search: 'PUR-NZ', limit: 10 });

    expect(exportAuditLogsQuerySchema.parse({})).toEqual({ limit: 5000 });
    expect(() =>
      exportAuditLogsQuerySchema.parse({
        from: '2026-12-10T00:00:00Z',
        to: '2026-12-09T00:00:00Z',
      }),
    ).toThrow(/must not be before from/);
  });

  it('applies actorRole and search filters and neutralizes formula injection in CSV export', async () => {
    const { service, findMany, createMany } = await makeService([
      {
        id: '01950000-0000-7000-8000-0000000000a1',
        occurredAt,
        action: 'purchases.buy_now',
        outcome: 'SUCCESS',
        actorUserId: '01950000-0000-7000-8000-0000000000u1',
        actorRole: 'DEALER',
        targetType: 'purchase',
        targetId: '=CMD()',
        ipAddress: '127.0.0.1',
        userAgent: 'vitest',
        requestId: 'req-1',
        metadata: { purchaseNumber: 'PUR-NZ-2026-001' },
      },
    ]);

    const result = await RequestContext.run(
      {
        requestId: 'req-audit-1',
        clientIp: '127.0.0.1',
        userAgent: 'vitest',
        principal: {
          userId: '01950000-0000-7000-8000-0000000000a0',
          sessionId: 'sess-1',
          email: 'admin@autohub.co.nz',
          role: 'AUTOHUB_ADMIN',
          dealerId: null,
        },
      },
      () => service.exportCsv({ limit: 100, actorRole: 'DEALER', search: 'PUR-NZ' }),
    );

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 100,
        orderBy: { id: 'desc' },
        where: expect.objectContaining({
          actorRole: 'DEALER',
          OR: expect.any(Array),
        }),
      }),
    );

    expect(createMany).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: AuditAction.AuditExported,
        outcome: 'SUCCESS',
        metadata: { rowCount: 1, actorRole: 'DEALER' },
      }),
    });

    expect(result.filename).toMatch(/^audit_log_\d{4}-\d{2}-\d{2}\.csv$/);
    expect(result.csv).toContain("'=CMD()");
    expect(result.csv).toContain('purchases.buy_now');
  });
});
