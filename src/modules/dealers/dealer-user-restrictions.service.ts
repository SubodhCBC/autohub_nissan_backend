import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { RequestContext } from '../../common/context/request-context.js';
import { DatabaseService, type Tx } from '../../database/database.service.js';
import { isUniqueViolation } from '../../database/prisma-errors.js';
import type { UserRole } from '../../generated/prisma/enums.js';
import { AuditAction } from '../audit/audit-actions.js';
import { AuditService } from '../audit/audit.service.js';
import { MailService } from '../mail/mail.service.js';
import { UsersRepository } from '../users/users.repository.js';
import {
  isNissanRole,
  NISSAN_ORG_NAMES,
  NISSAN_ORG_OF_ROLE,
  toDealerUserRestrictionResponse,
  type DealerUserRestrictionResponse,
  type DealerUsersResponse,
  type NissanRole,
} from './dealer.response.js';
import { notify, toAdmin, toDealer } from './dealer-notices.js';
import { DealersRepository } from './dealers.repository.js';
import type { LiftNoteInput, RestrictDealerUserInput } from './dealers.schemas.js';

/**
 * Nissan's restriction on one dealer user: that user keeps portal access but cannot use Buy Now.
 * It is keyed by email and is independent of the dealership-wide stop.
 */
@Injectable()
export class DealerUserRestrictionsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly dealers: DealersRepository,
    private readonly users: UsersRepository,
    private readonly audit: AuditService,
    private readonly mail: MailService,
  ) {}

  /** The dealership's users with their restriction, and restrictions on emails no longer in the team. */
  listUsers(dealerId: string): Promise<DealerUsersResponse> {
    return this.db.asCurrentUser(async (tx) => {
      if (!(await this.dealers.findById(tx, dealerId))) throw new NotFoundException('Dealer not found');
      const users = await this.dealers.dealerUsers(tx, dealerId);
      const restrictions = await this.dealers.restrictions(tx, dealerId);
      const byEmail = new Map(restrictions.map((r) => [r.email, r]));
      const emails = new Set(users.map((u) => u.email));
      return {
        items: users.map((user) => {
          const restriction = byEmail.get(user.email);
          return {
            id: user.id,
            fullName: user.fullName,
            email: user.email,
            status: user.status,
            restriction: restriction ? toDealerUserRestrictionResponse(restriction) : null,
          };
        }),
        orphanedRestrictions: restrictions.filter((r) => !emails.has(r.email)).map(toDealerUserRestrictionResponse),
      };
    });
  }

  async restrict(dealerId: string, input: RestrictDealerUserInput): Promise<DealerUserRestrictionResponse> {
    const principal = this.requirePrincipal();
    const role = this.requireNissanRole(principal.role);
    const org = NISSAN_ORG_OF_ROLE[role];
    const created = await this.db.asCurrentUser(async (tx) => {
      const dealer = await this.lockDealer(tx, dealerId);
      if (dealer.status === 'REJECTED') {
        throw new UnprocessableEntityException("A rejected dealer's users cannot be restricted.");
      }
      const user = await this.dealers.findDealerUserByEmail(tx, dealerId, input.email);
      if (!user) throw new NotFoundException('That user does not belong to this dealership.');
      if (await this.dealers.findRestriction(tx, dealerId, user.email)) {
        throw new ConflictException(`${user.fullName} is already restricted.`);
      }

      const restriction = await this.dealers.createRestriction(tx, {
        dealerId,
        email: user.email,
        userName: user.fullName,
        reason: input.reason,
        role,
        userId: principal.userId,
        name: (await this.users.findById(tx, principal.userId))?.fullName ?? principal.email,
      });
      await this.audit.record(tx, {
        action: AuditAction.DealerUserRestricted,
        outcome: 'SUCCESS',
        target: { type: 'dealer', id: dealerId },
        metadata: { org, email: user.email, userId: user.id, reason: input.reason },
      });

      await this.mail.enqueue(tx, {
        to: user.email,
        subject: 'Your account is restricted from purchasing',
        text:
          `Hello ${user.fullName},\n\n` +
          `${NISSAN_ORG_NAMES[org]} has restricted your AutoHub account at ${dealer.legalName} from making purchases. ` +
          'You can still sign in and view stock and your dealership\'s orders, but Buy Now is not available to you.\n' +
          `\nReason: ${input.reason}\n` +
          '\nPlease contact Nissan New Zealand or Nissan Financial Services for more information.\n',
      });
      await notify(tx, [
        {
          ...toDealer(dealerId, {
            type: 'DEALER_USER_RESTRICTED',
            title: 'Your purchases are restricted',
            description: input.reason,
            linkUrl: '/dealer/profile',
          }),
          userId: user.id,
        },
        toAdmin(dealerId, {
          type: 'DEALER_USER_RESTRICTED',
          title: 'Dealer user restricted',
          description: `${org} restricted ${user.fullName} (${dealer.legalName}): ${input.reason}`,
        }),
      ]);
      return restriction;
    }).catch((error: unknown) => {
      // Two restrictions of the same user at the same moment: the second finds the first.
      if (isUniqueViolation(error)) throw new ConflictException('That user is already restricted.');
      throw error;
    });
    return toDealerUserRestrictionResponse(created);
  }

  async lift(dealerId: string, email: string, input: LiftNoteInput): Promise<void> {
    const role = this.requireNissanRole(this.requirePrincipal().role);
    const org = NISSAN_ORG_OF_ROLE[role];
    const note = input?.note ?? null;
    await this.db.asCurrentUser(async (tx) => {
      const dealer = await this.lockDealer(tx, dealerId);
      const existing = await this.dealers.findRestriction(tx, dealerId, email);
      if (!existing || !(await this.dealers.deleteRestriction(tx, dealerId, email))) {
        throw new NotFoundException('That user is not restricted.');
      }
      await this.audit.record(tx, {
        action: AuditAction.DealerUserRestrictionLifted,
        outcome: 'SUCCESS',
        target: { type: 'dealer', id: dealerId },
        metadata: {
          org,
          email,
          note,
          before: {
            userName: existing.userName,
            at: existing.restrictedAt.toISOString(),
            byName: existing.restrictedByName,
            org: NISSAN_ORG_OF_ROLE[existing.restrictedByRole as NissanRole],
            reason: existing.reason,
          },
        },
      });

      // The user may have been removed since; then only AutoHub is told.
      const user = await this.dealers.findDealerUserByEmail(tx, dealerId, email);
      if (user) {
        await this.mail.enqueue(tx, {
          to: user.email,
          subject: 'Your purchase restriction has been lifted',
          text:
            `Hello ${user.fullName},\n\n` +
            `${NISSAN_ORG_NAMES[org]} has lifted the restriction on your AutoHub account at ${dealer.legalName}. ` +
            'Buy Now is available to you again, as long as your dealership can buy.\n',
        });
      }
      await notify(tx, [
        ...(user
          ? [
              {
                ...toDealer(dealerId, {
                  type: 'DEALER_USER_RESTRICTION_LIFTED',
                  title: 'Purchase restriction lifted',
                  description: 'You can use Buy Now again.',
                  linkUrl: '/dealer/stocks',
                }),
                userId: user.id,
              },
            ]
          : []),
        toAdmin(dealerId, {
          type: 'DEALER_USER_RESTRICTION_LIFTED',
          title: 'Dealer user restriction lifted',
          description: `${org} lifted the restriction on ${existing.userName} (${dealer.legalName}).`,
        }),
      ]);
    });
  }

  private async lockDealer(tx: Tx, id: string) {
    const dealer = (await this.dealers.lockForReview(tx, id)) ? await this.dealers.findById(tx, id) : null;
    if (!dealer) throw new NotFoundException('Dealer not found');
    return dealer;
  }

  private requireNissanRole(role: UserRole): NissanRole {
    if (!isNissanRole(role)) {
      throw new ForbiddenException('Only Nissan Financial Services or Nissan New Zealand staff can do this.');
    }
    return role;
  }

  private requirePrincipal() {
    const principal = RequestContext.principal();
    if (!principal) throw new Error('DealerUserRestrictionsService requires an authenticated principal');
    return principal;
  }
}
