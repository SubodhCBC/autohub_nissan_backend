import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { toCsv } from '../../common/csv/csv.js';
import { offsetArgs, pageQuerySchema, toNumberedPage, cursorPageArgs, toCursorPage, type Page } from '../../common/http/pagination.js';
import { DatabaseService, type Tx } from '../../database/database.service.js';
import type { AuditLog, Prisma, UserRole } from '../../generated/prisma/client.js';
import { AuditAction } from './audit-actions.js';
import { AuditService } from './audit.service.js';

/** The approval trail's filter tabs, by the dealer audit actions each one holds. */
const TRAIL_ACTIONS = {
  APPROVALS: [AuditAction.DealerApprovalRecorded, AuditAction.DealerApproved],
  STOPS: [
    AuditAction.DealerPurchasingStopped,
    AuditAction.DealerPurchasingResumed,
    AuditAction.DealerSuspended,
    AuditAction.DealerReinstated,
    AuditAction.DealerUserRestricted,
    AuditAction.DealerUserRestrictionLifted,
  ],
  APPLICATION: [
    AuditAction.DealerRegistered,
    AuditAction.DealerResubmitted,
    AuditAction.DealerReturned,
    AuditAction.DealerRejected,
    AuditAction.DealerUpdated,
  ],
} as const;

export const APPROVAL_TRAIL_FILTERS = ['ALL', 'APPROVALS', 'STOPS', 'APPLICATION'] as const;
type TrailFilter = (typeof APPROVAL_TRAIL_FILTERS)[number];

const EVENT_LABELS: Record<string, string> = {
  [AuditAction.DealerRegistered]: 'Application submitted',
  [AuditAction.DealerResubmitted]: 'Application resubmitted',
  [AuditAction.DealerReturned]: 'Returned for information',
  [AuditAction.DealerRejected]: 'Application rejected',
  [AuditAction.DealerUpdated]: 'Details updated',
  [AuditAction.DealerApprovalRecorded]: 'Approval given',
  [AuditAction.DealerApproved]: 'Dealer approved',
  [AuditAction.DealerPurchasingStopped]: 'Dealer restricted',
  [AuditAction.DealerPurchasingResumed]: 'Dealer restriction lifted',
  [AuditAction.DealerSuspended]: 'Dealer suspended',
  [AuditAction.DealerReinstated]: 'Dealer reinstated',
  [AuditAction.DealerUserRestricted]: 'User restricted',
  [AuditAction.DealerUserRestrictionLifted]: 'User restriction lifted',
};

const trailFilterShape = {
  filter: z.enum(APPROVAL_TRAIL_FILTERS).default('ALL'),
  /** Dealer name or code, or the name or email of who acted. */
  q: z.string().trim().min(1).max(120).optional(),
  dealerId: z.uuid().optional(),
};

/** Numbered pages (`page`, `limit`) or cursor pages, newest first. */
export const listApprovalTrailQuerySchema = pageQuerySchema.extend(trailFilterShape);
export type ListApprovalTrailQuery = z.infer<typeof listApprovalTrailQuerySchema>;

export const exportApprovalTrailQuerySchema = z.strictObject({
  ...trailFilterShape,
  limit: z.coerce.number().int().min(1).max(10_000).default(5_000),
});
export type ExportApprovalTrailQuery = z.infer<typeof exportApprovalTrailQuerySchema>;

export interface ApprovalTrailItemResponse {
  readonly id: string;
  readonly occurredAt: Date;
  readonly dealerId: string;
  /** Null once the dealership no longer exists. */
  readonly dealerName: string | null;
  readonly action: string;
  /** The action in words, e.g. "Approval given". */
  readonly event: string;
  /** Null for SYSTEM rows or a deleted user. */
  readonly actorName: string | null;
  readonly actorEmail: string | null;
  readonly actorRole: UserRole | null;
  /** The Nissan organisation that acted, when one did. */
  readonly org: 'NFS' | 'NNZ' | null;
  /** Reason, note or what changed, in words. */
  readonly details: string;
}

