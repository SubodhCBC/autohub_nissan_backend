import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { RequestContext } from '../../common/context/request-context.js';
import { toCursorPage, toNumberedPage, type Page } from '../../common/http/pagination.js';
import type { Principal } from '../../common/context/principal.js';
import type { Tx } from '../../database/database.service.js';
import { DatabaseService } from '../../database/database.service.js';
import { isUniqueViolation } from '../../database/prisma-errors.js';
import { AuditAction } from '../audit/audit-actions.js';
import { AuditService } from '../audit/audit.service.js';
import { MailService } from '../mail/mail.service.js';
import { PricingService } from '../pricing/pricing.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { UsersRepository } from '../users/users.repository.js';
import { toDealerResponse, type DealerListItemResponse, type DealerResponse } from './dealer.response.js';
import { findDeliveryRate } from '../pricing/pricing-calculator.js';
import type { Dealer, DealerStatus, NotificationType } from '../../generated/prisma/client.js';
import { DealersRepository, type NissanOrganisation } from './dealers.repository.js';
import { DEALER_TABS, type DealerCountsQuery } from './dealers.schemas.js';
import type {
  AdminUpdateDealerInput,
  ApproveDealerInput,
  DealerReasonInput,
  ListDealersQuery,
  RegisterDealerInput,
  ResubmitDealerInput,
  StopDealerPurchasingInput,
  UpdateDealerContactInput,
} from './dealers.schemas.js';

const CONFLICT_MESSAGES = {
  email: 'An account with this email already exists.',
  dealerCode: 'A dealership with this dealer code is already registered.',
  nzbn: 'A dealership with this NZBN is already registered.',
} as const;

const NISSAN_ORGANISATIONS: readonly NissanOrganisation[] = ['NISSAN_FINANCIAL_SERVICES', 'NISSAN_NZ'];

const ORGANISATION_NAMES: Record<NissanOrganisation, string> = {
  NISSAN_FINANCIAL_SERVICES: 'Nissan Financial Services',
  NISSAN_NZ: 'Nissan New Zealand',
};

