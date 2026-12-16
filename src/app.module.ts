import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard } from '@nestjs/throttler';
import { ConfigModule } from './config/config.module.js';
import { DatabaseModule } from './database/database.module.js';
import { AuditModule } from './modules/audit/audit.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { AuthenticationGuard } from './modules/auth/guards/authentication.guard.js';
import { AuthorizationModule } from './modules/authorization/authorization.module.js';
import { PermissionsGuard } from './modules/authorization/permissions.guard.js';
import { DashboardModule } from './modules/dashboard/dashboard.module.js';
import { DealersModule } from './modules/dealers/dealers.module.js';
import { FilesModule } from './modules/files/files.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { MailModule } from './modules/mail/mail.module.js';
import { MaintenanceModule } from './modules/maintenance/maintenance.module.js';
import { NotificationsModule } from './modules/notifications/notifications.module.js';
import { PricingModule } from './modules/pricing/pricing.module.js';
import { PurchasesModule } from './modules/purchases/purchases.module.js';
import { SearchModule } from './modules/search/search.module.js';
import { IdempotencyModule } from './modules/idempotency/idempotency.module.js';
import { RateLimitModule } from './modules/rate-limit/rate-limit.module.js';
import { SettingsModule } from './modules/settings/settings.module.js';
import { UsersModule } from './modules/users/users.module.js';
import { VehicleImportModule } from './modules/vehicle-import/vehicle-import.module.js';
import { VehiclesModule } from './modules/vehicles/vehicles.module.js';

@Module({
  imports: [
    // Infrastructure
    ConfigModule,
    DatabaseModule,
    RateLimitModule,
    MailModule,
    MaintenanceModule,
    // Features
    AuthModule,
    AuthorizationModule,
    AuditModule,
    UsersModule,
    FilesModule,
    PricingModule,
    SettingsModule,
    DealersModule,
    VehiclesModule,
    VehicleImportModule,
    PurchasesModule,
    SearchModule,
    IdempotencyModule,
    NotificationsModule,
    DashboardModule,
    HealthModule,
  ],
  providers: [
    // Global guards run in THIS order for every request:
    //   1. who is calling (or @Public)   2. within budget?   3. allowed to do this?
    // Rate limiting after authentication makes limits per user rather than per IP.
    { provide: APP_GUARD, useExisting: AuthenticationGuard },
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useExisting: PermissionsGuard },
  ],
})
export class AppModule {}
