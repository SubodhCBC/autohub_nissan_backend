import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Query } from '@nestjs/common';
import { cursorPageQuerySchema, type CursorPageQuery } from '../../common/http/pagination.js';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { RequirePermissions } from '../authorization/access.decorators.js';
import { Permission } from '../authorization/permissions.js';
import {
  batchCreateVehiclesSchema,
  createVehicleSchema,
  listPhotoUploadLogsQuerySchema,
  listVehiclesQuerySchema,
  matchVehiclePhotosSchema,
  photoQueueEntryIdParamSchema,
  photoUploadLogIdParamSchema,
  recordPhotoUploadLogSchema,
  submitVehiclePhotosSchema,
  updateVehicleSchema,
  vehicleFacetsQuerySchema,
  vehicleIdParamSchema,
  withdrawVehicleSchema,
  type BatchCreateVehiclesInput,
  type CreateVehicleInput,
  type ListPhotoUploadLogsQuery,
  type ListVehiclesQuery,
  type RecordPhotoUploadLogInput,
  type MatchVehiclePhotosInput,
  type SubmitVehiclePhotosInput,
  type UpdateVehicleInput,
  type VehicleFilterQuery,
  type WithdrawVehicleInput,
} from './vehicles.schemas.js';
import { VehiclePhotosService } from './vehicle-photos.service.js';
import { VehicleUploadLogsService } from './vehicle-upload-logs.service.js';
import { VehiclesService } from './vehicles.service.js';
import { Idempotent } from '../idempotency/idempotent.decorator.js';
import { ApiCreated, ApiOk } from '../../common/openapi/api-responses.js';
import {
  batchVehiclesResponseSchema,
  pageOf,
  photoMatchResponseSchema,
  photoUploadLogResponseSchema,
  queueEntryResponseSchema,
  submitPhotosResponseSchema,
  vehicleCountsResponseSchema,
  vehicleFacetsResponseSchema,
  vehicleResponseSchema,
} from '../../common/openapi/response-schemas.js';

@ApiTags('vehicles')
@ApiBearerAuth()
@Controller('vehicles')
export class VehiclesController {
  constructor(
    private readonly vehicles: VehiclesService,
    private readonly photos: VehiclePhotosService,
    private readonly uploadLogs: VehicleUploadLogsService,
  ) {}

  @Get()
  @RequirePermissions(Permission.StockBrowse)
  @ApiOk(pageOf(vehicleResponseSchema))
  list(@Query({ schema: listVehiclesQuerySchema }) query: ListVehiclesQuery) {
    return this.vehicles.list(query);
  }

  /** Counts for the status selector (shown status) and the "Missing images" toggle. */
  @Get('counts')
  @RequirePermissions(Permission.StockBrowse)
  @ApiOk(vehicleCountsResponseSchema)
  counts(@Query({ schema: vehicleFacetsQuerySchema }) query: VehicleFilterQuery) {
    return this.vehicles.counts(query);
  }

  /** Advanced-filter option values with faceted counts. */
  @Get('facets')
  @RequirePermissions(Permission.StockBrowse)
  @ApiOk(vehicleFacetsResponseSchema)
  facets(@Query({ schema: vehicleFacetsQuerySchema }) query: VehicleFilterQuery) {
    return this.vehicles.facets(query);
  }

  @Post('batch')
  @Idempotent()
  @RequirePermissions(Permission.VehiclesBatchImport)
  @ApiCreated(batchVehiclesResponseSchema)
  batchCreate(@Body({ schema: batchCreateVehiclesSchema }) body: BatchCreateVehiclesInput) {
    return this.vehicles.batchCreate(body);
  }

  @Post()
  @RequirePermissions(Permission.VehiclesManage)
  @ApiCreated(vehicleResponseSchema)
  create(@Body({ schema: createVehicleSchema }) body: CreateVehicleInput) {
    return this.vehicles.create(body);
  }

  // Static routes come before ':id' so that 'photo-queue' is never parsed as a vehicle id.

  /** Preview which vehicle (or queue entry) each chassis / VIN key would go to. Writes nothing. */
  @Post('photos/match')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.VehiclesManage)
  @ApiOk(photoMatchResponseSchema)
  matchPhotos(@Body({ schema: matchVehiclePhotosSchema }) body: MatchVehiclePhotosInput) {
    return this.photos.match(body);
  }

  /** Attach uploaded photos to vehicles by chassis / VIN; unmatched groups go to the auto-match queue. */
  @Post('photos')
  @RequirePermissions(Permission.VehiclesManage)
  @ApiCreated(submitPhotosResponseSchema)
  submitPhotos(@Body({ schema: submitVehiclePhotosSchema }) body: SubmitVehiclePhotosInput) {
    return this.photos.submit(body);
  }

  @Get('photo-queue')
  @RequirePermissions(Permission.VehiclesManage)
  @ApiOk(pageOf(queueEntryResponseSchema))
  listPhotoQueue(@Query({ schema: cursorPageQuerySchema }) query: CursorPageQuery) {
    return this.photos.listQueue(query);
  }

  @Delete('photo-queue/:entryId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(Permission.VehiclesManage)
  removePhotoQueueEntry(@Param('entryId', { schema: photoQueueEntryIdParamSchema }) entryId: string): Promise<void> {
    return this.photos.removeQueueEntry(entryId);
  }

  /** Records a finished bulk-image upload batch (up to 5 chassis .zip files) for the upload log. */
  @Post('photo-uploads')
  @RequirePermissions(Permission.VehiclesManage)
  @ApiCreated(photoUploadLogResponseSchema)
  recordPhotoUpload(@Body({ schema: recordPhotoUploadLogSchema }) body: RecordPhotoUploadLogInput) {
    return this.uploadLogs.record(body);
  }

  @Get('photo-uploads')
  @RequirePermissions(Permission.VehiclesManage)
  @ApiOk(pageOf(photoUploadLogResponseSchema))
  listPhotoUploads(@Query({ schema: listPhotoUploadLogsQuerySchema }) query: ListPhotoUploadLogsQuery) {
    return this.uploadLogs.list(query);
  }

  @Get('photo-uploads/:logId')
  @RequirePermissions(Permission.VehiclesManage)
  @ApiOk(photoUploadLogResponseSchema)
  findPhotoUpload(@Param('logId', { schema: photoUploadLogIdParamSchema }) logId: string) {
    return this.uploadLogs.findOne(logId);
  }

  @Get(':id')
  @RequirePermissions(Permission.StockBrowse)
  @ApiOk(vehicleResponseSchema)
  findOne(@Param('id', { schema: vehicleIdParamSchema }) id: string) {
    return this.vehicles.findOne(id);
  }

  @Patch(':id')
  @RequirePermissions(Permission.VehiclesManage)
  @ApiOk(vehicleResponseSchema)
  update(
    @Param('id', { schema: vehicleIdParamSchema }) id: string,
    @Body({ schema: updateVehicleSchema }) body: UpdateVehicleInput,
  ) {
    return this.vehicles.update(id, body);
  }

  @Post(':id/publish')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.VehiclesManage)
  @ApiOk(vehicleResponseSchema)
  publish(@Param('id', { schema: vehicleIdParamSchema }) id: string) {
    return this.vehicles.publish(id);
  }

  @Post(':id/withdraw')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.VehiclesManage)
  @ApiOk(vehicleResponseSchema)
  withdraw(
    @Param('id', { schema: vehicleIdParamSchema }) id: string,
    @Body({ schema: withdrawVehicleSchema }) body: WithdrawVehicleInput,
  ) {
    return this.vehicles.withdraw(id, body);
  }
}
