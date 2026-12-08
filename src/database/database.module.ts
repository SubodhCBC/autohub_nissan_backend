import { Global, Module } from '@nestjs/common';
import { DatabaseService } from './database.service.js';

/** App-wide infrastructure: one connection pool, shared by every feature. */
@Global()
@Module({
  providers: [DatabaseService],
  exports: [DatabaseService],
})
export class DatabaseModule {}
