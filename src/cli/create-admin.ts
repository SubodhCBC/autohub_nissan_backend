/**
 * Bootstraps the first Autohub administrator.
 *
 *   npm run admin:create -- --email admin@autohub.co.nz --name "Jane Admin"
 *
 * No password is accepted here (nothing secret lands in shell history or CI
 * logs). The account is created in PENDING_ACTIVATION; the administrator sets
 * a password through "Forgot password" (emailed code), and every sign-in asks
 * for a code emailed to that inbox, exactly like every other user.
 */
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { emailSchema } from '../common/validation/email.js';
import { ConfigModule } from '../config/config.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { DatabaseService } from '../database/database.service.js';
import { isUniqueViolation } from '../database/prisma-errors.js';
import { AuditAction } from '../modules/audit/audit-actions.js';
import { AuditModule } from '../modules/audit/audit.module.js';
import { AuditService } from '../modules/audit/audit.service.js';
import { UsersRepository } from '../modules/users/users.repository.js';

@Module({
  imports: [ConfigModule, DatabaseModule, AuditModule],
  providers: [UsersRepository],
})
class CreateAdminModule {}

const argsSchema = z.object({
  email: emailSchema,
  name: z.string().trim().min(1).max(120),
});

async function main(): Promise<void> {
  if (process.env['NODE_ENV'] !== 'production' && existsSync('.env')) process.loadEnvFile('.env');

  const { values } = parseArgs({ options: { email: { type: 'string' }, name: { type: 'string' } } });
  const parsed = argsSchema.safeParse(values);
  if (!parsed.success) {
    console.error('Usage: npm run admin:create -- --email <email> --name "<full name>"');
    process.exitCode = 1;
    return;
  }

  const app = await NestFactory.createApplicationContext(CreateAdminModule, { logger: ['error', 'warn'] });
  try {
    const db = app.get(DatabaseService);
    const users = app.get(UsersRepository);
    const audit = app.get(AuditService);

    const admin = await db.asSystem(async (tx) => {
      const created = await users.create(tx, {
        email: parsed.data.email,
        fullName: parsed.data.name,
        role: 'AUTOHUB_ADMIN',
        dealerId: null,
      });
      await audit.record(tx, {
        action: AuditAction.UserCreated,
        outcome: 'SUCCESS',
        actor: null,
        target: { type: 'user', id: created.id },
        metadata: { role: created.role, via: 'cli' },
      });
      return created;
    });

    console.log(
      `Created administrator ${admin.email} (${admin.id}).\n` +
        'Next: use "Forgot password" to set a password, then sign in with the emailed code.',
    );
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    console.error('A user with this email already exists.');
    process.exitCode = 1;
  } finally {
    await app.close();
  }
}

await main();
