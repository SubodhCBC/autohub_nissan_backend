import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, UploadedFile, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequirePermissions } from '../authorization/access.decorators.js';
import { Permission } from '../authorization/permissions.js';
import { BatchUploadRateLimit, UploadRateLimit } from '../rate-limit/rate-limit.decorators.js';
import { DirectUploadService } from './direct-upload.service.js';
import { FilesService, type UploadedFile as IncomingFile } from './files.service.js';
import { ApiCreated, ApiOk } from '../../common/openapi/api-responses.js';
import {
  completeUploadsResponseSchema,
  fileBatchResponseSchema,
  fileResponseSchema,
  signedUrlResponseSchema,
  uploadUrlsResponseSchema,
} from '../../common/openapi/response-schemas.js';
import {
  completeUploadsSchema,
  createUploadUrlsSchema,
  type CompleteUploadsInput,
  type CreateUploadUrlsInput,
} from './files.schemas.js';

const fileIdSchema = z.uuid();

@ApiTags('files')
@ApiBearerAuth()
@Controller('files')
export class FilesController {
  constructor(
    private readonly files: FilesService,
    private readonly directUploads: DirectUploadService,
  ) {}

  @Post()
  @RequirePermissions(Permission.FilesUpload)
  @UploadRateLimit()
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file'))
  @ApiCreated(fileResponseSchema)
  upload(@UploadedFile() file: IncomingFile | undefined) {
    return this.files.upload(file);
  }

  @Post('batch')
  @RequirePermissions(Permission.VehiclesBatchImport)
  @BatchUploadRateLimit()
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FilesInterceptor('files', 20, { limits: { files: 20, parts: 25 } }))
  @ApiCreated(fileBatchResponseSchema)
  uploadBatch(@UploadedFiles() files: IncomingFile[] | undefined) {
    return this.files.uploadBatch(files);
  }

  /**
   * Bulk vehicle photos, uploaded by the browser straight to storage: one create-only upload link
   * (15 minutes) per photo. PUT each photo to its link, then call POST /files/complete.
   */
  @Post('upload-urls')
  @RequirePermissions(Permission.VehiclesBatchImport)
  @BatchUploadRateLimit()
  @ApiCreated(uploadUrlsResponseSchema)
  createUploadUrls(@Body({ schema: createUploadUrlsSchema }) body: CreateUploadUrlsInput) {
    return this.directUploads.createUploadUrls(body.files);
  }

  /** Checks photos uploaded through upload links and records them. Safe to repeat. */
  @Post('complete')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.VehiclesBatchImport)
  @BatchUploadRateLimit()
  @ApiOk(completeUploadsResponseSchema)
  complete(@Body({ schema: completeUploadsSchema }) body: CompleteUploadsInput) {
    return this.directUploads.complete(body.fileIds);
  }

  @Get(':id')
  @RequirePermissions(Permission.FilesRead)
  @ApiOk(fileResponseSchema)
  findOne(@Param('id', { schema: fileIdSchema }) id: string) {
    return this.files.findOne(id);
  }

  @Get(':id/download-url')
  @RequirePermissions(Permission.FilesRead)
  @ApiOk(signedUrlResponseSchema, '5-minute read-only link; 409 until the file is scanned clean')
  createDownloadUrl(@Param('id', { schema: fileIdSchema }) id: string) {
    return this.files.createDownloadUrl(id);
  }
}
