import type { ComplianceCentreId, CvsOption, Dealer, DealerStatus } from '../../generated/prisma/client.js';

/** One Nissan organisation's approval of a dealership. */
export interface NissanApprovalResponse {
  readonly approvedAt: Date;
  readonly approvedBy: string;
}

/** Set while Nissan has stopped an approved dealership from buying. */
export interface PurchasingStopResponse {
  readonly stoppedAt: Date;
  readonly stoppedBy: string;
  readonly reason: string | null;
}

/** Why a dealership cannot use Buy Now right now; the first that applies, in this order. */
export type PurchasingBlockedReason =
  | 'PENDING_APPROVAL'
  | 'RETURNED_FOR_INFO'
  | 'REJECTED'
  | 'SUSPENDED'
  | 'PURCHASING_STOPPED'
  | 'NO_COMPLIANCE_CENTRE';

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
  /** Both must be set before the dealership becomes APPROVED. */
  readonly nissanApprovals: {
    readonly nissanFinancialServices: NissanApprovalResponse | null;
    readonly nissanNz: NissanApprovalResponse | null;
  };
  readonly purchasingStop: PurchasingStopResponse | null;
  /** Whether Buy Now is open to this dealership; the server checks again when a dealer buys. */
  readonly purchasing: PurchasingResponse;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** A row of the admin dealer list. */
export interface DealerListItemResponse extends DealerResponse {
  readonly purchaseCount: number;
}

/** The dealership columns that decide whether it may buy. */
export type DealerPurchasingState = Pick<Dealer, 'status' | 'purchasingStoppedAt' | 'complianceCentreId'>;

export interface PurchasingResponse {
  readonly allowed: boolean;
  readonly blockedReason: PurchasingBlockedReason | null;
}

export function purchasingBlockedReason(dealer: DealerPurchasingState): PurchasingBlockedReason | null {
  if (dealer.status !== 'APPROVED') return dealer.status;
  if (dealer.purchasingStoppedAt) return 'PURCHASING_STOPPED';
  if (!dealer.complianceCentreId) return 'NO_COMPLIANCE_CENTRE';
  return null;
}

export function toPurchasingResponse(dealer: DealerPurchasingState): PurchasingResponse {
  const blockedReason = purchasingBlockedReason(dealer);
  return { allowed: blockedReason === null, blockedReason };
}

function approval(at: Date | null, by: string | null): NissanApprovalResponse | null {
  return at && by ? { approvedAt: at, approvedBy: by } : null;
}

export function toDealerResponse(dealer: Dealer): DealerResponse {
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
    nissanApprovals: {
      nissanFinancialServices: approval(dealer.nfsApprovedAt, dealer.nfsApprovedByName),
      nissanNz: approval(dealer.nnzApprovedAt, dealer.nnzApprovedByName),
    },
    purchasingStop:
      dealer.purchasingStoppedAt && dealer.purchasingStoppedByName
        ? {
            stoppedAt: dealer.purchasingStoppedAt,
            stoppedBy: dealer.purchasingStoppedByName,
            reason: dealer.purchasingStopReason,
          }
        : null,
    purchasing: toPurchasingResponse(dealer),
    createdAt: dealer.createdAt,
    updatedAt: dealer.updatedAt,
  };
}
