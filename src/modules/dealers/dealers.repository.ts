import { Injectable } from '@nestjs/common';
import { cursorPageArgs } from '../../common/http/pagination.js';
import type { Tx } from '../../database/database.service.js';
import type {
  ComplianceCentreId,
  CvsOption,
  Dealer,
  DealerUserRestriction,
  Prisma,
  UserStatus,
} from '../../generated/prisma/client.js';
import type { DealerStatus } from '../../generated/prisma/enums.js';
import type { NissanRole } from './dealer.response.js';
import type {
  DealerCountsQuery,
  ListDealersQuery,
  ResubmitDealerInput,
  UpdateDealerContactInput,
  UpdateDealerInput,
} from './dealers.schemas.js';
import { DEALER_SECTIONS, DEALER_TABS } from './dealers.schemas.js';

/** A Nissan decision recorded on the dealership: who, as which organisation, when and why. */
export interface NissanDecision {
  readonly at: Date;
  readonly userId: string;
  readonly name: string;
  readonly role: NissanRole;
  readonly reason: string;
}

const CLEARED_APPROVALS = {
  nfsApprovedAt: null,
  nfsApprovedByUserId: null,
  nfsApprovedByName: null,
  nnzApprovedAt: null,
  nnzApprovedByUserId: null,
  nnzApprovedByName: null,
} as const;

export interface CreateDealerData {
  readonly dealerCode: string;
  readonly legalName: string;
  readonly nzbn: string;
  readonly address: string;
  readonly location: string;
  readonly region: string;
  readonly complianceCentreId: ComplianceCentreId | null;
  readonly cvsOption: CvsOption | null;
  readonly primaryContactName: string;
  readonly primaryContactEmail: string;
  readonly primaryContactPhone: string;
  readonly termsAcceptedVersion: string;
  readonly termsAcceptedAt: Date;
}

/** The caller's own organisation's approval stamp column. */
function ownStamp(role: NissanRole): 'nfsApprovedAt' | 'nnzApprovedAt' {
  return role === 'NISSAN_FINANCIAL_SERVICES' ? 'nfsApprovedAt' : 'nnzApprovedAt';
}

/** `approval` needs `nissanRole`, the caller's organisation (the service checks it is given). */
function dealerWhere(query: Partial<ListDealersQuery>, nissanRole?: NissanRole): Prisma.DealerWhereInput {
  const { status, complianceCentreId, search, tab, section, approval, restricted, from, to } = query;
  const statusFilters: Prisma.DealerWhereInput[] = [
    ...(status ? [{ status }] : []),
    ...(tab ? [{ status: { in: [...DEALER_TABS[tab]] } }] : []),
    ...(tab === 'RESTRICTED' ? [{ purchasingStoppedAt: { not: null } }] : []),
    ...(section ? [{ status: { in: [...DEALER_SECTIONS[section]] } }] : []),
    ...(approval === 'awaiting-me' && nissanRole
      ? [{ status: 'PENDING_APPROVAL' as const, [ownStamp(nissanRole)]: null }]
      : []),
    ...(approval === 'approved-by-me' && nissanRole ? [{ [ownStamp(nissanRole)]: { not: null } }] : []),
    ...(restricted === true ? [{ status: 'APPROVED' as const, purchasingStoppedAt: { not: null } }] : []),
    ...(restricted === false ? [{ purchasingStoppedAt: null }] : []),
  ];
  return {
    ...(statusFilters.length > 0 ? { AND: statusFilters } : {}),
    ...(complianceCentreId ? { complianceCentreId } : {}),
    ...(from || to
      ? { approvedAt: { ...(from ? { gte: new Date(from) } : {}), ...(to ? { lt: new Date(to) } : {}) } }
      : {}),
    ...(search
      ? {
          OR: (
            ['legalName', 'dealerCode', 'nzbn', 'location', 'region', 'primaryContactName', 'primaryContactEmail'] as const
          ).map((field) => ({ [field]: { contains: search, mode: 'insensitive' as const } })),
        }
      : {}),
  };
}

@Injectable()
export class DealersRepository {
  findById(tx: Tx, id: string): Promise<Dealer | null> {
    return tx.dealer.findUnique({ where: { id } });
  }

  async list(
    tx: Tx,
    query: ListDealersQuery,
    nissanRole?: NissanRole,
  ): Promise<{ rows: Dealer[]; total?: number; page?: number }> {
    const where = dealerWhere(query, nissanRole);
    if (query.page === undefined) {
      return { rows: await tx.dealer.findMany({ ...cursorPageArgs(query), where }) };
    }
    const page = query.page;
    const matching = await tx.dealer.findMany({ where, select: { id: true } });
    if (matching.length === 0) return { rows: [], total: 0, page };
    const pageRows = await tx.$queryRaw<{ id: string }[]>`
      SELECT d."id" FROM "dealers" d
       WHERE d."id" = ANY(${matching.map((m) => m.id)}::uuid[])
       ORDER BY greatest(d."approved_at", d."returned_at", d."terms_accepted_at") DESC NULLS LAST, d."id" DESC
       LIMIT ${query.limit} OFFSET ${(page - 1) * query.limit}`;
    const ids = pageRows.map((r) => r.id);
    const found = ids.length > 0 ? await tx.dealer.findMany({ where: { id: { in: ids } } }) : [];
    const byId = new Map(found.map((d) => [d.id, d]));
    return { rows: ids.flatMap((id) => byId.get(id) ?? []), total: matching.length, page };
  }

