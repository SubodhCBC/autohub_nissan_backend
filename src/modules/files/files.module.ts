import { Module } from '@nestjs/common';
import { MulterModule } from '@nestjs/platform-express';
import { AppConfig } from '../../config/app-config.js';
import { AuditModule } from '../audit/audit.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { DirectUploadService } from './direct-upload.service.js';
import { FilesController } from './files.controller.js';
import { FilesService } from './files.service.js';
import { MalwareScanController } from './malware-scan.controller.js';
import { MalwareScanService } from './malware-scan.service.js';
import { ScanWebhookGuard } from './scan-webhook.guard.js';

@Module({
  imports: [
    AuditModule,
    StorageModule,
    // In-memory upload (nothing touches local disk), hard limits enforced while streaming.
    MulterModule.registerAsync({
      inject: [AppConfig],
      useFactory: (config: AppConfig) => ({
        limits: { fileSize: config.storage.uploadMaxBytes, files: 1, fields: 5, fieldSize: 1024, parts: 6 },
      }),
    }),
  ],
  controllers: [FilesController, MalwareScanController],
  providers: [FilesService, DirectUploadService, MalwareScanService, ScanWebhookGuard],
  exports: [FilesService],
})
export class FilesModule {}
