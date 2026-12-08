import { ConsoleLogger, type LogLevel } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { existsSync } from 'node:fs';
import { AppModule } from './app.module.js';
import { configureApp } from './bootstrap/configure-app.js';
import { AppConfig } from './config/app-config.js';

const LOG_LEVELS: LogLevel[] = ['fatal', 'error', 'warn', 'log', 'debug', 'verbose'];

/** Keys masked wherever they appear in a logged object. */
const REDACTED_LOG_KEYS = [
  'password',
  'currentPassword',
  'newPassword',
  'passwordHash',
  'authorization',
  'cookie',
  'accessToken',
  'refreshToken',
  'challengeToken',
  'resetToken',
  'secret',
  'recoveryCodes',
];

async function bootstrap(): Promise<void> {
  // Local development only. Deployed containers receive configuration from
  // Container Apps secrets backed by Key Vault — no .env exists in an image.
  if (process.env['NODE_ENV'] !== 'production' && existsSync('.env')) {
    process.loadEnvFile('.env');
  }

  // Fail fast, before anything starts, on missing or unsafe configuration.
  const config = AppConfig.fromEnv(process.env);

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false, // re-registered with strict limits in configureApp()
    logger: new ConsoleLogger({
      json: config.isProduction, // structured logs for Log Analytics
      logLevels: LOG_LEVELS.slice(0, LOG_LEVELS.indexOf(config.logLevel) + 1),
      redact: REDACTED_LOG_KEYS,
    }),
  });

  configureApp(app);

  const server = app.getHttpServer();
  server.keepAliveTimeout = 65_000; // longer than the ingress idle timeout
  server.headersTimeout = 66_000;
  server.requestTimeout = 30_000; // slow-request (slow-loris) protection

  await app.listen(config.http.port, '0.0.0.0');
}

await bootstrap();