  /** Number of purchases per dealer, for the list rows. */
  async purchaseCounts(tx: Tx, dealerIds: readonly string[]): Promise<Map<string, number>> {
    if (dealerIds.length === 0) return new Map();
    const groups = await tx.purchase.groupBy({
      by: ['dealerId'],
      where: { dealerId: { in: [...dealerIds] } },
      _count: { _all: true },
    });
    return new Map(groups.map((g) => [g.dealerId, g._count._all]));
  }

  async countByStatus(tx: Tx, query: DealerCountsQuery): Promise<Map<DealerStatus, number>> {
    const groups = await tx.dealer.groupBy({ by: ['status'], where: dealerWhere(query), _count: { _all: true } });
    return new Map(groups.map((g) => [g.status, g._count._all]));
  }

  /** Dealers matching the filters plus one of the list's narrowing options (e.g. `approval`). */
  count(tx: Tx, query: Partial<ListDealersQuery>, nissanRole?: NissanRole): Promise<number> {
    return tx.dealer.count({ where: dealerWhere(query, nissanRole) });
  }

  /** Approved dealers' compliance centre and town, to find setup problems. */
  approvedSetup(tx: Tx) {
    return tx.dealer.findMany({
      where: { status: 'APPROVED' },
      select: { id: true, complianceCentreId: true, location: true },
    });
  }

  async findRegistrationConflict(
    tx: Tx,
    dealerCode: string,
    nzbn: string,
    email: string,
  ): Promise<{ readonly field: 'email' | 'dealerCode' | 'nzbn' } | null> {
    if (await tx.user.findUnique({ where: { email }, select: { id: true } })) return { field: 'email' };
    const existingCode = await tx.dealer.findFirst({
      where: { dealerCode: { equals: dealerCode, mode: 'insensitive' } },
      select: { id: true },
    });
    if (existingCode) return { field: 'dealerCode' };
    if (await tx.dealer.findUnique({ where: { nzbn }, select: { id: true } })) return { field: 'nzbn' };
    return null;
  }

  create(tx: Tx, data: CreateDealerData): Promise<Dealer> {
    return tx.dealer.create({
      data: {
        ...data,
        status: 'PENDING_APPROVAL',
        emailVerified: false,
      },
    });
  }

