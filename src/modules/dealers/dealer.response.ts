import type {
  ComplianceCentreId,
  CvsOption,
  Dealer,
  DealerStatus,
  DealerUserRestriction,
  UserRole,
  UserStatus,
} from '../../generated/prisma/client.js';

/** The two Nissan organisations, by their short code (UI, audit, emails). */
export type NissanOrg = 'NFS' | 'NNZ';
export type NissanRole = 'NISSAN_FINANCIAL_SERVICES' | 'NISSAN_NZ';

export const NISSAN_ORG_OF_ROLE: Readonly<Record<NissanRole, NissanOrg>> = {
  NISSAN_FINANCIAL_SERVICES: 'NFS',
  NISSAN_NZ: 'NNZ',
};

export const NISSAN_ORG_NAMES: Readonly<Record<NissanOrg, string>> = {
  NFS: 'Nissan Financial Services',
  NNZ: 'Nissan New Zealand',
};

export function isNissanRole(role: UserRole | null | undefined): role is NissanRole {
  return role === 'NISSAN_FINANCIAL_SERVICES' || role === 'NISSAN_NZ';
}

export function nissanOrgOf(role: UserRole | null | undefined): NissanOrg | null {
  return isNissanRole(role) ? NISSAN_ORG_OF_ROLE[role] : null;
}

/** Shown for an organisation's approval of a dealership approved before both had to approve. */
export const LEGACY_APPROVER_NAME = 'Approved before dual approval';

/** One Nissan organisation's approval of a dealership. */
export interface OrgApprovalResponse {
  readonly at: Date;
  /** Null for a legacy approval or once that user is gone. */
  readonly byUserId: string | null;
  readonly byName: string;
  /**
   * The dealership was approved before NFS and NNZ each had to approve: this stands for that
   * approval (its time and approver), not for one this organisation gave.
   */
  readonly legacy: boolean;
}

export interface DealerApprovalsResponse {
  readonly NFS: OrgApprovalResponse | null;
  readonly NNZ: OrgApprovalResponse | null;
  /** Both organisations have approved. */
  readonly complete: boolean;
  /** The organisations still to approve; only while the application awaits approval. */
  readonly waitingOn: NissanOrg[];
}

/** A Nissan decision in force on the dealership: the purchase stop or the suspension. */
export interface NissanActionResponse {
  readonly at: Date;
  readonly byName: string;
  /** Null for a decision recorded before the organisation was kept. */
  readonly org: NissanOrg | null;
  readonly reason: string | null;
}

/** Why a dealer cannot use Buy Now right now; the first that applies, in this order. */
export type PurchasingBlockedReason =
  | 'PENDING_APPROVAL'
  | 'RETURNED_FOR_INFO'
  | 'REJECTED'
  | 'SUSPENDED'
  | 'PURCHASING_STOPPED'
  | 'NO_COMPLIANCE_CENTRE'
  | 'USER_RESTRICTED';

