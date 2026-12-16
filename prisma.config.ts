import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';

// Local development reads .env; deployed environments inject variables directly.
if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

/**
 * Prisma CLI configuration (migrations, generate).
 *
 * Uses the single DATABASE_URL configured for the application and CLI.
 */
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: process.env['DATABASE_URL'] ?? '',
  },
});
