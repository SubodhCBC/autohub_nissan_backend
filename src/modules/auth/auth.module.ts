import { Module } from '@nestjs/common';
import { CryptoModule } from '../../common/crypto/crypto.module.js';
import { AuditModule } from '../audit/audit.module.js';
import { MailModule } from '../mail/mail.module.js';
import { SessionsModule } from '../sessions/sessions.module.js';
import { UsersModule } from '../users/users.module.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { ChallengesService } from './challenges/challenges.service.js';
import { AuthenticationGuard } from './guards/authentication.guard.js';
import { TrustedOriginGuard } from './guards/trusted-origin.guard.js';
import { MfaService } from './mfa/mfa.service.js';
import { PasswordHasher } from './password/password-hasher.service.js';
import { PasswordResetService } from './password/password-reset.service.js';
import { SignInThrottle } from './sign-in-throttle.service.js';
import { AccessTokenService } from './tokens/access-token.service.js';

@Module({
  imports: [CryptoModule, AuditModule, MailModule, SessionsModule, UsersModule],
  controllers: [AuthController],
  providers: [
    AuthService,
    PasswordResetService,
    PasswordHasher,
    AccessTokenService,
    ChallengesService,
    MfaService,
    SignInThrottle,
    AuthenticationGuard,
    TrustedOriginGuard,
  ],
  exports: [AuthenticationGuard],
})
export class AuthModule {}
