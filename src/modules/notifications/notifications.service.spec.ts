import { NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';
import type { Principal } from '../../common/context/principal.js';
import { RequestContext } from '../../common/context/request-context.js';
import { DatabaseService, type Tx } from '../../database/database.service.js';
import { type NotificationWithRead } from './notification.response.js';
import { NotificationsRepository, visibleNotificationWhere } from './notifications.repository.js';
import { NotificationsService } from './notifications.service.js';

function runAs<T>(principal: Principal, fn: () => Promise<T>): Promise<T> {
  return RequestContext.run(
    { requestId: 'req-notif-1', clientIp: '127.0.0.1', userAgent: 'vitest', principal },
    fn,
  );
}

describe('NotificationsService & role filtering', () => {
  const now = new Date('2026-12-10T05:00:00Z');
  const dealerId = '01950000-0000-7000-8000-0000000000d1';
  const userId = '01950000-0000-7000-8000-0000000000u1';

  const dealerPrincipal: Principal = {
    userId,
    sessionId: 's1',
    email: 'buyer@dealer.co.nz',
    role: 'DEALER',
    dealerId,
  };

  const nissanPrincipal: Principal = {
    userId: 'nfs-1',
    sessionId: 's2',
    email: 'reviewer@nissan-fs.example',
    role: 'NISSAN_FINANCIAL_SERVICES',
    dealerId: null,
  };

  const adminPrincipal: Principal = {
    userId: 'admin-1',
    sessionId: 's3',
    email: 'staff@autohub.co.nz',
    role: 'AUTOHUB_ADMIN',
    dealerId: null,
  };

  it('builds role-specific visibility filters', () => {
    const ownUser = (userId: string) => ({ OR: [{ userId: null }, { userId }] });
    expect(visibleNotificationWhere(dealerPrincipal)).toEqual({
      AND: [
        { OR: [{ targetRole: null }, { targetRole: 'DEALER' }] },
        { OR: [{ dealerId: null }, { dealerId }] },
        ownUser(dealerPrincipal.userId),
      ],
    });

    expect(visibleNotificationWhere(nissanPrincipal)).toEqual({
      AND: [{ OR: [{ targetRole: null }, { targetRole: 'NISSAN_FINANCIAL_SERVICES' }] }, ownUser('nfs-1')],
    });

    expect(visibleNotificationWhere(adminPrincipal)).toEqual({
      AND: [{ OR: [{ targetRole: null }, { targetRole: 'AUTOHUB_ADMIN' }] }, ownUser('admin-1')],
    });
  });

  it('lists notifications with per-user unread flag and unreadCount', async () => {
    const unreadRow: NotificationWithRead = {
      id: '01950000-0000-7000-8000-0000000000n1',
      type: 'PURCHASE_CONFIRMED',
      title: 'Purchase confirmed',
      description: 'Confirmed',
      targetRole: 'DEALER',
      dealerId,
      userId: null,
      linkUrl: '/purchases/p1',
      createdAt: now,
      reads: [],
    };
    const readRow: NotificationWithRead = {
      id: '01950000-0000-7000-8000-0000000000n2',
      type: 'STOCK_NEW',
      title: 'New stock',
      description: '3 vehicles added',
      targetRole: 'DEALER',
      dealerId: null,
      userId: null,
      linkUrl: '/dealer/stocks',
      createdAt: now,
      reads: [{ readAt: now }],
    };

    const tx = {} as Tx;
    const repo = {
      list: vi.fn().mockResolvedValue([unreadRow, readRow]),
      countUnread: vi.fn().mockResolvedValue(1),
      findVisibleById: vi.fn().mockResolvedValue(unreadRow),
      markRead: vi.fn().mockResolvedValue(undefined),
      markAllRead: vi.fn().mockResolvedValue(1),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        NotificationsService,
        { provide: DatabaseService, useValue: { asCurrentUser: (fn: (t: Tx) => Promise<unknown>) => fn(tx) } },
        { provide: NotificationsRepository, useValue: repo },
      ],
    }).compile();

    const service = moduleRef.get(NotificationsService);

    const listRes = await runAs(dealerPrincipal, () => service.list({ limit: 25 }));
    expect(listRes.unreadCount).toBe(1);
    expect(listRes.items[0]).toMatchObject({ id: unreadRow.id, unread: true, readAt: null });
    expect(listRes.items[1]).toMatchObject({ id: readRow.id, unread: false, readAt: now });

    const markRes = await runAs(dealerPrincipal, () => service.markRead(unreadRow.id));
    expect(repo.markRead).toHaveBeenCalledWith(tx, dealerPrincipal, unreadRow.id, expect.any(Date));
    expect(markRes.unread).toBe(false);

    const allRes = await runAs(dealerPrincipal, () => service.markAllRead());
    expect(allRes).toEqual({ markedRead: 1, unreadCount: 0 });
  });

  it('returns 404 when trying to mark an out-of-scope notification read', async () => {
    const tx = {} as Tx;
    const repo = {
      findVisibleById: vi.fn().mockResolvedValue(null),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        NotificationsService,
        { provide: DatabaseService, useValue: { asCurrentUser: (fn: (t: Tx) => Promise<unknown>) => fn(tx) } },
        { provide: NotificationsRepository, useValue: repo },
      ],
    }).compile();

    const service = moduleRef.get(NotificationsService);
    await expect(
      runAs(dealerPrincipal, () => service.markRead('01950000-0000-7000-8000-0000000000ff')),
    ).rejects.toThrow(NotFoundException);
  });
});