/** Where a Nissan reviewer opens a dealership from a notification. */
const nissanDealerLink = (dealerId: string) => `/nissan/dealers/${dealerId}`;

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

        for (const recipient of [currentSettings.email.nissanFinancialServices, currentSettings.email.nissanNz]) {
          await this.mail.enqueue(tx, {
            to: recipient.email,
            subject: `Dealer awaiting approval: ${dealer.legalName}`,
            text:
              `Hello ${recipient.name},\n\n` +
              'A dealership has registered for the Nissan Used Import Programme and is awaiting your approval.\n\n' +
              `Legal / trading name: ${dealer.legalName}\n` +
              `Dealer code: ${dealer.dealerCode}\n` +
              `Branch: ${dealer.location}, ${dealer.region}\n` +
              `Contact person: ${dealer.primaryContactName}\n` +
              `Contact email: ${dealer.primaryContactEmail}\n\n` +
              'Sign in to the portal to review and approve it. Both Nissan Financial Services and Nissan New Zealand must approve it before it can buy.\n',
          });
        }

        await this.notifyReviewers(tx, {
          title: 'New dealer registration',
          description: `${dealer.legalName} (${dealer.location}) is waiting for approval.`,
          dealerId: dealer.id,
        });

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

  async me(): Promise<DealerResponse> {
    const dealerId = this.requireDealerId();
    const dealer = await this.db.asCurrentUser((tx) => this.dealers.findById(tx, dealerId));
    if (!dealer) throw new NotFoundException('Dealership not found');
    return toDealerResponse(dealer);
  }

  /** Dealers with their purchase count. Numbered pages (`page`) come in the frontend's order. */
  list(query: ListDealersQuery): Promise<Page<DealerListItemResponse>> {
    return this.db.asCurrentUser(async (tx) => {
      const found = await this.dealers.list(tx, query);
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
   * Tab counts over the search / period filters, plus the toolbar shortcuts over all dealers:
   * applications awaiting review and approved dealers whose Component C setup is incomplete
   * (no compliance centre, or no delivery rate for their centre and town).
   */
  counts(query: DealerCountsQuery) {
    return this.db.asCurrentUser(async (tx) => {
      const byStatus = await this.dealers.countByStatus(tx, query);
      const tab = (statuses: readonly DealerStatus[]) => statuses.reduce((sum, s) => sum + (byStatus.get(s) ?? 0), 0);
      const byTab = {
        PENDING: tab(DEALER_TABS.PENDING),
        RETURNED: tab(DEALER_TABS.RETURNED),
        APPROVED: tab(DEALER_TABS.APPROVED),
        REJECTED: tab(DEALER_TABS.REJECTED),
      };
      const awaitingReview = (await this.dealers.countByStatus(tx, {})).get('PENDING_APPROVAL') ?? 0;
      const snapshot = await this.settings.getSnapshot(tx);
      const setupIssues = (await this.dealers.approvedSetup(tx)).filter(
        (d) => !d.complianceCentreId || !findDeliveryRate(snapshot.componentC, d.complianceCentreId, d.location),
      ).length;
      return { byTab, awaitingReview, setupIssues };
    });
  }

  async findOne(id: string): Promise<DealerResponse> {
    const dealer = await this.db.asCurrentUser((tx) => this.dealers.findById(tx, id));
    if (!dealer) throw new NotFoundException('Dealer not found');
    return toDealerResponse(dealer);
  }

  /**
   * One Nissan organisation approves. The dealership becomes APPROVED, and the dealer is told, once
   * the other organisation has approved too. The row is locked first, so two approvals given at the
   * same moment still complete it.
   */
  async approve(id: string, input: ApproveDealerInput): Promise<DealerResponse> {
    const principal = this.requirePrincipal();
    const organisation = this.requireNissanOrganisation(principal);
    const updated = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.lockDealer(tx, id);
      if (existing.status !== 'PENDING_APPROVAL') {
        throw new BadRequestException('Only an application awaiting approval can be approved');
      }
      const ownApproval = organisation === 'NISSAN_FINANCIAL_SERVICES' ? existing.nfsApprovedAt : existing.nnzApprovedAt;
      if (ownApproval) {
        throw new ConflictException(`${ORGANISATION_NAMES[organisation]} has already approved this dealership`);
      }

      const currentSettings = await this.settings.getSnapshot(tx);
      if (input.complianceCentreId) {
        const centre = currentSettings.componentC.complianceCentres.find((c) => c.id === input.complianceCentreId);
        if (!centre) throw new BadRequestException('Unknown compliance centre');
      }

      const other = organisation === 'NISSAN_FINANCIAL_SERVICES' ? 'NISSAN_NZ' : 'NISSAN_FINANCIAL_SERVICES';
      const otherApproved = (other === 'NISSAN_FINANCIAL_SERVICES' ? existing.nfsApprovedAt : existing.nnzApprovedAt) !== null;
      const approved = await this.dealers.recordApproval(tx, id, {
        organisation,
        at: new Date(),
        userId: principal.userId,
        name: await this.actorName(tx, principal),
        complianceCentreId: input.complianceCentreId,
        completes: otherApproved,
      });

      if (!otherApproved) {
        await this.audit.record(tx, {
          action: AuditAction.DealerApprovalRecorded,
          outcome: 'SUCCESS',
          target: { type: 'dealer', id },
          metadata: { organisation, awaiting: other, complianceCentreId: approved.complianceCentreId },
        });
        return approved;
      }

      await this.audit.record(tx, {
        action: AuditAction.DealerApproved,
        outcome: 'SUCCESS',
        target: { type: 'dealer', id },
        metadata: { organisation, complianceCentreId: approved.complianceCentreId },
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
      await this.notifyDealer(tx, id, {
        type: 'DEALER_APPROVED',
        title: 'Dealership approved',
        description: centre
          ? `${existing.legalName} can now buy vehicles. Compliance centre: ${centre.city}.`
          : `${existing.legalName} can now buy vehicles.`,
        linkUrl: '/dealer/stocks',
      });
      return approved;
    });
    return toDealerResponse(updated);
  }

  async returnForInfo(id: string, input: DealerReasonInput): Promise<DealerResponse> {
    const organisation = this.requireNissanOrganisation(this.requirePrincipal());
    const updated = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.lockDealer(tx, id);
      if (existing.status !== 'PENDING_APPROVAL') {
        throw new BadRequestException('Only an application awaiting approval can be returned for information');
      }

      const returned = await this.dealers.returnForInfo(tx, id, input.reason, new Date());
      await this.audit.record(tx, {
        action: AuditAction.DealerReturned,
        outcome: 'SUCCESS',
        target: { type: 'dealer', id },
        metadata: {
          organisation,
          reason: input.reason,
          clearedApprovals: [
            ...(existing.nfsApprovedAt ? ['NISSAN_FINANCIAL_SERVICES'] : []),
            ...(existing.nnzApprovedAt ? ['NISSAN_NZ'] : []),
          ],
        },
      });

      if (existing.primaryContactEmail) {
        await this.mail.enqueue(tx, {
          to: existing.primaryContactEmail,
          subject: 'Action required: your dealership application',
          text:
            `Hello ${existing.primaryContactName || 'Dealer Team'},\n\n` +
            `${ORGANISATION_NAMES[organisation]} needs more information before approving ${existing.legalName}:\n\n${input.reason}\n\n` +
            'Sign in to the portal to update and resubmit your application.\n',
        });
      }
      await this.notifyDealer(tx, id, {
        type: 'DEALER_RETURNED',
        title: 'Application needs more information',
        description: input.reason,
        linkUrl: '/dealer/profile',
      });
      return returned;
    });
    return toDealerResponse(updated);
  }

  async reject(id: string, input: DealerReasonInput): Promise<DealerResponse> {
    const organisation = this.requireNissanOrganisation(this.requirePrincipal());
    const updated = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.lockDealer(tx, id);
      if (existing.status !== 'PENDING_APPROVAL' && existing.status !== 'RETURNED_FOR_INFO') {
        throw new BadRequestException('Only pending or returned applications can be rejected');
      }

      const rejected = await this.dealers.reject(tx, id, input.reason);
      await this.audit.record(tx, {
        action: AuditAction.DealerRejected,
        outcome: 'SUCCESS',
        target: { type: 'dealer', id },
        metadata: { organisation, reason: input.reason },
      });

      if (existing.primaryContactEmail) {
        await this.mail.enqueue(tx, {
          to: existing.primaryContactEmail,
          subject: 'Update on your dealership application',
          text:
            `Hello ${existing.primaryContactName || 'Dealer Team'},\n\n` +
            `Your application for ${existing.legalName} was not approved by ${ORGANISATION_NAMES[organisation]}.\n\nReason: ${input.reason}\n`,
        });
      }
      await this.notifyDealer(tx, id, {
        type: 'DEALER_REJECTED',
        title: 'Application declined',
        description: input.reason,
        linkUrl: '/dealer/profile',
      });
      return rejected;
    });
    return toDealerResponse(updated);
  }

  /** Nissan stops an approved dealership from buying. It can still sign in and browse. */
  async stopPurchasing(id: string, input: StopDealerPurchasingInput): Promise<DealerResponse> {
    const principal = this.requirePrincipal();
    const organisation = this.requireNissanOrganisation(principal);
    const updated = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.lockDealer(tx, id);
      if (existing.status !== 'APPROVED') {
        throw new BadRequestException('Only an approved dealership can be stopped from purchasing');
      }
      if (existing.purchasingStoppedAt) {
        throw new ConflictException('Purchases are already stopped for this dealership');
      }

      const reason = input.reason ?? null;
      const stopped = await this.dealers.stopPurchasing(tx, id, {
        at: new Date(),
        userId: principal.userId,
        name: await this.actorName(tx, principal),
        reason,
      });
      await this.audit.record(tx, {
        action: AuditAction.DealerPurchasingStopped,
        outcome: 'SUCCESS',
        target: { type: 'dealer', id },
        metadata: { organisation, reason },
      });

      if (existing.primaryContactEmail) {
        await this.mail.enqueue(tx, {
          to: existing.primaryContactEmail,
          subject: 'Purchases stopped for your dealership',
          text:
            `Hello ${existing.primaryContactName || 'Dealer Team'},\n\n` +
            `${ORGANISATION_NAMES[organisation]} has stopped ${existing.legalName} from making further purchases in the ` +
            'Nissan Used Import Programme. You can still sign in and view stock and your existing orders, but Buy Now is not available.\n' +
            (reason ? `\nReason: ${reason}\n` : '') +
            '\nPlease contact Nissan New Zealand or Nissan Financial Services for more information.\n',
        });
      }
      await this.notifyDealer(tx, id, {
        type: 'DEALER_PURCHASING_STOPPED',
        title: 'Purchases stopped',
        description: reason ?? 'Nissan has stopped purchases for your dealership.',
        linkUrl: '/dealer/profile',
      });
      return stopped;
    });
    return toDealerResponse(updated);
  }

  /** Lets a stopped dealership buy again. */
  async resumePurchasing(id: string): Promise<DealerResponse> {
    const organisation = this.requireNissanOrganisation(this.requirePrincipal());
    const updated = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.lockDealer(tx, id);
      if (!existing.purchasingStoppedAt) {
        throw new ConflictException('Purchases are not stopped for this dealership');
      }

      const resumed = await this.dealers.resumePurchasing(tx, id);
      await this.audit.record(tx, {
        action: AuditAction.DealerPurchasingResumed,
        outcome: 'SUCCESS',
        target: { type: 'dealer', id },
        metadata: { organisation, stoppedAt: existing.purchasingStoppedAt.toISOString() },
      });

      if (existing.primaryContactEmail) {
        await this.mail.enqueue(tx, {
          to: existing.primaryContactEmail,
          subject: 'Purchases resumed for your dealership',
          text:
            `Hello ${existing.primaryContactName || 'Dealer Team'},\n\n` +
            `${ORGANISATION_NAMES[organisation]} has allowed ${existing.legalName} to make purchases again. Buy Now is available in the portal.\n`,
        });
      }
      await this.notifyDealer(tx, id, {
        type: 'DEALER_PURCHASING_RESUMED',
        title: 'Purchases resumed',
        description: `${existing.legalName} can buy vehicles again.`,
        linkUrl: '/dealer/stocks',
      });
      return resumed;
    });
    return toDealerResponse(updated);
  }

  async adminUpdate(id: string, input: AdminUpdateDealerInput): Promise<DealerResponse> {
    const result = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.dealers.findById(tx, id);
      if (!existing) throw new NotFoundException('Dealer not found');
      if (existing.status === 'REJECTED') {
        throw new BadRequestException('Rejected dealerships cannot be modified');
      }
      if (input.status !== undefined && existing.status !== 'APPROVED' && existing.status !== 'SUSPENDED') {
        throw new BadRequestException('Pending applications must be reviewed through approve, return, or reject');
      }
      if (input.complianceCentreId) {
        const currentSettings = await this.settings.getSnapshot(tx);
        const centre = currentSettings.componentC.complianceCentres.find((c) => c.id === input.complianceCentreId);
        if (!centre) throw new BadRequestException('Unknown compliance centre');
      }

      const updated = await this.dealers.adminUpdate(tx, id, input);
      const updatedFields = Object.entries(input)
        .filter(([, value]) => value !== undefined)
        .map(([key]) => key);
      await this.audit.record(tx, {
        action: AuditAction.DealerUpdated,
        outcome: 'SUCCESS',
        target: { type: 'dealer', id },
        metadata: { updatedFields, status: updated.status },
      });

      const newlySuspended = existing.status !== 'SUSPENDED' && updated.status === 'SUSPENDED';
      const userIds = newlySuspended ? await this.users.userIdsForDealer(tx, id) : [];
      return { updated, userIds };
    });

    if (result.userIds.length > 0) {
      await this.db.asSystem(async (tx) => {
        for (const userId of result.userIds) {
          await this.sessions.revokeAllForUser(tx, userId, 'user_suspended');
        }
      });
    }
    return toDealerResponse(result.updated);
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
      return resubmitted;
    });

    // A dealer may not insert notifications (RLS): the reviewers are told in SYSTEM scope.
    await this.db.asSystem((tx) =>
      this.notifyReviewers(tx, {
        title: 'Application resubmitted',
        description: `${updated.legalName}: ${input.note}`,
        dealerId,
      }),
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
      });
      return saved;
    });
    return toDealerResponse(updated);
  }

  /** Tells both Nissan organisations, and AutoHub administrators, about an application. */
  private async notifyReviewers(
    tx: Tx,
    data: { readonly title: string; readonly description: string; readonly dealerId: string },
  ): Promise<void> {
    for (const targetRole of NISSAN_ORGANISATIONS) {
      await tx.notification.create({
        data: { id: randomUUID(), type: 'DEALER_APPLICATION', ...data, targetRole, linkUrl: nissanDealerLink(data.dealerId) },
      });
    }
    await tx.notification.create({
      data: {
        id: randomUUID(),
        type: 'DEALER_APPLICATION',
        ...data,
        targetRole: 'AUTOHUB_ADMIN',
        linkUrl: `/admin/dealers/${data.dealerId}`,
      },
    });
  }

  private async notifyDealer(
    tx: Tx,
    dealerId: string,
    data: { readonly type: NotificationType; readonly title: string; readonly description: string; readonly linkUrl: string },
  ): Promise<void> {
    // createMany: no RETURNING, which RLS would check against the SELECT policy (Nissan staff cannot
    // read a dealer's notifications).
    await tx.notification.createMany({ data: [{ id: randomUUID(), ...data, targetRole: 'DEALER', dealerId }] });
  }

  private async lockDealer(tx: Tx, id: string): Promise<Dealer> {
    const dealer = (await this.dealers.lockForReview(tx, id)) ? await this.dealers.findById(tx, id) : null;
    if (!dealer) throw new NotFoundException('Dealer not found');
    return dealer;
  }

  /** The name recorded against a review decision. */
  private async actorName(tx: Tx, principal: Principal): Promise<string> {
    return (await this.users.findById(tx, principal.userId))?.fullName ?? principal.email;
  }

  private requireNissanOrganisation(principal: Principal): NissanOrganisation {
    const organisation = NISSAN_ORGANISATIONS.find((role) => role === principal.role);
    if (!organisation) throw new ForbiddenException('Only Nissan staff review dealerships');
    return organisation;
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
