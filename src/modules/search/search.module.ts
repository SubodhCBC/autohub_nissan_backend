import { Module } from '@nestjs/common';
import { PricingModule } from '../pricing/pricing.module.js';
import { SettingsModule } from '../settings/settings.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { SearchController } from './search.controller.js';
import { SearchService } from './search.service.js';

@Module({
  imports: [PricingModule, SettingsModule, StorageModule],
  controllers: [SearchController],
  providers: [SearchService],
})
export class SearchModule {}