export interface DealerResponse {
  readonly id: string;
  readonly dealerCode: string;
  readonly legalTradingName: string;
  readonly nzbn: string | null;
  readonly address: string;
  readonly location: string;
  readonly region: string;
  readonly complianceCentreId: ComplianceCentreId | null;
  readonly cvsOption: CvsOption | null;
  readonly status: DealerStatus;
  readonly primaryContactName: string;
  readonly primaryContactEmail: string;
  readonly primaryContactPhone: string;
  readonly termsAcceptedVersion: string;
  readonly termsAcceptedAt: Date | null;
  readonly emailVerified: boolean;
  readonly returnReason: string | null;
  readonly returnedAt: Date | null;
  /** When the second Nissan approval made the dealership APPROVED, and who gave it. */
  readonly approvedAt: Date | null;
  readonly approvedBy: string | null;
  readonly approvals: DealerApprovalsResponse;
  /** Set while Nissan has stopped this dealership from buying (it is still APPROVED). */
  readonly purchasingStop: NissanActionResponse | null;
  /** Set while Nissan has suspended the dealership (status SUSPENDED). */
  readonly suspension: NissanActionResponse | null;
  /**
   * Whether Buy Now is open: to the dealership, or in GET /dealers/me to the signed-in dealer user
   * (which adds USER_RESTRICTED). The server checks again when a dealer buys.
   */
  readonly purchasing: PurchasingResponse;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** A row of the dealer lists. */
export interface DealerListItemResponse extends DealerResponse {
  readonly purchaseCount: number;
}

/** The dealership columns that decide whether it may buy. */
export type DealerPurchasingState = Pick<Dealer, 'status' | 'purchasingStoppedAt' | 'complianceCentreId'>;

export interface PurchasingResponse {
  readonly allowed: boolean;
  readonly blockedReason: PurchasingBlockedReason | null;
}

/** `userRestricted`: Nissan has restricted the dealer user asking (their own Buy Now state). */
export function purchasingBlockedReason(
  dealer: DealerPurchasingState,
  userRestricted = false,
): PurchasingBlockedReason | null {
  if (dealer.status !== 'APPROVED') return dealer.status;
  if (dealer.purchasingStoppedAt) return 'PURCHASING_STOPPED';
  if (!dealer.complianceCentreId) return 'NO_COMPLIANCE_CENTRE';
  if (userRestricted) return 'USER_RESTRICTED';
  return null;
}

export function toPurchasingResponse(dealer: DealerPurchasingState, userRestricted = false): PurchasingResponse {
  const blockedReason = purchasingBlockedReason(dealer, userRestricted);
  return { allowed: blockedReason === null, blockedReason };
}

type ApprovalColumns = Pick<
  Dealer,
  | 'status'
  | 'approvedAt'
  | 'approvedByUserId'
  | 'approvedByName'
  | 'nfsApprovedAt'
  | 'nfsApprovedByUserId'
  | 'nfsApprovedByName'
  | 'nnzApprovedAt'
  | 'nnzApprovedByUserId'
  | 'nnzApprovedByName'
>;

/**
 * Both organisations' approvals. A dealership approved before dual approval has no stamps but an
 * approval time: each organisation then shows that approval, marked `legacy`.
 */
export function toApprovals(dealer: ApprovalColumns): DealerApprovalsResponse {
  const stamp = (at: Date | null, userId: string | null, name: string | null): OrgApprovalResponse | null => {
    if (at && name) return { at, byUserId: userId, byName: name, legacy: false };
    if (dealer.approvedAt) {
      return {
        at: dealer.approvedAt,
        byUserId: dealer.approvedByUserId,
        byName: dealer.approvedByName ?? LEGACY_APPROVER_NAME,
        legacy: true,
      };
    }
    return null;
  };
  const NFS = stamp(dealer.nfsApprovedAt, dealer.nfsApprovedByUserId, dealer.nfsApprovedByName);
  const NNZ = stamp(dealer.nnzApprovedAt, dealer.nnzApprovedByUserId, dealer.nnzApprovedByName);
  const waitingOn: NissanOrg[] =
    dealer.status === 'PENDING_APPROVAL' ? [...(NFS ? [] : ['NFS' as const]), ...(NNZ ? [] : ['NNZ' as const])] : [];
  return { NFS, NNZ, complete: NFS !== null && NNZ !== null, waitingOn };
}

function nissanAction(
  at: Date | null,
  byName: string | null,
  role: UserRole | null,
  reason: string | null,
): NissanActionResponse | null {
  return at && byName ? { at, byName, org: nissanOrgOf(role), reason } : null;
}

export function toDealerResponse(dealer: Dealer, options: { readonly userRestricted?: boolean } = {}): DealerResponse {
  return {
    id: dealer.id,
    dealerCode: dealer.dealerCode,
    legalTradingName: dealer.legalName,
    nzbn: dealer.nzbn,
    address: dealer.address,
    location: dealer.location,
    region: dealer.region,
    complianceCentreId: dealer.complianceCentreId,
    cvsOption: dealer.cvsOption,
    status: dealer.status,
    primaryContactName: dealer.primaryContactName,
    primaryContactEmail: dealer.primaryContactEmail,
    primaryContactPhone: dealer.primaryContactPhone,
    termsAcceptedVersion: dealer.termsAcceptedVersion,
    termsAcceptedAt: dealer.termsAcceptedAt,
    emailVerified: dealer.emailVerified,
    returnReason: dealer.returnReason,
    returnedAt: dealer.returnedAt,
    approvedAt: dealer.approvedAt,
    approvedBy: dealer.approvedByName,
    approvals: toApprovals(dealer),
    purchasingStop: nissanAction(
      dealer.purchasingStoppedAt,
      dealer.purchasingStoppedByName,
      dealer.purchasingStoppedByRole,
      dealer.purchasingStopReason,
    ),
    suspension: nissanAction(dealer.suspendedAt, dealer.suspendedByName, dealer.suspendedByRole, dealer.suspensionReason),
    purchasing: toPurchasingResponse(dealer, options.userRestricted ?? false),
    createdAt: dealer.createdAt,
    updatedAt: dealer.updatedAt,
  };
}

// --- dealer users and their restrictions ---------------------------------------------

/** Nissan's restriction on one dealer user (by email). */
export interface DealerUserRestrictionResponse {
  readonly email: string;
  readonly userName: string;
  readonly at: Date;
  readonly byName: string;
  readonly org: NissanOrg;
  readonly reason: string;
}

export interface DealerUserResponse {
  readonly id: string;
  readonly fullName: string;
  readonly email: string;
  readonly status: UserStatus;
  readonly restriction: DealerUserRestrictionResponse | null;
}

export interface DealerUsersResponse {
  readonly items: DealerUserResponse[];
  /** Restrictions on emails no longer in the dealership's team (still in force if re-invited). */
  readonly orphanedRestrictions: DealerUserRestrictionResponse[];
}

export function toDealerUserRestrictionResponse(row: DealerUserRestriction): DealerUserRestrictionResponse {
  return {
    email: row.email,
    userName: row.userName,
    at: row.restrictedAt,
    byName: row.restrictedByName,
    // dealer_user_restrictions_role_chk: always a Nissan role.
    org: NISSAN_ORG_OF_ROLE[row.restrictedByRole as NissanRole],
    reason: row.reason,
  };
}