  /**
   * Locks the dealership for a review decision, so two Nissan approvals given at the same time
   * cannot each miss the other. RLS lets only staff with an UPDATE policy take the lock.
   */
  async lockForReview(tx: Tx, id: string): Promise<boolean> {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "dealers" WHERE "id" = ${id}::uuid FOR UPDATE`;
    return rows.length > 0;
  }

  /**
   * Records one Nissan organisation's approval. With `completes`, the other has already approved
   * and the dealership becomes APPROVED, with this approver as the one who completed it.
   */
  recordApproval(
    tx: Tx,
    id: string,
    data: {
      readonly organisation: NissanRole;
      readonly at: Date;
      readonly userId: string;
      readonly name: string;
      readonly complianceCentreId: ComplianceCentreId | undefined;
      readonly completes: boolean;
    },
  ): Promise<Dealer> {
    const approval =
      data.organisation === 'NISSAN_FINANCIAL_SERVICES'
        ? { nfsApprovedAt: data.at, nfsApprovedByUserId: data.userId, nfsApprovedByName: data.name }
        : { nnzApprovedAt: data.at, nnzApprovedByUserId: data.userId, nnzApprovedByName: data.name };
    return tx.dealer.update({
      where: { id },
      data: {
        ...approval,
        ...(data.complianceCentreId ? { complianceCentreId: data.complianceCentreId } : {}),
        ...(data.completes
          ? {
              status: 'APPROVED' as const,
              approvedAt: data.at,
              approvedByUserId: data.userId,
              approvedByName: data.name,
            }
          : {}),
      },
    });
  }

  /** The application goes back to the dealer; approvals given so far are cleared, since it will change. */
  returnForInfo(tx: Tx, id: string, reason: string, returnedAt: Date): Promise<Dealer> {
    return tx.dealer.update({
      where: { id },
      data: { status: 'RETURNED_FOR_INFO', returnReason: reason, returnedAt, ...CLEARED_APPROVALS },
    });
  }

  reject(tx: Tx, id: string, reason: string): Promise<Dealer> {
    return tx.dealer.update({
      where: { id },
      data: { status: 'REJECTED', returnReason: reason },
    });
  }

  stopPurchasing(tx: Tx, id: string, data: NissanDecision): Promise<Dealer> {
    return tx.dealer.update({
      where: { id },
      data: {
        purchasingStoppedAt: data.at,
        purchasingStoppedByUserId: data.userId,
        purchasingStoppedByName: data.name,
        purchasingStoppedByRole: data.role,
        purchasingStopReason: data.reason,
      },
    });
  }

  resumePurchasing(tx: Tx, id: string): Promise<Dealer> {
    return tx.dealer.update({
      where: { id },
      data: {
        purchasingStoppedAt: null,
        purchasingStoppedByUserId: null,
        purchasingStoppedByName: null,
        purchasingStoppedByRole: null,
        purchasingStopReason: null,
      },
    });
  }

  suspend(tx: Tx, id: string, data: NissanDecision): Promise<Dealer> {
    return tx.dealer.update({
      where: { id },
      data: {
        status: 'SUSPENDED',
        suspendedAt: data.at,
        suspendedByUserId: data.userId,
        suspendedByName: data.name,
        suspendedByRole: data.role,
        suspensionReason: data.reason,
      },
    });
  }

  /** Back to APPROVED. A purchase stop in force stays: it is a separate decision. */
  reinstate(tx: Tx, id: string): Promise<Dealer> {
    return tx.dealer.update({
      where: { id },
      data: {
        status: 'APPROVED',
        suspendedAt: null,
        suspendedByUserId: null,
        suspendedByName: null,
        suspendedByRole: null,
        suspensionReason: null,
      },
    });
  }

  update(tx: Tx, id: string, input: UpdateDealerInput): Promise<Dealer> {
    return tx.dealer.update({
      where: { id },
      data: {
        ...(input.address !== undefined ? { address: input.address } : {}),
        ...(input.location !== undefined ? { location: input.location } : {}),
        ...(input.region !== undefined ? { region: input.region } : {}),
        ...(input.complianceCentreId !== undefined ? { complianceCentreId: input.complianceCentreId } : {}),
        ...(input.cvsOption !== undefined ? { cvsOption: input.cvsOption } : {}),
        ...(input.primaryContactName !== undefined ? { primaryContactName: input.primaryContactName } : {}),
        ...(input.primaryContactEmail !== undefined ? { primaryContactEmail: input.primaryContactEmail } : {}),
        ...(input.primaryContactPhone !== undefined ? { primaryContactPhone: input.primaryContactPhone } : {}),
      },
    });
  }

  resubmit(tx: Tx, id: string, input: ResubmitDealerInput): Promise<Dealer> {
    return tx.dealer.update({
      where: { id },
      data: {
        ...(input.address !== undefined ? { address: input.address } : {}),
        ...(input.location !== undefined ? { location: input.location } : {}),
        ...(input.region !== undefined ? { region: input.region } : {}),
        ...(input.primaryContactName !== undefined ? { primaryContactName: input.primaryContactName } : {}),
        ...(input.primaryContactPhone !== undefined ? { primaryContactPhone: input.primaryContactPhone } : {}),
        status: 'PENDING_APPROVAL',
        returnReason: null,
        returnedAt: null,
      },
    });
  }

  updateContact(tx: Tx, id: string, input: UpdateDealerContactInput): Promise<Dealer> {
    return tx.dealer.update({
      where: { id },
      data: {
        primaryContactName: input.primaryContactName,
        primaryContactEmail: input.primaryContactEmail,
        primaryContactPhone: input.primaryContactPhone,
      },
    });
  }

  // --- dealer users and their restrictions ------------------------------------------

  /** The dealership's users (RLS: staff and Nissan staff see dealer users). */
  dealerUsers(
    tx: Tx,
    dealerId: string,
  ): Promise<{ id: string; fullName: string; email: string; status: UserStatus }[]> {
    return tx.user.findMany({
      where: { dealerId },
      select: { id: true, fullName: true, email: true, status: true },
      orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
    });
  }

  findDealerUserByEmail(tx: Tx, dealerId: string, email: string) {
    return tx.user.findFirst({ where: { dealerId, email }, select: { id: true, fullName: true, email: true } });
  }

  restrictions(tx: Tx, dealerId: string): Promise<DealerUserRestriction[]> {
    return tx.dealerUserRestriction.findMany({ where: { dealerId }, orderBy: { restrictedAt: 'desc' } });
  }

  findRestriction(tx: Tx, dealerId: string, email: string): Promise<DealerUserRestriction | null> {
    return tx.dealerUserRestriction.findUnique({ where: { dealerId_email: { dealerId, email } } });
  }

  createRestriction(
    tx: Tx,
    data: {
      readonly dealerId: string;
      readonly email: string;
      readonly userName: string;
      readonly reason: string;
      readonly role: NissanRole;
      readonly userId: string;
      readonly name: string;
    },
  ): Promise<DealerUserRestriction> {
    return tx.dealerUserRestriction.create({
      data: {
        dealerId: data.dealerId,
        email: data.email,
        userName: data.userName,
        reason: data.reason,
        restrictedByRole: data.role,
        restrictedByUserId: data.userId,
        restrictedByName: data.name,
      },
    });
  }

  async deleteRestriction(tx: Tx, dealerId: string, email: string): Promise<boolean> {
    const { count } = await tx.dealerUserRestriction.deleteMany({ where: { dealerId, email } });
    return count > 0;
  }
}
