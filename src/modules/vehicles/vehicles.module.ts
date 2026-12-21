import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { PricingModule } from '../pricing/pricing.module.js';
import { SettingsModule } from '../settings/settings.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { VehicleExpiryWorker } from './vehicle-expiry.worker.js';
import { VehiclePhotosRepository } from './vehicle-photos.repository.js';
import { VehiclePhotosService } from './vehicle-photos.service.js';
import { VehicleUploadLogsRepository } from './vehicle-upload-logs.repository.js';
import { VehicleUploadLogsService } from './vehicle-upload-logs.service.js';
import { VehiclesController } from './vehicles.controller.js';
import { VehiclesRepository } from './vehicles.repository.js';
import { VehiclesService } from './vehicles.service.js';

@Module({
  imports: [AuditModule, PricingModule, SettingsModule, StorageModule],
  controllers: [VehiclesController],
  providers: [
    VehiclesService,
    VehiclesRepository,
    VehiclePhotosService,
    VehiclePhotosRepository,
    VehicleUploadLogsService,
    VehicleUploadLogsRepository,
    VehicleExpiryWorker,
  ],
  exports: [VehiclesRepository, VehiclesService],
})
export class VehiclesModule {}
