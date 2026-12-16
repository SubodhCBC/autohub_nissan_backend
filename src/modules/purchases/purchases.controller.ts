import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { RequirePermissions } from '../authorization/access.decorators.js';
import { Permission } from '../authorization/permissions.js';
import {
  addPurchaseDocumentSchema,
  advancePurchaseStatusSchema,
  buyNowSchema,
  documentIdParamSchema,
  listPurchasesQuerySchema,
  purchaseCountsQuerySchema,
  type PurchaseFilterQuery,
  purchaseIdParamSchema,
  updatePurchaseShippingSchema,
  type AddPurchaseDocumentInput,
  type AdvancePurchaseStatusInput,
  type BuyNowInput,
  type ListPurchasesQuery,
  type UpdatePurchaseShippingInput,
} from './purchases.schemas.js';
import { PurchasesService } from './purchases.service.js';
import { Idempotent } from '../idempotency/idempotent.decorator.js';
import { ApiCreated, ApiOk } from '../../common/openapi/api-responses.js';
import { pageOf, purchaseCountsResponseSchema, purchaseResponseSchema } from '../../common/openapi/response-schemas.js';

@ApiTags('purchases')
@ApiBearerAuth()
@Controller('purchases')
export class PurchasesController {
  constructor(private readonly purchases: PurchasesService) {}

  @Post('buy-now')
  @Idempotent()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(Permission.OrdersBuyNow)
  @ApiCreated(purchaseResponseSchema)
  buyNow(@Body({ schema: buyNowSchema }) body: BuyNowInput) {
    return this.purchases.buyNow(body);
  }

  /** Status selector and view tab counts (Needs attention / On track / Delivered). */
  @Get('counts')
  @RequirePermissions(Permission.OrdersRead)
  @ApiOk(purchaseCountsResponseSchema)
  counts(@Query({ schema: purchaseCountsQuerySchema }) query: PurchaseFilterQuery) {
    return this.purchases.counts(query);
  }

  @Get()
  @RequirePermissions(Permission.OrdersRead)
  @ApiOk(pageOf(purchaseResponseSchema))
  list(@Query({ schema: listPurchasesQuerySchema }) query: ListPurchasesQuery) {
    return this.purchases.list(query);
  }

  @Get(':id')
  @RequirePermissions(Permission.OrdersRead)
  @ApiOk(purchaseResponseSchema)
  findOne(@Param('id', { schema: purchaseIdParamSchema }) id: string) {
    return this.purchases.findOne(id);
  }

  @Post(':id/advance')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.OrdersUpdate)
  @ApiOk(purchaseResponseSchema)
  advance(
    @Param('id', { schema: purchaseIdParamSchema }) id: string,
    @Body({ schema: advancePurchaseStatusSchema }) body: AdvancePurchaseStatusInput,
  ) {
    return this.purchases.advanceStatus(id, body);
  }

  @Patch(':id/shipping')
  @RequirePermissions(Permission.OrdersUpdate)
  @ApiOk(purchaseResponseSchema)
  updateShipping(
    @Param('id', { schema: purchaseIdParamSchema }) id: string,
    @Body({ schema: updatePurchaseShippingSchema }) body: UpdatePurchaseShippingInput,
  ) {
    return this.purchases.updateShipping(id, body);
  }

  @Post(':id/documents')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(Permission.OrdersUpdate)
  @ApiCreated(purchaseResponseSchema)
  addDocument(
    @Param('id', { schema: purchaseIdParamSchema }) id: string,
    @Body({ schema: addPurchaseDocumentSchema }) body: AddPurchaseDocumentInput,
  ) {
    return this.purchases.addDocument(id, body);
  }

  @Delete(':id/documents/:docId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(Permission.OrdersUpdate)
  async removeDocument(
    @Param('id', { schema: purchaseIdParamSchema }) id: string,
    @Param('docId', { schema: documentIdParamSchema }) docId: string,
  ): Promise<void> {
    await this.purchases.removeDocument(id, docId);
  }
}
