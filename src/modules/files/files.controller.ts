import { Controller, Get, Param, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RequirePermissions } from '../authorization/access.decorators.js';
import { Permission } from '../authorization/permissions.js';
import { UploadRateLimit } from '../rate-limit/rate-limit.decorators.js';
import { FilesService, type UploadedFile as IncomingFile } from './files.service.js';

const fileIdSchema = z.uuid();

@ApiTags('files')
@ApiBearerAuth()
@Controller('files')
export class FilesController {
  constructor(private readonly files: FilesService) {}

  @Post()
  @RequirePermissions(Permission.FilesUpload)
  @UploadRateLimit()
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('file'))
  upload(@UploadedFile() file: IncomingFile | undefined) {
    return this.files.upload(file);
  }

  @Get(':id')
  @RequirePermissions(Permission.FilesRead)
  findOne(@Param('id', { schema: fileIdSchema }) id: string) {
    return this.files.findOne(id);
  }

  @Get(':id/download-url')
  @RequirePermissions(Permission.FilesRead)
  createDownloadUrl(@Param('id', { schema: fileIdSchema }) id: string) {
    return this.files.createDownloadUrl(id);
  }
}
