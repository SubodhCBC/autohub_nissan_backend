import { Global, Module } from '@nestjs/common';
import { CryptoModule } from '../../common/crypto/crypto.module.js';
import { IdempotencyInterceptor } from './idempotency.interceptor.js';
import { IdempotencyService } from './idempotency.service.js';

/** Global so any controller can use @Idempotent(). */
@Global()
@Module({
  imports: [CryptoModule],
  providers: [IdempotencyService, IdempotencyInterceptor],
  exports: [IdempotencyService, IdempotencyInterceptor],
})
export class IdempotencyModule {}
