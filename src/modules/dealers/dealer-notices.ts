import { randomUUID } from 'node:crypto';
import type { Tx } from '../../database/database.service.js';
import type { Dealer, NotificationType, UserRole } from '../../generated/prisma/client.js';

/** One in-app notification about a dealership. */
export interface DealerNotice {
  readonly type: NotificationType;
  readonly title: string;
  readonly description: string;
  readonly linkUrl: string;
  readonly targetRole: UserRole;
  /** Set on notifications for the dealership's own users. */
  readonly dealerId?: string;
  /** Set on a notification for one user only. */
  readonly userId?: string;
}

/**
 * Writes the notifications in one statement. createMany issues no RETURNING, which RLS would check
 * against the SELECT policy (Nissan staff cannot read what they send to a dealer or to AutoHub).
 */
export async function notify(tx: Tx, notices: readonly DealerNotice[]): Promise<void> {
  if (notices.length === 0) return;
  await tx.notification.createMany({
    data: notices.map((n) => ({
      id: randomUUID(),
      type: n.type,
      title: n.title,
      description: n.description,
      linkUrl: n.linkUrl,
      targetRole: n.targetRole,
      dealerId: n.dealerId ?? null,
      userId: n.userId ?? null,
    })),
  });
}

/** Where a Nissan user opens a dealership: decided ones under Dealer Lists, open applications under Dealer Requests. */
export function nissanDealerHref(dealer: Pick<Dealer, 'id' | 'status'>): string {
  return dealer.status === 'APPROVED' || dealer.status === 'SUSPENDED' || dealer.status === 'REJECTED'
    ? `/nissan/dealer-lists/${dealer.id}`
    : `/nissan/dealers/${dealer.id}`;
}

export const adminDealerHref = (dealerId: string) => `/admin/dealers/${dealerId}`;

type NoticeContent = Pick<DealerNotice, 'type' | 'title' | 'description'>;

/** The same notice for AutoHub administrators and both Nissan organisations. */
export function toStaffAndNissan(dealer: Pick<Dealer, 'id' | 'status'>, content: NoticeContent): DealerNotice[] {
  return [
    { ...content, targetRole: 'AUTOHUB_ADMIN', linkUrl: adminDealerHref(dealer.id) },
    { ...content, targetRole: 'NISSAN_FINANCIAL_SERVICES', linkUrl: nissanDealerHref(dealer) },
    { ...content, targetRole: 'NISSAN_NZ', linkUrl: nissanDealerHref(dealer) },
  ];
}

export function toAdmin(dealerId: string, content: NoticeContent): DealerNotice {
  return { ...content, targetRole: 'AUTOHUB_ADMIN', linkUrl: adminDealerHref(dealerId) };
}

export function toDealer(dealerId: string, content: NoticeContent & { readonly linkUrl: string }): DealerNotice {
  return { ...content, targetRole: 'DEALER', dealerId };
}