type Metadata = Record<string, unknown>;

const text = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);

function orgOf(row: AuditLog, metadata: Metadata): 'NFS' | 'NNZ' | null {
  const org = metadata['org'];
  if (org === 'NFS' || org === 'NNZ') return org;
  if (row.actorRole === 'NISSAN_FINANCIAL_SERVICES') return 'NFS';
  if (row.actorRole === 'NISSAN_NZ') return 'NNZ';
  return null;
}

/** What a trail row says beyond its event: the reason, the note, or what changed. */
function detailsOf(action: string, metadata: Metadata, org: string | null): string {
  const reason = text(metadata['reason']);
  const note = text(metadata['note']);
  const email = text(metadata['email']);
  switch (action) {
    case AuditAction.DealerRegistered:
      return text(metadata['dealerCode']) ? `Dealer code ${String(metadata['dealerCode'])}` : '';
    case AuditAction.DealerApprovalRecorded: {
      const awaiting = text(metadata['awaiting']);
      return [org ? `Approved for ${org}` : 'Approved', awaiting ? `waiting for ${awaiting}` : null].filter(Boolean).join('; ');
    }
    case AuditAction.DealerApproved:
      return 'Both Nissan organisations have approved';
    case AuditAction.DealerReturned: {
      const cleared = Array.isArray(metadata['clearedApprovals']) ? (metadata['clearedApprovals'] as unknown[]) : [];
      return [reason, cleared.length > 0 ? `Approvals cleared: ${cleared.map(String).join(', ')}` : null]
        .filter(Boolean)
        .join('. ');
    }
    case AuditAction.DealerUpdated: {
      const fields = Array.isArray(metadata['updatedFields']) ? (metadata['updatedFields'] as unknown[]) : [];
      return fields.length > 0 ? `Changed: ${fields.map(String).join(', ')}` : '';
    }
    case AuditAction.DealerUserRestricted:
      return [email, reason].filter(Boolean).join(': ');
    case AuditAction.DealerUserRestrictionLifted:
      return [email, note].filter(Boolean).join(': ');
    default:
      return reason ?? note ?? '';
  }
}

/**
 * The dealer approval trail: who approved, returned, rejected, restricted, suspended or lifted what,
 * and when. Read by AutoHub staff and Nissan staff (RLS gives Nissan the dealer audit rows only).
 */
@Injectable()
export class ApprovalTrailService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  list({ cursor, limit, page, ...filters }: ListApprovalTrailQuery): Promise<Page<ApprovalTrailItemResponse>> {
    return this.db.asCurrentUser(async (tx) => {
      const where = await trailWhere(tx, filters);
      if (!where) return page !== undefined ? toNumberedPage([], 0, page) : { items: [], nextCursor: null };
      if (page !== undefined) {
        const rows = await tx.auditLog.findMany({ ...offsetArgs({ page, limit }), orderBy: { id: 'desc' }, where });
        const total = await tx.auditLog.count({ where });
        return toNumberedPage(await toItems(tx, rows), total, page);
      }
      const rows = await tx.auditLog.findMany({ ...cursorPageArgs({ cursor, limit }), where });
      const items = new Map((await toItems(tx, rows.slice(0, limit))).map((item) => [item.id, item]));
      return toCursorPage(rows, limit, (row) => items.get(row.id)!);
    });
  }

  /** The trail as CSV (UTF-8 with BOM, for Excel), formula-injection safe. */
  exportCsv({ limit, ...filters }: ExportApprovalTrailQuery): Promise<{ readonly filename: string; readonly csv: string }> {
    return this.db.asCurrentUser(async (tx) => {
      const where = await trailWhere(tx, filters);
      const rows = where ? await tx.auditLog.findMany({ take: limit, orderBy: { id: 'desc' }, where }) : [];
      const items = await toItems(tx, rows);

      await this.audit.record(tx, {
        action: AuditAction.AuditExported,
        outcome: 'SUCCESS',
        metadata: { report: 'approval-trail', rowCount: items.length, filter: filters.filter },
      });

      const when = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Pacific/Auckland',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
      const csv = toCsv(
        ['Date and time', 'Dealer', 'Event', 'By', 'Organisation', 'Email', 'Details'],
        items.map((item) => [
          when.format(item.occurredAt).replace(',', ''),
          item.dealerName ?? item.dealerId,
          item.event,
          item.actorName ?? 'System',
          item.org ?? (item.actorRole === 'AUTOHUB_ADMIN' ? 'AutoHub' : ''),
          item.actorEmail ?? '',
          item.details,
        ]),
      );
      const stamp = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland' }).format(new Date());
      return { filename: `approval_trail_${stamp}.csv`, csv: `﻿${csv}` };
    });
  }
}

