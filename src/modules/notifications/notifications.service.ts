import { Injectable, NotFoundException } from '@nestjs/common';
import { RequestContext } from '../../common/context/request-context.js';
import { toCursorPage, type CursorPage } from '../../common/http/pagination.js';
import { DatabaseService } from '../../database/database.service.js';
import { toNotificationResponse, type NotificationResponse } from './notification.response.js';
import { NotificationsRepository } from './notifications.repository.js';
import type { ListNotificationsQuery } from './notifications.schemas.js';

export interface NotificationPageResponse extends CursorPage<NotificationResponse> {
  readonly unreadCount: number;
}

export interface MarkNotificationReadResponse {
  readonly id: string;
  readonly unread: false;
  readonly readAt: Date;
  readonly unreadCount: number;
}

export interface MarkAllNotificationsReadResponse {
  readonly markedRead: number;
  readonly unreadCount: number;
}

@Injectable()
export class NotificationsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly notifications: NotificationsRepository,
  ) {}

  async list(query: ListNotificationsQuery): Promise<NotificationPageResponse> {
    const principal = this.requirePrincipal();

    return this.db.asCurrentUser(async (tx) => {
      const rows = await this.notifications.list(tx, principal, query);
      const unreadCount = await this.notifications.countUnread(tx, principal);
      const page = toCursorPage(rows, query.limit, toNotificationResponse);
      return {
        ...page,
        unreadCount,
      };
    });
  }

  async markRead(id: string): Promise<MarkNotificationReadResponse> {
    const principal = this.requirePrincipal();
    const now = new Date();

    return this.db.asCurrentUser(async (tx) => {
      const existing = await this.notifications.findVisibleById(tx, principal, id);
      if (!existing) throw new NotFoundException('Notification not found');

      if (existing.reads.length === 0) {
        await this.notifications.markRead(tx, principal, id, now);
      }
      const unreadCount = await this.notifications.countUnread(tx, principal);
      return {
        id,
        unread: false,
        readAt: existing.reads[0]?.readAt ?? now,
        unreadCount,
      };
    });
  }

  async markAllRead(): Promise<MarkAllNotificationsReadResponse> {
    const principal = this.requirePrincipal();
    const now = new Date();

    return this.db.asCurrentUser(async (tx) => {
      const markedRead = await this.notifications.markAllRead(tx, principal, now);
      return { markedRead, unreadCount: 0 };
    });
  }

  private requirePrincipal() {
    const principal = RequestContext.principal();
    if (!principal) throw new Error('NotificationsService requires an authenticated principal');
    return principal;
  }
}
