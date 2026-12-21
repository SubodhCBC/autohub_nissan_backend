import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { RequestContext } from '../../common/context/request-context.js';
import { toCursorPage, toNumberedPage, type Page } from '../../common/http/pagination.js';
import type { Principal } from '../../common/context/principal.js';
import type { Tx } from '../../database/database.service.js';
import { DatabaseService } from '../../database/database.service.js';
import { isUniqueViolation } from '../../database/prisma-errors.js';
import { AuditAction } from '../audit/audit-actions.js';
import { changesMetadata, fieldChanges } from '../audit/audit-changes.js';
import { AuditService } from '../audit/audit.service.js';
import { MailService } from '../mail/mail.service.js';
import { PricingService } from '../pricing/pricing.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { UsersRepository } from '../users/users.repository.js';
import {
  isNissanRole,
  NISSAN_ORG_NAMES,
  NISSAN_ORG_OF_ROLE,
  toApprovals,
  toDealerResponse,
  type DealerListItemResponse,
  type DealerResponse,
  type NissanRole,
} from './dealer.response.js';
import { findDeliveryRate } from '../pricing/pricing-calculator.js';
import type { Dealer, DealerStatus } from '../../generated/prisma/client.js';
import { nissanDealerHref, notify, toAdmin, toDealer, toStaffAndNissan } from './dealer-notices.js';
import { DealersRepository, type NissanDecision } from './dealers.repository.js';
import { DEALER_SECTIONS, DEALER_TABS, type DealerCountsQuery } from './dealers.schemas.js';
import type {
  ApproveDealerInput,
  DealerReasonInput,
  LiftNoteInput,
  ListDealersQuery,
  RegisterDealerInput,
  ResubmitDealerInput,
  StopDealerPurchasingInput,
  SuspendDealerInput,
  UpdateDealerContactInput,
  UpdateDealerInput,
} from './dealers.schemas.js';

const CONFLICT_MESSAGES = {
  email: 'An account with this email already exists.',
  dealerCode: 'A dealership with this dealer code is already registered.',
  nzbn: 'A dealership with this NZBN is already registered.',
} as const;

const NISSAN_ROLES: readonly NissanRole[] = ['NISSAN_FINANCIAL_SERVICES', 'NISSAN_NZ'];

const ROLE_NAMES: Record<NissanRole, string> = {
  NISSAN_FINANCIAL_SERVICES: NISSAN_ORG_NAMES.NFS,
  NISSAN_NZ: NISSAN_ORG_NAMES.NNZ,
};

const otherRole = (role: NissanRole): NissanRole =>
  role === 'NISSAN_FINANCIAL_SERVICES' ? 'NISSAN_NZ' : 'NISSAN_FINANCIAL_SERVICES';

/**
 * Dealerships. Nissan Financial Services and Nissan New Zealand manage them, from approval to
 * suspension; AutoHub administrators and auditors read them. Every decision locks the dealer row
 * first, so two Nissan users acting at the same moment are applied one after the other.
 */
@Injectable()
export class DealersService {
  constructor(
    private readonly db: DatabaseService,
    private readonly dealers: DealersRepository,
    private readonly users: UsersRepository,
    private readonly settings: SettingsService,
    private readonly pricing: PricingService,
    private readonly sessions: SessionsService,
    private readonly audit: AuditService,
    private readonly mail: MailService,
  ) {}