/** The filters as a query; null when the search matches no dealer and no person (no rows). */
async function trailWhere(
  tx: Tx,
  filters: { readonly filter: TrailFilter; readonly q?: string; readonly dealerId?: string },
): Promise<Prisma.AuditLogWhereInput | null> {
  const actions =
    filters.filter === 'ALL' ? Object.values(TRAIL_ACTIONS).flat() : [...TRAIL_ACTIONS[filters.filter]];
  const where: Prisma.AuditLogWhereInput = {
    targetType: 'dealer',
    outcome: 'SUCCESS',
    action: { in: actions },
    ...(filters.dealerId ? { targetId: filters.dealerId } : {}),
  };
  if (!filters.q) return where;

  const contains = { contains: filters.q, mode: 'insensitive' as const };
  const dealers = await tx.dealer.findMany({
    where: { OR: [{ legalName: contains }, { dealerCode: contains }] },
    select: { id: true },
    take: 500,
  });
  // RLS: Nissan staff find dealer users and people who acted on a dealership.
  const actors = await tx.user.findMany({
    where: { OR: [{ fullName: contains }, { email: contains }] },
    select: { id: true },
    take: 500,
  });
  if (dealers.length === 0 && actors.length === 0) return null;
  return {
    AND: [
      where,
      {
        OR: [
          ...(dealers.length > 0 ? [{ targetId: { in: dealers.map((d) => d.id) } }] : []),
          ...(actors.length > 0 ? [{ actorUserId: { in: actors.map((a) => a.id) } }] : []),
        ],
      },
    ],
  };
}

async function toItems(tx: Tx, rows: readonly AuditLog[]): Promise<ApprovalTrailItemResponse[]> {
  const dealerIds = [...new Set(rows.flatMap((r) => (r.targetId ? [r.targetId] : [])))];
  const actorIds = [...new Set(rows.flatMap((r) => (r.actorUserId ? [r.actorUserId] : [])))];
  const dealers =
    dealerIds.length > 0
      ? await tx.dealer.findMany({ where: { id: { in: dealerIds } }, select: { id: true, legalName: true } })
      : [];
  const actors =
    actorIds.length > 0
      ? await tx.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, fullName: true, email: true } })
      : [];
  const dealerNames = new Map(dealers.map((d) => [d.id, d.legalName]));
  const people = new Map(actors.map((a) => [a.id, a]));

  return rows.map((row) => {
    const metadata = (row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
      ? row.metadata
      : {}) as Metadata;
    const org = orgOf(row, metadata);
    const actor = row.actorUserId ? people.get(row.actorUserId) : undefined;
    return {
      id: row.id,
      occurredAt: row.occurredAt,
      dealerId: row.targetId ?? '',
      dealerName: (row.targetId && dealerNames.get(row.targetId)) || null,
      action: row.action,
      event: EVENT_LABELS[row.action] ?? row.action,
      actorName: actor?.fullName ?? null,
      actorEmail: actor?.email ?? null,
      actorRole: row.actorRole,
      org,
      details: detailsOf(row.action, metadata, org),
    };
  });
}
