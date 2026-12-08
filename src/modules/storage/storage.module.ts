import { Module } from '@nestjs/common';
import { BlobStorageService } from './blob-storage.service.js';

@Module({
  providers: [BlobStorageService],
  exports: [BlobStorageService],
})
export class StorageModule {}
