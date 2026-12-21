import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { SettingsModule } from '../settings/settings.module.js';
import { VehiclesModule } from '../vehicles/vehicles.module.js';
import { AiClient } from './csv/ai-client.js';
import { CsvImportRepository } from './csv/csv-import.repository.js';
import { CsvImportService } from './csv/csv-import.service.js';
import { ImportTranslationService } from './csv/translation.service.js';
import { VehicleImportBatchesService } from './vehicle-import-batches.service.js';
import { VehicleImportController } from './vehicle-import.controller.js';
import { VehicleImportRepository } from './vehicle-import.repository.js';
import { VehicleImportService } from './vehicle-import.service.js';

/**
 * NFS Japan batch imports, run by an admin from the portal. The browser opens the photo zip
 * file(s) and uploads the photos straight to storage (FilesModule's direct uploads); this module
 * receives the vehicle file and the list of zip entries with their stored file ids.
 */
@Module({
  imports: [AuditModule, SettingsModule, VehiclesModule],
  controllers: [VehicleImportController],
  providers: [
    VehicleImportService,
    VehicleImportBatchesService,
    VehicleImportRepository,
    AiClient,
    ImportTranslationService,
    CsvImportRepository,
    CsvImportService,
  ],
  exports: [VehicleImportService],
})
export class VehicleImportModule {}
