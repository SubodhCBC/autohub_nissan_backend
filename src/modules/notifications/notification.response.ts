import type { Notification } from '../../generated/prisma/client.js';
import type { NotificationType, UserRole } from '../../generated/prisma/enums.js';

export interface NotificationResponse {
  readonly id: string;
  readonly type: NotificationType;
  readonly title: string;
  readonly description: string;
  readonly targetRole: UserRole | null;
  readonly dealerId: string | null;
  readonly linkUrl: string | null;
  readonly createdAt: Date;
  readonly unread: boolean;
  readonly readAt: Date | null;
}

export type NotificationWithRead = Notification & {
  readonly reads: readonly { readonly readAt: Date }[];
};

export function toNotificationResponse(row: NotificationWithRead): NotificationResponse {
  const readEntry = row.reads[0] ?? null;
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    description: row.description,
    targetRole: row.targetRole,
    dealerId: row.dealerId,
    linkUrl: row.linkUrl,
    createdAt: row.createdAt,
    unread: readEntry === null,
    readAt: readEntry?.readAt ?? null,
  };
}
