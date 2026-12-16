import { Injectable } from '@nestjs/common';
import type { Principal } from '../../common/context/principal.js';
import { cursorPageArgs } from '../../common/http/pagination.js';
import type { Tx } from '../../database/database.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { NotificationWithRead } from './notification.response.js';
import type { ListNotificationsQuery } from './notifications.schemas.js';

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

/**
 * Notifications meant for the caller: untargeted or for its role, and for a dealer only its own
 * dealership's. RLS applies the same rule (and keeps new-stock notices from dealers that may not
 * browse); this filter keeps the query and its counts on the caller's own feed.
 */
export function visibleNotificationWhere(principal: Principal): Prisma.NotificationWhereInput {
  // A notification for one user only (e.g. their own Buy Now restriction) is in that user's feed alone.
  const ownUser: Prisma.NotificationWhereInput = { OR: [{ userId: null }, { userId: principal.userId }] };
  if (principal.role === 'DEALER') {
    return {
      AND: [
        { OR: [{ targetRole: null }, { targetRole: 'DEALER' }] },
        { OR: [{ dealerId: null }, { dealerId: principal.dealerId ?? NIL_UUID }] },
        ownUser,
      ],
    };
  }
  return {
    AND: [{ OR: [{ targetRole: null }, { targetRole: principal.role }] }, ownUser],
  };
}

@Injectable()
export class NotificationsRepository {
  list(tx: Tx, principal: Principal, query: ListNotificationsQuery): Promise<NotificationWithRead[]> {
    const { unreadOnly, type, ...page } = query;
    const filters: Prisma.NotificationWhereInput[] = [visibleNotificationWhere(principal)];
    if (type) filters.push({ type });
    if (unreadOnly) filters.push({ reads: { none: { userId: principal.userId } } });

    return tx.notification.findMany({
      ...cursorPageArgs(page),
      where: { AND: filters },
      include: {
        reads: {
          where: { userId: principal.userId },
          select: { readAt: true },
          take: 1,
        },
      },
    });
  }

  countUnread(tx: Tx, principal: Principal): Promise<number> {
    return tx.notification.count({
      where: {
        AND: [visibleNotificationWhere(principal), { reads: { none: { userId: principal.userId } } }],
      },
    });
  }

  findVisibleById(tx: Tx, principal: Principal, id: string): Promise<NotificationWithRead | null> {
    return tx.notification.findFirst({
      where: { AND: [{ id }, visibleNotificationWhere(principal)] },
      include: {
        reads: {
          where: { userId: principal.userId },
          select: { readAt: true },
          take: 1,
        },
      },
    });
  }

  async markRead(tx: Tx, principal: Principal, notificationId: string, readAt: Date): Promise<void> {
    await tx.notificationRead.createMany({
      data: [{ notificationId, userId: principal.userId, readAt }],
      skipDuplicates: true,
    });
  }

  async markAllRead(tx: Tx, principal: Principal, readAt: Date): Promise<number> {
    const unread = await tx.notification.findMany({
      where: {
        AND: [visibleNotificationWhere(principal), { reads: { none: { userId: principal.userId } } }],
      },
      select: { id: true },
    });
    if (unread.length === 0) return 0;

    await tx.notificationRead.createMany({
      data: unread.map((n) => ({ notificationId: n.id, userId: principal.userId, readAt })),
      skipDuplicates: true,
    });
    return unread.length;
  }
}
