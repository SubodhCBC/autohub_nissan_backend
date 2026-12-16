import { Body, Controller, Get, HttpCode, HttpStatus, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/decorators/public.decorator.js';
import { AnyAuthenticatedUser, DeniedMessage, RequirePermissions } from '../authorization/access.decorators.js';
import { Permission } from '../authorization/permissions.js';
import { SensitiveRateLimit } from '../rate-limit/rate-limit.decorators.js';
import {
  approveDealerSchema,
  dealerIdParamSchema,
  dealerReasonSchema,
  dealerCountsQuerySchema,
  liftNoteSchema,
  listDealersQuerySchema,
  type DealerCountsQuery,
  registerDealerSchema,
  restrictDealerUserSchema,
  restrictionEmailParamSchema,
  resubmitDealerSchema,
  stopDealerPurchasingSchema,
  suspendDealerSchema,
  updateDealerContactSchema,
  updateDealerSchema,
  type ApproveDealerInput,
  type DealerReasonInput,
  type LiftNoteInput,
  type ListDealersQuery,
  type RegisterDealerInput,
  type RestrictDealerUserInput,
  type ResubmitDealerInput,
  type StopDealerPurchasingInput,
  type SuspendDealerInput,
  type UpdateDealerContactInput,
  type UpdateDealerInput,
} from './dealers.schemas.js';
import { DealerUserRestrictionsService } from './dealer-user-restrictions.service.js';
import { DealersService } from './dealers.service.js';
import { Idempotent } from '../idempotency/idempotent.decorator.js';
import {
  ApiCreated,
  ApiOk,
} from '../../common/openapi/api-responses.js';
import {
  dealerCountsResponseSchema,
  dealerListItemSchema,
  dealerResponseSchema,
  dealerUserRestrictionResponseSchema,
  dealerUsersResponseSchema,
  pageOf,
} from '../../common/openapi/response-schemas.js';

const NISSAN_ONLY = 'Only Nissan Financial Services or Nissan New Zealand staff can do this.';

@ApiTags('dealers')
@Controller('dealers')
export class DealersController {
  constructor(
    private readonly dealers: DealersService,
    private readonly restrictions: DealerUserRestrictionsService,
  ) {}

  @Public()
  @SensitiveRateLimit()
  @Post('register')
  @Idempotent()
  @ApiCreated(dealerResponseSchema)
  register(@Body({ schema: registerDealerSchema }) body: RegisterDealerInput) {
    return this.dealers.register(body);
  }

  @ApiBearerAuth()
  @AnyAuthenticatedUser()
  @Get('me')
  @ApiOk(dealerResponseSchema)
  me() {
    return this.dealers.me();
  }

  @ApiBearerAuth()
  @RequirePermissions(Permission.DealerApplicationSubmit)
  @Post('me/resubmit')
  @HttpCode(HttpStatus.OK)
  @ApiOk(dealerResponseSchema)
  resubmit(@Body({ schema: resubmitDealerSchema }) body: ResubmitDealerInput) {
    return this.dealers.resubmit(body);
  }

  @ApiBearerAuth()
  @RequirePermissions(Permission.DealerContactUpdate)
  @Patch('me/contact')
  @ApiOk(dealerResponseSchema)
  updateOwnContact(@Body({ schema: updateDealerContactSchema }) body: UpdateDealerContactInput) {
    return this.dealers.updateOwnContact(body);
  }

  /** Tab counts, applications awaiting review and approved dealers with setup issues. */
  @ApiBearerAuth()
  @RequirePermissions(Permission.DealersRead)
  @Get('counts')
  @ApiOk(dealerCountsResponseSchema)
  counts(@Query({ schema: dealerCountsQuerySchema }) query: DealerCountsQuery) {
    return this.dealers.counts(query);
  }

  @ApiBearerAuth()
  @RequirePermissions(Permission.DealersRead)
  @Get()
  @ApiOk(pageOf(dealerListItemSchema))
  list(@Query({ schema: listDealersQuerySchema }) query: ListDealersQuery) {
    return this.dealers.list(query);
  }

  @ApiBearerAuth()
  @RequirePermissions(Permission.DealersRead)
  @Get(':id')
  @ApiOk(dealerResponseSchema)
  findOne(@Param('id', { schema: dealerIdParamSchema }) id: string) {
    return this.dealers.findOne(id);
  }

  /** Nissan Financial Services' approval; with Nissan New Zealand's, the dealership becomes APPROVED. */
  @ApiBearerAuth()
  @RequirePermissions(Permission.DealersApproveNfs)
  @DeniedMessage('Only Nissan Financial Services staff can give this approval.')
  @Post(':id/approve/nfs')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @ApiOk(dealerResponseSchema)
  approveNfs(
    @Param('id', { schema: dealerIdParamSchema }) id: string,
    @Body({ schema: approveDealerSchema }) body: ApproveDealerInput,
  ) {
    return this.dealers.approve(id, 'NISSAN_FINANCIAL_SERVICES', body);
  }

  /** Nissan New Zealand's approval; with Nissan Financial Services', the dealership becomes APPROVED. */
  @ApiBearerAuth()
  @RequirePermissions(Permission.DealersApproveNnz)
  @DeniedMessage('Only Nissan New Zealand staff can give this approval.')
  @Post(':id/approve/nnz')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @ApiOk(dealerResponseSchema)
  approveNnz(
    @Param('id', { schema: dealerIdParamSchema }) id: string,
    @Body({ schema: approveDealerSchema }) body: ApproveDealerInput,
  ) {
    return this.dealers.approve(id, 'NISSAN_NZ', body);
  }

  /** Back to the dealer for more information; approvals given so far are cleared. */
  @ApiBearerAuth()
  @RequirePermissions(Permission.DealerApplicationsReview)
  @DeniedMessage(NISSAN_ONLY)
  @Post(':id/return')
  @HttpCode(HttpStatus.OK)
  @ApiOk(dealerResponseSchema)
  returnForInfo(
    @Param('id', { schema: dealerIdParamSchema }) id: string,
    @Body({ schema: dealerReasonSchema }) body: DealerReasonInput,
  ) {
    return this.dealers.returnForInfo(id, body);
  }

  @ApiBearerAuth()
  @RequirePermissions(Permission.DealerApplicationsReview)
  @DeniedMessage(NISSAN_ONLY)
  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  @ApiOk(dealerResponseSchema)
  reject(
    @Param('id', { schema: dealerIdParamSchema }) id: string,
    @Body({ schema: dealerReasonSchema }) body: DealerReasonInput,
  ) {
    return this.dealers.reject(id, body);
  }

  /** Nissan restricts an approved dealership: it can still sign in and browse, but not buy. */
  @ApiBearerAuth()
  @RequirePermissions(Permission.DealersRestrict)
  @DeniedMessage(NISSAN_ONLY)
  @Post(':id/stop-purchasing')
  @HttpCode(HttpStatus.OK)
  @ApiOk(dealerResponseSchema)
  stopPurchasing(
    @Param('id', { schema: dealerIdParamSchema }) id: string,
    @Body({ schema: stopDealerPurchasingSchema }) body: StopDealerPurchasingInput,
  ) {
    return this.dealers.stopPurchasing(id, body);
  }

  /** Lifts the dealership restriction; users restricted one by one stay restricted. Body optional. */
  @ApiBearerAuth()
  @RequirePermissions(Permission.DealersRestrict)
  @DeniedMessage(NISSAN_ONLY)
  @Post(':id/resume-purchasing')
  @HttpCode(HttpStatus.OK)
  @ApiOk(dealerResponseSchema)
  resumePurchasing(
    @Param('id', { schema: dealerIdParamSchema }) id: string,
    @Body({ schema: liftNoteSchema }) body: LiftNoteInput,
  ) {
    return this.dealers.resumePurchasing(id, body);
  }

  /** Nissan suspends an approved dealership: its users are signed out and cannot sign in. */
  @ApiBearerAuth()
  @RequirePermissions(Permission.DealersManage)
  @DeniedMessage(NISSAN_ONLY)
  @Post(':id/suspend')
  @HttpCode(HttpStatus.OK)
  @ApiOk(dealerResponseSchema)
  suspend(
    @Param('id', { schema: dealerIdParamSchema }) id: string,
    @Body({ schema: suspendDealerSchema }) body: SuspendDealerInput,
  ) {
    return this.dealers.suspend(id, body);
  }

  /** Lifts the suspension (APPROVED again). Body optional. */
  @ApiBearerAuth()
  @RequirePermissions(Permission.DealersManage)
  @DeniedMessage(NISSAN_ONLY)
  @Post(':id/reinstate')
  @HttpCode(HttpStatus.OK)
  @ApiOk(dealerResponseSchema)
  reinstate(
    @Param('id', { schema: dealerIdParamSchema }) id: string,
    @Body({ schema: liftNoteSchema }) body: LiftNoteInput,
  ) {
    return this.dealers.reinstate(id, body);
  }

  /** Nissan edits the dealership's details or compliance centre. */
  @ApiBearerAuth()
  @RequirePermissions(Permission.DealersManage)
  @DeniedMessage(NISSAN_ONLY)
  @Patch(':id')
  @ApiOk(dealerResponseSchema)
  update(
    @Param('id', { schema: dealerIdParamSchema }) id: string,
    @Body({ schema: updateDealerSchema }) body: UpdateDealerInput,
  ) {
    return this.dealers.update(id, body);
  }

  /** The dealership's users and their Buy Now restrictions. */
  @ApiBearerAuth()
  @RequirePermissions(Permission.DealersRead)
  @Get(':id/users')
  @ApiOk(dealerUsersResponseSchema)
  users(@Param('id', { schema: dealerIdParamSchema }) id: string) {
    return this.restrictions.listUsers(id);
  }

  /** Nissan restricts one dealer user from Buy Now. */
  @ApiBearerAuth()
  @RequirePermissions(Permission.DealersRestrict)
  @DeniedMessage(NISSAN_ONLY)
  @Post(':id/users/restrictions')
  @ApiCreated(dealerUserRestrictionResponseSchema)
  restrictUser(
    @Param('id', { schema: dealerIdParamSchema }) id: string,
    @Body({ schema: restrictDealerUserSchema }) body: RestrictDealerUserInput,
  ) {
    return this.restrictions.restrict(id, body);
  }

  /** Lifts one dealer user's restriction. Body optional. */
  @ApiBearerAuth()
  @RequirePermissions(Permission.DealersRestrict)
  @DeniedMessage(NISSAN_ONLY)
  @Post(':id/users/restrictions/:email/lift')
  @HttpCode(HttpStatus.NO_CONTENT)
  async liftUserRestriction(
    @Param('id', { schema: dealerIdParamSchema }) id: string,
    @Param('email', { schema: restrictionEmailParamSchema }) email: string,
    @Body({ schema: liftNoteSchema }) body: LiftNoteInput,
  ): Promise<void> {
    await this.restrictions.lift(id, email, body);
  }
}