  async register(input: RegisterDealerInput): Promise<DealerResponse> {
    try {
      const created = await this.db.asSystem(async (tx) => {
        const conflict = await this.dealers.findRegistrationConflict(
          tx,
          input.dealerCode,
          input.nzbn,
          input.primaryContactEmail,
        );
        if (conflict) throw new ConflictException(CONFLICT_MESSAGES[conflict.field]);

        const currentSettings = await this.settings.getSnapshot(tx);
        const complianceCentreId =
          this.pricing.nearestComplianceCentre(
            { location: input.location, region: input.region },
            currentSettings.componentC,
          ) ?? null;

        const now = new Date();
        const dealer = await this.dealers.create(tx, {
          dealerCode: input.dealerCode,
          legalName: input.legalTradingName,
          nzbn: input.nzbn,
          address: input.address,
          location: input.location,
          region: input.region,
          complianceCentreId,
          cvsOption: input.cvsOption ?? null,
          primaryContactName: input.primaryContactName,
          primaryContactEmail: input.primaryContactEmail,
          primaryContactPhone: input.primaryContactPhone,
          termsAcceptedVersion: currentSettings.termsVersion,
          termsAcceptedAt: now,
        });

        const applicant = await this.users.create(tx, {
          email: input.primaryContactEmail,
          fullName: input.primaryContactName,
          role: 'DEALER',
          dealerId: dealer.id,
        });

        const actor = { userId: applicant.id, role: 'DEALER' as const };
        await this.audit.record(tx, {
          action: AuditAction.DealerRegistered,
          outcome: 'SUCCESS',
          actor,
          target: { type: 'dealer', id: dealer.id },
          metadata: { dealerCode: dealer.dealerCode, location: dealer.location, complianceCentreId },
        });
        await this.audit.record(tx, {
          action: AuditAction.TermsAccepted,
          outcome: 'SUCCESS',
          actor,
          target: { type: 'dealer', id: dealer.id },
          metadata: { termsVersion: currentSettings.termsVersion },
        });

        await this.mail.enqueue(tx, {
          to: applicant.email,
          subject: 'AutoHub dealership registration received',
          text:
            `Hello ${applicant.fullName},\n\n` +
            `Your dealership application for ${dealer.legalName} (${dealer.dealerCode}) has been received. ` +
            'Nissan Financial Services and Nissan New Zealand will review it. Until both have approved it, you can browse ' +
            'stock in the portal but cannot use Buy Now. We will email you once it is approved.\n\n' +
            'To activate your portal login, open the AutoHub portal, choose "Forgot password", and verify your email with the 6-digit code to set your password.\n',
        });

        await this.emailNissanAwaitingApproval(tx, dealer, 'registered');
        await notify(
          tx,
          toStaffAndNissan(dealer, {
            type: 'DEALER_APPLICATION',
            title: 'New dealer registration',
            description: `${dealer.legalName} (${dealer.location}) is waiting for approval.`,
          }),
        );

        return dealer;
      });
      return toDealerResponse(created);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('A dealership or user with these details is already registered.');
      }
      throw error;
    }
  }

  /** The signed-in dealer's dealership. `purchasing` is that user's own Buy Now state. */
  async me(): Promise<DealerResponse> {
    const principal = this.requirePrincipal();
    const dealerId = this.requireDealerId();
    const found = await this.db.asCurrentUser(async (tx) => {
      const dealer = await this.dealers.findById(tx, dealerId);
      const restricted = dealer ? (await this.dealers.findRestriction(tx, dealerId, principal.email)) !== null : false;
      return dealer ? { dealer, restricted } : null;
    });
    if (!found) throw new NotFoundException('Dealership not found');
    return toDealerResponse(found.dealer, { userRestricted: found.restricted });
  }

  /** Dealers with their purchase count. Numbered pages (`page`) come in the frontend's order. */
  list(query: ListDealersQuery): Promise<Page<DealerListItemResponse>> {
    const nissanRole = this.nissanRoleForApprovalFilter(query.approval);
    return this.db.asCurrentUser(async (tx) => {
      const found = await this.dealers.list(tx, query, nissanRole);
      const shown = found.total !== undefined ? found.rows : found.rows.slice(0, query.limit);
      const counts = await this.dealers.purchaseCounts(
        tx,
        shown.map((d) => d.id),
      );
      const toItem = (dealer: Dealer): DealerListItemResponse => ({
        ...toDealerResponse(dealer),
        purchaseCount: counts.get(dealer.id) ?? 0,
      });
      if (found.total !== undefined) return toNumberedPage(found.rows.map(toItem), found.total, found.page!);
      return toCursorPage(found.rows, query.limit, toItem);
    });
  }

  /**
   * Tab and section counts over the search / period filters, plus shortcuts over all dealers:
   * applications awaiting review, approved dealers whose purchases are stopped, approved dealers
   * whose Component C setup is incomplete (no compliance centre, or no delivery rate for their
   * centre and town) and, for Nissan staff, applications awaiting their own organisation.
   */
  counts(query: DealerCountsQuery) {
    const principal = this.requirePrincipal();
    return this.db.asCurrentUser(async (tx) => {
      const byStatus = await this.dealers.countByStatus(tx, query);
      const sum = (statuses: readonly DealerStatus[]) => statuses.reduce((total, s) => total + (byStatus.get(s) ?? 0), 0);
      const byTab = {
        PENDING: sum(DEALER_TABS.PENDING),
        RETURNED: sum(DEALER_TABS.RETURNED),
        APPROVED: sum(DEALER_TABS.APPROVED),
        REJECTED: sum(DEALER_TABS.REJECTED),
      };
      const byStatusCounts = Object.fromEntries(
        (['PENDING_APPROVAL', 'RETURNED_FOR_INFO', 'APPROVED', 'SUSPENDED', 'REJECTED'] as const).map((s) => [s, sum([s])]),
      ) as Record<DealerStatus, number>;
      const bySection = { requests: sum(DEALER_SECTIONS.requests), lists: sum(DEALER_SECTIONS.lists) };
      const restricted = await this.dealers.count(tx, { ...query, restricted: true });
      const awaitingMe = isNissanRole(principal.role)
        ? await this.dealers.count(tx, { ...query, approval: 'awaiting-me' }, principal.role)
        : null;
      const awaitingReview = (await this.dealers.countByStatus(tx, {})).get('PENDING_APPROVAL') ?? 0;
      const snapshot = await this.settings.getSnapshot(tx);
      const setupIssues = (await this.dealers.approvedSetup(tx)).filter(
        (d) => !d.complianceCentreId || !findDeliveryRate(snapshot.componentC, d.complianceCentreId, d.location),
      ).length;
      return { byTab, byStatus: byStatusCounts, bySection, restricted, awaitingMe, awaitingReview, setupIssues };
    });
  }

  async findOne(id: string): Promise<DealerResponse> {
    const dealer = await this.db.asCurrentUser((tx) => this.dealers.findById(tx, id));
    if (!dealer) throw new NotFoundException('Dealer not found');
    return toDealerResponse(dealer);
  }

  /**
   * One Nissan organisation approves, through its own endpoint (`organisation` is the route's, and
   * the route's permission already matched the caller's role). The dealership becomes APPROVED, and
   * the dealer is told, once the other organisation has approved too. The row is locked first, so
   * of two approvals given at the same moment exactly one completes it (and sends the email).
   */
  async approve(id: string, organisation: NissanRole, input: ApproveDealerInput): Promise<DealerResponse> {
    const principal = this.requirePrincipal();
    if (principal.role !== organisation) {
      throw new ForbiddenException(`Only ${ROLE_NAMES[organisation]} staff can give this approval.`);
    }
    const org = NISSAN_ORG_OF_ROLE[organisation];
    const updated = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.lockDealer(tx, id);
      if (existing.status !== 'PENDING_APPROVAL') {
        throw new ConflictException('This dealer is not awaiting approval.');
      }
      const ownApproval = organisation === 'NISSAN_FINANCIAL_SERVICES' ? existing.nfsApprovedAt : existing.nnzApprovedAt;
      if (ownApproval) {
        throw new ConflictException(`${ROLE_NAMES[organisation]} has already approved this dealer.`);
      }

      const currentSettings = await this.settings.getSnapshot(tx);
      if (input?.complianceCentreId) {
        const centre = currentSettings.componentC.complianceCentres.find((c) => c.id === input.complianceCentreId);
        if (!centre) throw new BadRequestException('Unknown compliance centre');
      }

      const other = otherRole(organisation);
      const otherApproved = (other === 'NISSAN_FINANCIAL_SERVICES' ? existing.nfsApprovedAt : existing.nnzApprovedAt) !== null;
      const approved = await this.dealers.recordApproval(tx, id, {
        organisation,
        at: new Date(),
        userId: principal.userId,
        name: await this.actorName(tx, principal),
        complianceCentreId: input?.complianceCentreId,
        completes: otherApproved,
      });
      const before = toApprovals(existing);
      const after = toApprovals(approved);
      const approvalTrail = {
        NFS: after.NFS ? after.NFS.byName : null,
        NNZ: after.NNZ ? after.NNZ.byName : null,
      };

      if (!otherApproved) {
        await this.audit.record(tx, {
          action: AuditAction.DealerApprovalRecorded,
          outcome: 'SUCCESS',
          target: { type: 'dealer', id },
          metadata: {
            organisation,
            org,
            awaiting: NISSAN_ORG_OF_ROLE[other],
            before: { waitingOn: before.waitingOn },
            after: approvalTrail,
            complianceCentreId: approved.complianceCentreId,
          },
        });
        await notify(tx, [
          {
            type: 'DEALER_APPROVAL_PROGRESS',
            title: `${org} approved a dealer`,
            description: `${existing.legalName}: ${ROLE_NAMES[organisation]} has approved; your approval is needed.`,
            targetRole: other,
            linkUrl: nissanDealerHref(approved),
          },
        ]);
        return approved;
      }

      await this.audit.record(tx, {
        action: AuditAction.DealerApproved,
        outcome: 'SUCCESS',
        target: { type: 'dealer', id },
        metadata: {
          organisation,
          org,
          approvedBy: approved.approvedByName,
          after: approvalTrail,
          complianceCentreId: approved.complianceCentreId,
        },
      });

      const centre = currentSettings.componentC.complianceCentres.find((c) => c.id === approved.complianceCentreId);
      if (existing.primaryContactEmail) {
        await this.mail.enqueue(tx, {
          to: existing.primaryContactEmail,
          subject: 'Your dealership has been approved',
          text:
            `Hello ${existing.primaryContactName || 'Dealer Team'},\n\n` +
            `${existing.legalName} (${existing.dealerCode}) has been approved by Nissan Financial Services and Nissan New Zealand ` +
            'for the Nissan Used Import Programme. You can now use Buy Now in the portal.\n' +
            (centre ? `Your assigned compliance centre is ${centre.name} (${centre.city}).\n` : ''),
        });
      }
      await notify(tx, [
        toDealer(id, {
          type: 'DEALER_APPROVED',
          title: 'Dealership approved',
          description: centre
            ? `${existing.legalName} can now buy vehicles. Compliance centre: ${centre.city}.`
            : `${existing.legalName} can now buy vehicles.`,
          linkUrl: '/dealer/stocks',
        }),
        ...toStaffAndNissan(approved, {
          type: 'DEALER_APPROVED',
          title: 'Dealer fully approved',
          description: `${existing.legalName} is approved by Nissan Financial Services and Nissan New Zealand.`,
        }),
      ]);
      return approved;
    });
    return toDealerResponse(updated);
  }

  async returnForInfo(id: string, input: DealerReasonInput): Promise<DealerResponse> {
    const organisation = this.requireNissanRole(this.requirePrincipal());
    const updated = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.lockDealer(tx, id);
      if (existing.status !== 'PENDING_APPROVAL') {
        throw new ConflictException('This dealer is not awaiting approval.');
      }

      const returned = await this.dealers.returnForInfo(tx, id, input.reason, new Date());
      await this.audit.record(tx, {
        action: AuditAction.DealerReturned,
        outcome: 'SUCCESS',
        target: { type: 'dealer', id },
        metadata: {
          organisation,
          org: NISSAN_ORG_OF_ROLE[organisation],
          reason: input.reason,
          clearedApprovals: [
            ...(existing.nfsApprovedAt ? ['NFS'] : []),
            ...(existing.nnzApprovedAt ? ['NNZ'] : []),
          ],
        },
      });

      if (existing.primaryContactEmail) {
        await this.mail.enqueue(tx, {
          to: existing.primaryContactEmail,
          subject: 'Action required: your dealership application',
          text:
            `Hello ${existing.primaryContactName || 'Dealer Team'},\n\n` +
            `${ROLE_NAMES[organisation]} needs more information before approving ${existing.legalName}:\n\n${input.reason}\n\n` +
            'Sign in to the portal to update and resubmit your application.\n',
        });
      }
      await notify(tx, [
        toDealer(id, {
          type: 'DEALER_RETURNED',
          title: 'Application needs more information',
          description: input.reason,
          linkUrl: '/dealer/profile',
        }),
      ]);
      return returned;
    });
    return toDealerResponse(updated);
  }

  async reject(id: string, input: DealerReasonInput): Promise<DealerResponse> {
    const organisation = this.requireNissanRole(this.requirePrincipal());
    const updated = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.lockDealer(tx, id);
      if (existing.status !== 'PENDING_APPROVAL' && existing.status !== 'RETURNED_FOR_INFO') {
        throw new ConflictException('Only an application awaiting approval or returned for information can be rejected.');
      }

      const rejected = await this.dealers.reject(tx, id, input.reason);
      await this.audit.record(tx, {
        action: AuditAction.DealerRejected,
        outcome: 'SUCCESS',
        target: { type: 'dealer', id },
        metadata: { organisation, org: NISSAN_ORG_OF_ROLE[organisation], reason: input.reason },
      });

      if (existing.primaryContactEmail) {
        await this.mail.enqueue(tx, {
          to: existing.primaryContactEmail,
          subject: 'Update on your dealership application',
          text:
            `Hello ${existing.primaryContactName || 'Dealer Team'},\n\n` +
            `Your application for ${existing.legalName} was not approved by ${ROLE_NAMES[organisation]}.\n\nReason: ${input.reason}\n`,
        });
      }
      await notify(tx, [
        toDealer(id, {
          type: 'DEALER_REJECTED',
          title: 'Application declined',
          description: input.reason,
          linkUrl: '/dealer/profile',
        }),
      ]);
      return rejected;
    });
    return toDealerResponse(updated);
  }

  /** Nissan stops (restricts) an approved dealership from buying. Its users can still sign in and browse. */
  async stopPurchasing(id: string, input: StopDealerPurchasingInput): Promise<DealerResponse> {
    const principal = this.requirePrincipal();
    const organisation = this.requireNissanRole(principal);
    const updated = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.lockDealer(tx, id);
      if (existing.status !== 'APPROVED') {
        throw new ConflictException('Only an approved dealer can be restricted.');
      }
      if (existing.purchasingStoppedAt) {
        throw new ConflictException('This dealer is already restricted.');
      }

      const stopped = await this.dealers.stopPurchasing(tx, id, await this.decision(tx, principal, organisation, input.reason));
      await this.audit.record(tx, {
        action: AuditAction.DealerPurchasingStopped,
        outcome: 'SUCCESS',
        target: { type: 'dealer', id },
        metadata: { organisation, org: NISSAN_ORG_OF_ROLE[organisation], reason: input.reason },
      });

      if (existing.primaryContactEmail) {
        await this.mail.enqueue(tx, {
          to: existing.primaryContactEmail,
          subject: 'Purchases stopped for your dealership',
          text:
            `Hello ${existing.primaryContactName || 'Dealer Team'},\n\n` +
            `${ROLE_NAMES[organisation]} has stopped ${existing.legalName} from making further purchases in the ` +
            'Nissan Used Import Programme. You can still sign in and view stock and your existing orders, but Buy Now is not available.\n' +
            `\nReason: ${input.reason}\n` +
            '\nPlease contact Nissan New Zealand or Nissan Financial Services for more information.\n',
        });
      }
      await notify(tx, [
        toDealer(id, {
          type: 'DEALER_PURCHASING_STOPPED',
          title: 'Purchases stopped',
          description: input.reason,
          linkUrl: '/dealer/profile',
        }),
        ...toStaffAndNissan(stopped, {
          type: 'DEALER_PURCHASING_STOPPED',
          title: 'Dealer restricted',
          description: `${NISSAN_ORG_OF_ROLE[organisation]} stopped purchases for ${existing.legalName}: ${input.reason}`,
        }),
      ]);
      return stopped;
    });
    return toDealerResponse(updated);
  }

  /** Lets a stopped dealership buy again. Users restricted one by one stay restricted. */
  async resumePurchasing(id: string, input: LiftNoteInput): Promise<DealerResponse> {
    const organisation = this.requireNissanRole(this.requirePrincipal());
    const note = input?.note ?? null;
    const updated = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.lockDealer(tx, id);
      if (!existing.purchasingStoppedAt) {
        throw new ConflictException('This dealer is not restricted.');
      }

      const resumed = await this.dealers.resumePurchasing(tx, id);
      await this.audit.record(tx, {
        action: AuditAction.DealerPurchasingResumed,
        outcome: 'SUCCESS',
        target: { type: 'dealer', id },
        metadata: {
          organisation,
          org: NISSAN_ORG_OF_ROLE[organisation],
          note,
          before: {
            at: existing.purchasingStoppedAt.toISOString(),
            byName: existing.purchasingStoppedByName,
            org: existing.purchasingStoppedByRole && isNissanRole(existing.purchasingStoppedByRole)
              ? NISSAN_ORG_OF_ROLE[existing.purchasingStoppedByRole]
              : null,
            reason: existing.purchasingStopReason,
          },
        },
      });

      if (existing.primaryContactEmail) {
        await this.mail.enqueue(tx, {
          to: existing.primaryContactEmail,
          subject: 'Purchases resumed for your dealership',
          text:
            `Hello ${existing.primaryContactName || 'Dealer Team'},\n\n` +
            `${ROLE_NAMES[organisation]} has allowed ${existing.legalName} to make purchases again. Buy Now is available in the portal.\n`,
        });
      }
      await notify(tx, [
        toDealer(id, {
          type: 'DEALER_PURCHASING_RESUMED',
          title: 'Purchases resumed',
          description: `${existing.legalName} can buy vehicles again.`,
          linkUrl: '/dealer/stocks',
        }),
        toAdmin(id, {
          type: 'DEALER_PURCHASING_RESUMED',
          title: 'Dealer restriction lifted',
          description: `${NISSAN_ORG_OF_ROLE[organisation]} lifted the restriction on ${existing.legalName}.`,
        }),
      ]);
      return resumed;
    });
    return toDealerResponse(updated);
  }

  /** Nissan suspends an approved dealership: every user of it is signed out and cannot sign in. */
  async suspend(id: string, input: SuspendDealerInput): Promise<DealerResponse> {
    const principal = this.requirePrincipal();
    const organisation = this.requireNissanRole(principal);
    const result = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.lockDealer(tx, id);
      if (existing.status !== 'APPROVED') {
        throw new ConflictException('Only an approved dealer can be suspended.');
      }

      const suspended = await this.dealers.suspend(tx, id, await this.decision(tx, principal, organisation, input.reason));
      await this.audit.record(tx, {
        action: AuditAction.DealerSuspended,
        outcome: 'SUCCESS',
        target: { type: 'dealer', id },
        metadata: { organisation, org: NISSAN_ORG_OF_ROLE[organisation], reason: input.reason },
      });

      if (existing.primaryContactEmail) {
        await this.mail.enqueue(tx, {
          to: existing.primaryContactEmail,
          subject: 'Your dealership has been suspended',
          text:
            `Hello ${existing.primaryContactName || 'Dealer Team'},\n\n` +
            `${ROLE_NAMES[organisation]} has suspended ${existing.legalName} from the Nissan Used Import Programme. ` +
            'Portal access is closed until the suspension is lifted.\n' +
            `\nReason: ${input.reason}\n` +
            '\nPlease contact Nissan New Zealand or Nissan Financial Services for more information.\n',
        });
      }
      await notify(tx, [
        toDealer(id, {
          type: 'DEALER_SUSPENDED',
          title: 'Dealership suspended',
          description: input.reason,
          linkUrl: '/dealer/profile',
        }),
        ...toStaffAndNissan(suspended, {
          type: 'DEALER_SUSPENDED',
          title: 'Dealer suspended',
          description: `${NISSAN_ORG_OF_ROLE[organisation]} suspended ${existing.legalName}: ${input.reason}`,
        }),
      ]);
      return { suspended, userIds: await this.users.userIdsForDealer(tx, id) };
    });

    // Sessions are SYSTEM-only (RLS): signed out after the suspension commits.
    if (result.userIds.length > 0) {
      await this.db.asSystem(async (tx) => {
        for (const userId of result.userIds) {
          await this.sessions.revokeAllForUser(tx, userId, 'user_suspended');
        }
      });
    }
    return toDealerResponse(result.suspended);
  }

  /** Lifts a suspension: the dealership is APPROVED again (a purchase stop in force stays). */
  async reinstate(id: string, input: LiftNoteInput): Promise<DealerResponse> {
    const organisation = this.requireNissanRole(this.requirePrincipal());
    const note = input?.note ?? null;
    const updated = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.lockDealer(tx, id);
      if (existing.status !== 'SUSPENDED') {
        throw new ConflictException('This dealer is not suspended.');
      }

      const reinstated = await this.dealers.reinstate(tx, id);
      await this.audit.record(tx, {
        action: AuditAction.DealerReinstated,
        outcome: 'SUCCESS',
        target: { type: 'dealer', id },
        metadata: {
          organisation,
          org: NISSAN_ORG_OF_ROLE[organisation],
          note,
          before: {
            at: existing.suspendedAt?.toISOString() ?? null,
            byName: existing.suspendedByName,
            reason: existing.suspensionReason,
          },
        },
      });

      if (existing.primaryContactEmail) {
        await this.mail.enqueue(tx, {
          to: existing.primaryContactEmail,
          subject: 'Your dealership has been reinstated',
          text:
            `Hello ${existing.primaryContactName || 'Dealer Team'},\n\n` +
            `${ROLE_NAMES[organisation]} has lifted the suspension of ${existing.legalName}. You can sign in to the portal again.\n`,
        });
      }
      await notify(tx, [
        toDealer(id, {
          type: 'DEALER_REINSTATED',
          title: 'Dealership reinstated',
          description: `${existing.legalName} can use the portal again.`,
          linkUrl: '/dealer/stocks',
        }),
        ...toStaffAndNissan(reinstated, {
          type: 'DEALER_REINSTATED',
          title: 'Dealer reinstated',
          description: `${NISSAN_ORG_OF_ROLE[organisation]} lifted the suspension of ${existing.legalName}.`,
        }),
      ]);
      return reinstated;
    });
    return toDealerResponse(updated);
  }

  /** Nissan edits a dealership's details or compliance centre. */
  async update(id: string, input: UpdateDealerInput): Promise<DealerResponse> {
    const updated = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.lockDealer(tx, id);
      if (existing.status === 'REJECTED') {
        throw new ConflictException('A rejected dealer cannot be changed.');
      }
      if (input.complianceCentreId) {
        const currentSettings = await this.settings.getSnapshot(tx);
        const centre = currentSettings.componentC.complianceCentres.find((c) => c.id === input.complianceCentreId);
        if (!centre) throw new BadRequestException('Unknown compliance centre');
      }

      const saved = await this.dealers.update(tx, id, input);
      const updatedFields = Object.entries(input)
        .filter(([, value]) => value !== undefined)
        .map(([key]) => key);
      const principal = this.requirePrincipal();
      await this.audit.record(tx, {
        action: AuditAction.DealerUpdated,
        outcome: 'SUCCESS',
        target: { type: 'dealer', id },
        metadata: {
          updatedFields,
          ...(isNissanRole(principal.role) ? { org: NISSAN_ORG_OF_ROLE[principal.role] } : {}),
          ...changesMetadata(fieldChanges(existing, saved, updatedFields)),
        },
      });
      return saved;
    });
    return toDealerResponse(updated);
  }

  async resubmit(input: ResubmitDealerInput): Promise<DealerResponse> {
    const dealerId = this.requireDealerId();
    const updated = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.dealers.findById(tx, dealerId);
      if (!existing) throw new NotFoundException('Dealership not found');
      if (existing.status !== 'RETURNED_FOR_INFO') {
        throw new BadRequestException('Only a returned application can be resubmitted');
      }

      const resubmitted = await this.dealers.resubmit(tx, dealerId, input);
      await this.audit.record(tx, {
        action: AuditAction.DealerResubmitted,
        outcome: 'SUCCESS',
        target: { type: 'dealer', id: dealerId },
        metadata: { note: input.note },
      });
      await this.emailNissanAwaitingApproval(tx, resubmitted, 'resubmitted');
      return resubmitted;
    });

    // A dealer may not insert notifications (RLS): the reviewers are told in SYSTEM scope.
    await this.db.asSystem((tx) =>
      notify(
        tx,
        toStaffAndNissan(updated, {
          type: 'DEALER_APPLICATION',
          title: 'Application resubmitted',
          description: `${updated.legalName}: ${input.note}`,
        }),
      ),
    );

    return toDealerResponse(updated);
  }

  async updateOwnContact(input: UpdateDealerContactInput): Promise<DealerResponse> {
    const dealerId = this.requireDealerId();
    const updated = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.dealers.findById(tx, dealerId);
      if (!existing) throw new NotFoundException('Dealership not found');
      if (existing.status !== 'APPROVED') {
        throw new BadRequestException('Only an approved dealership can update primary contact details');
      }
      const saved = await this.dealers.updateContact(tx, dealerId, input);
      await this.audit.record(tx, {
        action: AuditAction.DealerContactUpdated,
        outcome: 'SUCCESS',
        target: { type: 'dealer', id: dealerId },
        metadata: changesMetadata(fieldChanges(existing, saved, Object.keys(input))),
      });
      return saved;
    });
    return toDealerResponse(updated);
  }

  /** "Dealer awaiting approval" to both Nissan organisations' approval inboxes. */
  private async emailNissanAwaitingApproval(tx: Tx, dealer: Dealer, event: 'registered' | 'resubmitted'): Promise<void> {
    const currentSettings = await this.settings.getSnapshot(tx);
    for (const recipient of [currentSettings.email.nissanFinancialServices, currentSettings.email.nissanNz]) {
      await this.mail.enqueue(tx, {
        to: recipient.email,
        subject: `Dealer awaiting approval: ${dealer.legalName}`,
        text:
          `Hello ${recipient.name},\n\n` +
          (event === 'registered'
            ? 'A dealership has registered for the Nissan Used Import Programme and is awaiting your approval.\n\n'
            : 'A dealership has resubmitted its application with the information requested and is awaiting your approval.\n\n') +
          `Legal / trading name: ${dealer.legalName}\n` +
          `Dealer code: ${dealer.dealerCode}\n` +
          `Branch: ${dealer.location}, ${dealer.region}\n` +
          `Contact person: ${dealer.primaryContactName}\n` +
          `Contact email: ${dealer.primaryContactEmail}\n\n` +
          `Review it in the portal: ${nissanDealerHref(dealer)}\n` +
          'Both Nissan Financial Services and Nissan New Zealand must approve it before it can buy.\n',
      });
    }
  }

  private async lockDealer(tx: Tx, id: string): Promise<Dealer> {
    const dealer = (await this.dealers.lockForReview(tx, id)) ? await this.dealers.findById(tx, id) : null;
    if (!dealer) throw new NotFoundException('Dealer not found');
    return dealer;
  }

  private async decision(tx: Tx, principal: Principal, role: NissanRole, reason: string): Promise<NissanDecision> {
    return { at: new Date(), userId: principal.userId, name: await this.actorName(tx, principal), role, reason };
  }

  /** The name recorded against a decision. */
  private async actorName(tx: Tx, principal: Principal): Promise<string> {
    return (await this.users.findById(tx, principal.userId))?.fullName ?? principal.email;
  }

  private requireNissanRole(principal: Principal): NissanRole {
    const role = NISSAN_ROLES.find((r) => r === principal.role);
    if (!role) throw new ForbiddenException('Only Nissan Financial Services or Nissan New Zealand staff can do this.');
    return role;
  }

  /** The caller's organisation, when the list filters by it; the filter is for Nissan staff only. */
  private nissanRoleForApprovalFilter(approval: ListDealersQuery['approval']): NissanRole | undefined {
    if (!approval) return undefined;
    const role = this.requirePrincipal().role;
    if (!isNissanRole(role)) throw new BadRequestException('Only Nissan staff can filter by their own approval');
    return role;
  }

  private requirePrincipal() {
    const principal = RequestContext.principal();
    if (!principal) throw new Error('DealersService requires an authenticated principal');
    return principal;
  }

  private requireDealerId(): string {
    const dealerId = this.requirePrincipal().dealerId;
    if (!dealerId) throw new NotFoundException('No dealership is linked to your account');
    return dealerId;
  }
}
