import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';

// Local development reads .env; deployed environments inject variables directly.
if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

/**
 * Prisma CLI configuration (migrations, generate).
 *
 * The CLI connects with the OWNER role over a direct connection
 * (MIGRATION_DATABASE_URL). The running application never uses this URL — it
 * connects as the least-privileged `autohub_app` role via DATABASE_URL.
 */
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: process.env['MIGRATION_DATABASE_URL'] ?? '',
    shadowDatabaseUrl: process.env['SHADOW_DATABASE_URL'] || undefined,
  },
});
