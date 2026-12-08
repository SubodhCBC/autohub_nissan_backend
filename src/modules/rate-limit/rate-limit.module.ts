import { Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { RequestContext } from '../../common/context/request-context.js';
import { PostgresThrottlerStorage } from './postgres-throttler.storage.js';
import { DEFAULT_RATE_LIMIT } from './rate-limit.decorators.js';

@Module({
  providers: [PostgresThrottlerStorage],
  exports: [PostgresThrottlerStorage],
})
class RateLimitStorageModule {}

/**
 * Rate limiting with @nestjs/throttler on a shared PostgreSQL store.
 *
 * The tracker is the signed-in user when there is one, otherwise the client IP
 * resolved by RequestContextMiddleware (X-Azure-ClientIP behind Front Door).
 * The guard itself is registered in AppModule, AFTER the authentication guard.
 */
@Module({
  imports: [
    ThrottlerModule.forRootAsync({
      imports: [RateLimitStorageModule],
      inject: [PostgresThrottlerStorage],
      useFactory: (storage: PostgresThrottlerStorage) => ({
        throttlers: [{ name: 'default', ...DEFAULT_RATE_LIMIT }],
        storage,
        getTracker: () => {
          const context = RequestContext.current();
          if (context?.principal) return `user:${context.principal.userId}`;
          return `ip:${context?.clientIp ?? 'unknown'}`;
        },
      }),
    }),
  ],
  exports: [ThrottlerModule],
})
export class RateLimitModule {}
