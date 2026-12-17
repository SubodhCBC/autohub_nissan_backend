import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { RequestContext } from '../../common/context/request-context.js';
import { toCsv } from '../../common/csv/csv.js';
import {
  cursorPageArgs,
  offsetArgs,
  pageQuerySchema,
  toCursorPage,
  toNumberedPage,
  type Page,
} from '../../common/http/pagination.js';
import { DatabaseService, type Tx } from '../../database/database.service.js';
import type { AuditLog, AuditOutcome, Prisma, UserRole } from '../../generated/prisma/client.js';
import { AuditOutcome as AuditOutcomeEnum, UserRole as UserRoleEnum } from '../../generated/prisma/enums.js';
import { AuditAction } from './audit-actions.js';
import { auditChangesOf, type AuditChangeView } from './audit-changes.js';
import { AUDIT_CATEGORIES, auditActionsIn, auditCategoryOf, type AuditCategory } from './audit-categories.js';

const auditFilterSchema = z.strictObject({
  action: z.string().regex(/^[a-z_.]{1,64}$/).optional(),
  outcome: z.enum(AuditOutcomeEnum).optional(),
  actorUserId: z.uuid().optional(),
  /** A user role, or SYSTEM for rows written by background jobs and unauthenticated flows. */
  actorRole: z.enum(['SYSTEM', ...Object.values(UserRoleEnum)]).optional(),
  category: z.enum(AUDIT_CATEGORIES).optional(),
  targetType: z.string().regex(/^[a-z_]{1,64}$/).optional(),
  targetId: z.string().max(64).optional(),
  search: z.string().trim().min(1).max(120).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
});

const dateRangeMessage = { path: ['to'], message: 'must not be before from' };

/** Cursor page plus optional filters for GET /audit-logs. */
export const listAuditLogsQuerySchema = pageQuerySchema
  .extend(auditFilterSchema.shape)
  .refine((query) => !query.from || !query.to || query.from <= query.to, dateRangeMessage);

export type ListAuditLogsQuery = z.infer<typeof listAuditLogsQuerySchema>;

export const exportAuditLogsQuerySchema = auditFilterSchema
  .extend({
    limit: z.coerce.number().int().min(1).max(10_000).default(5_000),
  })
  .refine((query) => !query.from || !query.to || query.from <= query.to, dateRangeMessage);

export type ExportAuditLogsQuery = z.infer<typeof exportAuditLogsQuerySchema>;

export interface AuditEntry {
  readonly action: AuditAction;
  readonly outcome: AuditOutcome;
  /** Defaults to the authenticated caller, when there is one. */
  readonly actor?: { readonly userId: string; readonly role: UserRole } | null;
  readonly target?: { readonly type: string; readonly id: string };
  /** Non-sensitive context only. Never pass passwords, tokens, codes or secrets. */
  readonly metadata?: Prisma.InputJsonObject;
}

/**
 * Writes to the append-only audit log. Request metadata (request id, client IP,
 * user agent) is taken from the request context automatically.
 *
 * Pass the caller's transaction when the event must commit atomically with the
 * change it describes.
 */
@Injectable()
export class AuditService {
  constructor(private readonly db: DatabaseService) {}

  async record(tx: Tx, entry: AuditEntry): Promise<void> {
    const context = RequestContext.current();
    const principal = context?.principal ?? null;
    const actor = entry.actor === undefined ? principal : entry.actor;

    // createMany issues a plain INSERT without RETURNING: writers may append to
    // the audit log but, by RLS design, only platform staff can read it back.
    await tx.auditLog.createMany({
      data: {
        action: entry.action,
        outcome: entry.outcome,
        actorUserId: actor?.userId ?? null,
        actorRole: actor?.role ?? null,
        targetType: entry.target?.type ?? null,
        targetId: entry.target?.id ?? null,
        ipAddress: context?.clientIp ?? null,
        userAgent: context?.userAgent ?? null,
        requestId: context?.requestId ?? null,
        metadata: entry.metadata,
      },
    });
  }

