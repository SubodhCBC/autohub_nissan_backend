import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  StreamableFile,
  UploadedFile,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FileFieldsInterceptor, FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { ApiCreated, ApiCsv, ApiOk } from '../../common/openapi/api-responses.js';
import {
  checkVehicleFileResponseSchema,
  csvCommitResponseSchema,
  csvExtractResponseSchema,
  importBatchDetailResponseSchema,
  importBatchResponseSchema,
  pageOf,
  runImportResponseSchema,
} from '../../common/openapi/response-schemas.js';
import { RequirePermissions } from '../authorization/access.decorators.js';
import { Idempotent } from '../idempotency/idempotent.decorator.js';
import { UploadRateLimit } from '../rate-limit/rate-limit.decorators.js';
import { commitRequestSchema, extractRequestSchema, type CommitRequest, type ExtractRequest } from './csv/csv-import.schemas.js';
import { CsvImportService } from './csv/csv-import.service.js';
import { Permission } from '../authorization/permissions.js';
import {
  MAX_PHOTO_MANIFEST_BYTES,
  MAX_VEHICLE_FILE_BYTES,
  VehicleImportBatchesService,
  type UploadedPart,
} from './vehicle-import-batches.service.js';
import {
  importBatchIdParamSchema,
  listImportBatchesQuerySchema,
  runImportFieldsSchema,
  type ListImportBatchesQuery,
  type RunImportFields,
} from './vehicle-import.schemas.js';

/**
 * NFS Japan batch imports, run by an admin from the portal. The browser opens the batch's photo
 * zip file(s), uploads the photos (POST /files/upload-urls, PUT, POST /files/complete), then sends
 * the vehicle file and the list of zip entries here. Moving the batch folder to Processed and
 * placing the report in Errors are done by hand (GET /vehicle-imports/:id/report).
 */
@ApiTags('vehicle-imports')
@ApiBearerAuth()
@Controller('vehicle-imports')
export class VehicleImportController {
  constructor(
    private readonly batches: VehicleImportBatchesService,
    private readonly csv: CsvImportService,
  ) {}

  /**
   * Vehicle list import (/admin/upload), step 1: the file's headers and rows as the browser read
   * them. Matches the columns to vehicle fields, translates and normalises the cells, checks every
   * row and returns it by field. Writes nothing but the translation cache. Limits: 60 columns,
   * 2,000 rows, 500 characters a cell, 10 MB (413 / 422 with a message).
   */
  @Post('extract')
  @HttpCode(HttpStatus.OK)
  @UploadRateLimit()
  @RequirePermissions(Permission.VehiclesBatchImport)
  @ApiOk(csvExtractResponseSchema)
  extract(@Body({ schema: extractRequestSchema }) body: ExtractRequest) {
    return this.csv.extract(body);
  }

  /**
   * Vehicle list import, step 2: the rows the admin kept, checked again and saved in one
   * transaction (new chassis created, unsold ones updated), or nothing: 422 with `rows` naming
   * each failed line and field. Send an Idempotency-Key; a retry with it returns the first answer.
   */
  @Post('commit')
  @Idempotent()
  @RequirePermissions(Permission.VehiclesBatchImport)
  @ApiCreated(csvCommitResponseSchema)
  commit(@Body({ schema: commitRequestSchema }) body: CommitRequest) {
    return this.csv.commit(body);
  }

  /** Checks a vehicle file without loading anything: which rows would load, and why others would not. */
  @Post('check')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.VehiclesBatchImport)
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('vehicles', { limits: { fileSize: MAX_VEHICLE_FILE_BYTES, files: 1, fields: 0, parts: 1 } }))
  @ApiOk(checkVehicleFileResponseSchema)
  check(@UploadedFile() vehicles: UploadedPart | undefined) {
    return this.batches.check(vehicles);
  }

  /**
   * Runs a batch: multipart with `batchName`, `vehicles` (vehicles_<batch>.csv) and `photos` (a JSON
   * file: `{ "entries": [{ zipName, name, size, fileId }] }`). A batch name is loaded once; sending it
   * again returns SKIPPED (send corrections as a new batch). Only a FAILED batch can be run again.
   */
  @Post()
  @RequirePermissions(Permission.VehiclesBatchImport)
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'vehicles', maxCount: 1 },
        { name: 'photos', maxCount: 1 },
      ],
      { limits: { fileSize: MAX_PHOTO_MANIFEST_BYTES, files: 2, fields: 1, fieldSize: 64, parts: 3 } },
    ),
  )
  @ApiCreated(runImportResponseSchema)
  run(
    @Body({ schema: runImportFieldsSchema }) body: RunImportFields,
    @UploadedFiles() files: { vehicles?: UploadedPart[]; photos?: UploadedPart[] } | undefined,
  ) {
    return this.batches.run(body.batchName, files?.vehicles?.[0], files?.photos?.[0]);
  }

  @Get()
  @RequirePermissions(Permission.VehiclesBatchImport)
  @ApiOk(pageOf(importBatchResponseSchema))
  list(@Query({ schema: listImportBatchesQuerySchema }) query: ListImportBatchesQuery) {
    return this.batches.list(query);
  }

  @Get(':id')
  @RequirePermissions(Permission.VehiclesBatchImport)
  @ApiOk(importBatchDetailResponseSchema)
  findOne(@Param('id', { schema: importBatchIdParamSchema }) id: string) {
    return this.batches.findOne(id);
  }

  @Get(':id/report')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(Permission.VehiclesBatchImport)
  @ApiCsv('The batch report (report_<batch>.csv) for the shared drive Errors folder; RFC 4180, formula-injection safe')
  async report(@Param('id', { schema: importBatchIdParamSchema }) id: string): Promise<StreamableFile> {
    const { filename, csv } = await this.batches.report(id);
    return new StreamableFile(Buffer.from(csv, 'utf8'), {
      type: 'text/csv; charset=utf-8',
      disposition: `attachment; filename="${filename}"`,
    });
  }
}
