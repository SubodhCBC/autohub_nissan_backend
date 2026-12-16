import { Module } from '@nestjs/common';
import { StorageModule } from '../storage/storage.module.js';
import { MaintenanceService } from './maintenance.service.js';

@Module({
  imports: [StorageModule],
  providers: [MaintenanceService],
  exports: [MaintenanceService],
})
export class MaintenanceModule {}
