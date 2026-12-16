import { Body, Controller, Get, HttpCode, HttpStatus, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/decorators/public.decorator.js';
import { AnyAuthenticatedUser, RequirePermissions } from '../authorization/access.decorators.js';
import { Permission } from '../authorization/permissions.js';
import { SensitiveRateLimit } from '../rate-limit/rate-limit.decorators.js';
import {
  adminUpdateDealerSchema,
  approveDealerSchema,
  dealerIdParamSchema,
  dealerReasonSchema,
  dealerCountsQuerySchema,
  listDealersQuerySchema,
  type DealerCountsQuery,
  registerDealerSchema,
  resubmitDealerSchema,
  stopDealerPurchasingSchema,
  updateDealerContactSchema,
  type AdminUpdateDealerInput,
  type ApproveDealerInput,
  type DealerReasonInput,
  type ListDealersQuery,
  type RegisterDealerInput,
  type ResubmitDealerInput,
  type StopDealerPurchasingInput,
  type UpdateDealerContactInput,
} from './dealers.schemas.js';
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
  pageOf,
} from '../../common/openapi/response-schemas.js';

@ApiTags('dealers')
@Controller('dealers')
export class DealersController {
  constructor(private readonly dealers: DealersService) {}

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

  /** One Nissan organisation's approval; the second one makes the dealership APPROVED. */
  @ApiBearerAuth()
  @RequirePermissions(Permission.DealerApplicationsReview)
  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  @ApiOk(dealerResponseSchema)
  approve(
    @Param('id', { schema: dealerIdParamSchema }) id: string,
    @Body({ schema: approveDealerSchema }) body: ApproveDealerInput,
  ) {
    return this.dealers.approve(id, body);
  }

  @ApiBearerAuth()
  @RequirePermissions(Permission.DealerApplicationsReview)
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
  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  @ApiOk(dealerResponseSchema)
  reject(
    @Param('id', { schema: dealerIdParamSchema }) id: string,
    @Body({ schema: dealerReasonSchema }) body: DealerReasonInput,
  ) {
    return this.dealers.reject(id, body);
  }

  /** Nissan stops an approved dealership from buying; it can still sign in and browse. */
  @ApiBearerAuth()
  @RequirePermissions(Permission.DealerPurchasingControl)
  @Post(':id/stop-purchasing')
  @HttpCode(HttpStatus.OK)
  @ApiOk(dealerResponseSchema)
  stopPurchasing(
    @Param('id', { schema: dealerIdParamSchema }) id: string,
    @Body({ schema: stopDealerPurchasingSchema }) body: StopDealerPurchasingInput,
  ) {
    return this.dealers.stopPurchasing(id, body);
  }

  @ApiBearerAuth()
  @RequirePermissions(Permission.DealerPurchasingControl)
  @Post(':id/resume-purchasing')
  @HttpCode(HttpStatus.OK)
  @ApiOk(dealerResponseSchema)
  resumePurchasing(@Param('id', { schema: dealerIdParamSchema }) id: string) {
    return this.dealers.resumePurchasing(id);
  }

  @ApiBearerAuth()
  @RequirePermissions(Permission.DealersManage)
  @Patch(':id')
  @ApiOk(dealerResponseSchema)
  adminUpdate(
    @Param('id', { schema: dealerIdParamSchema }) id: string,
    @Body({ schema: adminUpdateDealerSchema }) body: AdminUpdateDealerInput,
  ) {
    return this.dealers.adminUpdate(id, body);
  }
}