  /** For events outside any business transaction (e.g. a denied request). */
  recordStandalone(entry: AuditEntry): Promise<void> {
    return this.db.asSystem((tx) => this.record(tx, entry));
  }

  /** Newest first. RLS additionally restricts audit reads to platform staff. */
  list({ cursor, limit, page, ...filters }: ListAuditLogsQuery): Promise<Page<AuditLogResponse>> {
    return this.db.asCurrentUser(async (tx) => {
      const where = buildAuditWhere(filters, await searchActorIds(tx, filters.search));
      if (page !== undefined) {
        const rows = await tx.auditLog.findMany({ ...offsetArgs({ page, limit }), orderBy: { id: 'desc' }, where });
        const total = await tx.auditLog.count({ where });
        const actors = await actorsOf(tx, rows);
        return toNumberedPage(
          rows.map((row) => toAuditLogResponse(row, actors)),
          total,
          page,
        );
      }
      const rows = await tx.auditLog.findMany({
        ...cursorPageArgs({ cursor, limit }),
        where,
      });
      const actors = await actorsOf(tx, rows.slice(0, limit));
      return toCursorPage(rows, limit, (row) => toAuditLogResponse(row, actors));
    });
  }

  /** Rows per category over the other filters (category itself left out). */
  counts(filters: AuditFilterInput): Promise<{ all: number; byCategory: Record<AuditCategory, number> }> {
    return this.db.asCurrentUser(async (tx) => {
      const groups = await tx.auditLog.groupBy({
        by: ['action'],
        where: buildAuditWhere({ ...filters, category: undefined }, await searchActorIds(tx, filters.search)),
        _count: { _all: true },
      });
      const byCategory = Object.fromEntries(AUDIT_CATEGORIES.map((c) => [c, 0])) as Record<AuditCategory, number>;
      let all = 0;
      for (const group of groups) {
        all += group._count._all;
        const category = auditCategoryOf(group.action);
        if (category) byCategory[category] += group._count._all;
      }
      return { all, byCategory };
    });
  }

  /** Exports matching audit rows as RFC 4180 CSV with formula-injection protection. */
  exportCsv({ limit, ...filters }: ExportAuditLogsQuery): Promise<{ readonly filename: string; readonly csv: string }> {
    return this.db.asCurrentUser(async (tx) => {
      const rows = await tx.auditLog.findMany({
        take: limit,
        orderBy: { id: 'desc' },
        where: buildAuditWhere(filters, await searchActorIds(tx, filters.search)),
      });
      const actors = await actorsOf(tx, rows);

      await this.record(tx, {
        action: AuditAction.AuditExported,
        outcome: 'SUCCESS',
        metadata: {
          rowCount: rows.length,
          ...(filters.action ? { actionFilter: filters.action } : {}),
          ...(filters.actorRole ? { actorRole: filters.actorRole } : {}),
        },
      });

      const csv = toCsv(
        [
          'occurred_at',
          'category',
          'action',
          'outcome',
          'actor_user_id',
          'actor_name',
          'actor_email',
          'actor_role',
          'target_type',
          'target_id',
          'ip_address',
          'request_id',
          'changes',
          'metadata',
        ],
        rows.map((row) => [
          row.occurredAt.toISOString(),
          auditCategoryOf(row.action) ?? '',
          row.action,
          row.outcome,
          row.actorUserId ?? '',
          (row.actorUserId && actors.get(row.actorUserId)?.fullName) || '',
          (row.actorUserId && actors.get(row.actorUserId)?.email) || '',
          row.actorRole ?? 'SYSTEM',
          row.targetType ?? '',
          row.targetId ?? '',
          row.ipAddress ?? '',
          row.requestId ?? '',
          auditChangesOf(row.metadata)
            .map((c) => `${c.label}: ${c.from ?? '—'} → ${c.to ?? '—'}`)
            .join('; '),
          row.metadata === null || row.metadata === undefined ? '' : JSON.stringify(row.metadata),
        ]),
      );
      const stamp = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland' }).format(new Date());
      return { filename: `audit_log_${stamp}.csv`, csv };
    });
  }
}

