import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { MailModule } from '../mail/mail.module.js';
import { PricingModule } from '../pricing/pricing.module.js';
import { SessionsModule } from '../sessions/sessions.module.js';
import { SettingsModule } from '../settings/settings.module.js';
import { UsersModule } from '../users/users.module.js';
import { DealerUserRestrictionsService } from './dealer-user-restrictions.service.js';
import { DealersController } from './dealers.controller.js';
import { DealersRepository } from './dealers.repository.js';
import { DealersService } from './dealers.service.js';

@Module({
  imports: [AuditModule, MailModule, PricingModule, SessionsModule, SettingsModule, UsersModule],
  controllers: [DealersController],
  providers: [DealersService, DealerUserRestrictionsService, DealersRepository],
  exports: [DealersRepository],
})
export class DealersModule {}
