import { Injectable } from '@nestjs/common';
import { RequestContext } from '../../common/context/request-context.js';
import { z } from 'zod';
import { cursorPageArgs, cursorPageQuerySchema, toCursorPage, type CursorPage } from '../../common/http/pagination.js';
import { DatabaseService, type Tx } from '../../database/database.service.js';
import type { AuditLog, AuditOutcome, Prisma, UserRole } from '../../generated/prisma/client.js';
import { AuditOutcome as AuditOutcomeEnum } from '../../generated/prisma/enums.js';
import type { AuditAction } from './audit-actions.js';

/** Cursor page plus optional filters for GET /audit-logs. */
export const listAuditLogsQuerySchema = cursorPageQuerySchema
  .extend({
    action: z.string().regex(/^[a-z_.]{1,64}$/).optional(),
    outcome: z.enum(AuditOutcomeEnum).optional(),
    actorUserId: z.uuid().optional(),
    targetType: z.string().regex(/^[a-z_]{1,64}$/).optional(),
    targetId: z.string().max(64).optional(),
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
  })
  .refine((query) => !query.from || !query.to || query.from <= query.to, {
    path: ['to'],
    message: 'must not be before from',
  });

export type ListAuditLogsQuery = z.infer<typeof listAuditLogsQuerySchema>;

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
  list({ action, outcome, actorUserId, targetType, targetId, from, to, ...page }: ListAuditLogsQuery): Promise<CursorPage<AuditLogResponse>> {
    return this.db.asCurrentUser(async (tx) => {
      const rows = await tx.auditLog.findMany({
        ...cursorPageArgs(page),
        where: {
          action,
          outcome,
          actorUserId,
          targetType,
          targetId,
          ...(from || to ? { occurredAt: { gte: from ? new Date(from) : undefined, lte: to ? new Date(to) : undefined } } : {}),
        },
      });
      return toCursorPage(rows, page.limit, toAuditLogResponse);
    });
  }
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
}

function toAuditLogResponse(row: AuditLog): AuditLogResponse {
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
  };
}