export type AuditFilterInput = z.infer<typeof auditFilterSchema>;

/** For GET /audit-logs/counts. */
export const auditCountsQuerySchema = auditFilterSchema;

/** Users whose name or email contains the search text: the audit search also finds their rows. */
async function searchActorIds(tx: Tx, search: string | undefined): Promise<string[]> {
  if (!search) return [];
  const users = await tx.user.findMany({
    where: {
      OR: [
        { fullName: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
      ],
    },
    select: { id: true },
    take: 500,
  });
  return users.map((u) => u.id);
}

type ActorInfo = { readonly fullName: string; readonly email: string };

/** Name and email of the actors on a page of rows (RLS: staff see all users). */
async function actorsOf(tx: Tx, rows: readonly AuditLog[]): Promise<Map<string, ActorInfo>> {
  const ids = [...new Set(rows.flatMap((r) => (r.actorUserId ? [r.actorUserId] : [])))];
  if (ids.length === 0) return new Map();
  const users = await tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true, email: true } });
  return new Map(users.map((u) => [u.id, { fullName: u.fullName, email: u.email }]));
}

function buildAuditWhere(filters: AuditFilterInput, searchActors: readonly string[] = []): Prisma.AuditLogWhereInput {
  return {
    action: filters.action,
    outcome: filters.outcome,
    actorUserId: filters.actorUserId,
    ...(filters.actorRole === 'SYSTEM'
      ? { actorRole: null }
      : filters.actorRole
        ? { actorRole: filters.actorRole as UserRole }
        : {}),
    ...(filters.category ? { action: { in: auditActionsIn(filters.category) } } : {}),
    targetType: filters.targetType,
    targetId: filters.targetId,
    ...(filters.from || filters.to
      ? {
          occurredAt: {
            ...(filters.from ? { gte: new Date(filters.from) } : {}),
            ...(filters.to ? { lte: new Date(filters.to) } : {}),
          },
        }
      : {}),
    ...(filters.search
      ? {
          OR: [
            { action: { contains: filters.search, mode: 'insensitive' } },
            { targetType: { contains: filters.search, mode: 'insensitive' } },
            { targetId: { contains: filters.search, mode: 'insensitive' } },
            { ipAddress: { contains: filters.search, mode: 'insensitive' } },
            ...(searchActors.length > 0 ? [{ actorUserId: { in: [...searchActors] } }] : []),
          ],
        }
      : {}),
  };
}

export interface AuditLogResponse {
  id: string;
  occurredAt: Date;
  action: string;
  outcome: AuditOutcome;
  actorUserId: string | null;
  actorRole: UserRole | null;
  targetType: string | null;
  targetId: string | null;
  ipAddress: string | null;
  requestId: string | null;
  metadata: Prisma.JsonValue;
  /** The audit page's category; null for actions outside every category. */
  category: AuditCategory | null;
  /** Who acted; null for SYSTEM rows or a deleted user. */
  actor: ActorInfo | null;
  /** What each changed value was before and what it became; empty when the action changed no values. */
  changes: AuditChangeView[];
}

function toAuditLogResponse(row: AuditLog, actors: ReadonlyMap<string, ActorInfo>): AuditLogResponse {
  return {
    id: row.id,
    occurredAt: row.occurredAt,
    action: row.action,
    outcome: row.outcome,
    actorUserId: row.actorUserId,
    actorRole: row.actorRole,
    targetType: row.targetType,
    targetId: row.targetId,
    ipAddress: row.ipAddress,
    requestId: row.requestId,
    metadata: row.metadata,
    category: auditCategoryOf(row.action),
    actor: (row.actorUserId && actors.get(row.actorUserId)) || null,
    changes: auditChangesOf(row.metadata),
  };
}
