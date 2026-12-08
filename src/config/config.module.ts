import { Global, Module } from '@nestjs/common';
import { AppConfig } from './app-config.js';

/**
 * Validates the environment once at startup and exposes it as `AppConfig`.
 * Global because configuration is app-wide infrastructure.
 */
@Global()
@Module({
  providers: [{ provide: AppConfig, useFactory: () => AppConfig.fromEnv(process.env) }],
  exports: [AppConfig],
})
export class ConfigModule {}
