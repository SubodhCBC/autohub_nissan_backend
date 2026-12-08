import { Body, Controller, HttpCode, HttpStatus, Post, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { AppConfig } from '../../config/app-config.js';
import { AnyAuthenticatedUser } from '../authorization/access.decorators.js';
import { SensitiveRateLimit } from '../rate-limit/rate-limit.decorators.js';
import {
  changePasswordSchema,
  forgotPasswordSchema,
  loginSchema,
  mfaEnrollmentConfirmSchema,
  mfaEnrollmentStartSchema,
  mfaVerifySchema,
  resetPasswordSchema,
  verifyResetCodeSchema,
  type ChangePasswordInput,
  type ForgotPasswordInput,
  type LoginInput,
  type MfaEnrollmentConfirmInput,
  type MfaEnrollmentStartInput,
  type MfaVerifyInput,
  type ResetPasswordInput,
  type VerifyResetCodeInput,
} from './auth.schemas.js';
import { AuthService, type AuthenticatedSession } from './auth.service.js';
import { Public } from './decorators/public.decorator.js';
import { TrustedOriginGuard } from './guards/trusted-origin.guard.js';
import { PasswordResetService } from './password/password-reset.service.js';
import { clearRefreshCookie, readRefreshCookie, setRefreshCookie } from './refresh-cookie.js';

/**
 * Sign-in flow (MFA is mandatory for every account):
 *
 *   POST /auth/login                    email + password  → { next, challengeToken }
 *   POST /auth/mfa/verify               challenge + code  → session      (next = MFA_VERIFY)
 *   POST /auth/mfa/enrollment           challenge         → TOTP secret  (next = MFA_ENROLL)
 *   POST /auth/mfa/enrollment/confirm   challenge + code  → session + recovery codes
 *
 * A session = short-lived access token (JSON body, keep it in memory) plus a
 * rotating refresh token in an HttpOnly, Secure, SameSite=Strict cookie.
 */
@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly passwordReset: PasswordResetService,
    private readonly config: AppConfig,
  ) {}

  @Public()
  @SensitiveRateLimit()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  login(@Body({ schema: loginSchema }) body: LoginInput) {
    return this.auth.login(body.email, body.password);
  }

  @Public()
  @SensitiveRateLimit()
  @Post('mfa/verify')
  @HttpCode(HttpStatus.OK)
  async verifyMfa(@Body({ schema: mfaVerifySchema }) body: MfaVerifyInput, @Res({ passthrough: true }) res: Response) {
    return this.respondWithSession(res, await this.auth.verifyMfa(body.challengeToken, body.code));
  }

  @Public()
  @SensitiveRateLimit()
  @Post('mfa/enrollment')
  @HttpCode(HttpStatus.OK)
  beginMfaEnrollment(@Body({ schema: mfaEnrollmentStartSchema }) body: MfaEnrollmentStartInput) {
    return this.auth.beginMfaEnrollment(body.challengeToken);
  }

  @Public()
  @SensitiveRateLimit()
  @Post('mfa/enrollment/confirm')
  @HttpCode(HttpStatus.OK)
  async confirmMfaEnrollment(
    @Body({ schema: mfaEnrollmentConfirmSchema }) body: MfaEnrollmentConfirmInput,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { recoveryCodes, ...session } = await this.auth.confirmMfaEnrollment(body.challengeToken, body.code);
    return { ...this.respondWithSession(res, session), recoveryCodes };
  }

  /** Cookie-authenticated: only callable from a trusted front-end origin. */
  @Public()
  @UseGuards(TrustedOriginGuard)
  @SensitiveRateLimit()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const refreshToken = readRefreshCookie(req);
    if (!refreshToken) throw new UnauthorizedException('Session expired. Please sign in again.');
    try {
      return this.respondWithSession(res, await this.auth.refresh(refreshToken));
    } catch (error) {
      clearRefreshCookie(res, this.config.auth.cookieSecure);
      throw error;
    }
  }

  /** Ends the current session (identified by its cookie). Always 204. */
  @Public()
  @UseGuards(TrustedOriginGuard)
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.auth.logout(readRefreshCookie(req));
    clearRefreshCookie(res, this.config.auth.cookieSecure);
  }

  @ApiBearerAuth()
  @AnyAuthenticatedUser()
  @Post('logout-all')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logoutAll(@Res({ passthrough: true }) res: Response): Promise<void> {
    await this.auth.logoutEverywhere();
    clearRefreshCookie(res, this.config.auth.cookieSecure);
  }

  @ApiBearerAuth()
  @AnyAuthenticatedUser()
  @SensitiveRateLimit()
  @Post('password/change')
  @HttpCode(HttpStatus.NO_CONTENT)
  async changePassword(@Body({ schema: changePasswordSchema }) body: ChangePasswordInput): Promise<void> {
    await this.auth.changePassword(body.currentPassword, body.newPassword);
  }

  /** Also used to activate an invited account. Always 202 — never reveals whether the email exists. */
  @Public()
  @SensitiveRateLimit()
  @Post('password/forgot')
  @HttpCode(HttpStatus.ACCEPTED)
  async forgotPassword(@Body({ schema: forgotPasswordSchema }) body: ForgotPasswordInput) {
    await this.passwordReset.request(body.email);
    return { message: 'If an account exists for this email, a verification code has been sent.' };
  }

  @Public()
  @SensitiveRateLimit()
  @Post('password/verify-code')
  @HttpCode(HttpStatus.OK)
  async verifyResetCode(@Body({ schema: verifyResetCodeSchema }) body: VerifyResetCodeInput) {
    const { token, expiresAt } = await this.passwordReset.verifyCode(body.email, body.code);
    return { resetToken: token, expiresAt };
  }

  @Public()
  @SensitiveRateLimit()
  @Post('password/reset')
  @HttpCode(HttpStatus.NO_CONTENT)
  async resetPassword(@Body({ schema: resetPasswordSchema }) body: ResetPasswordInput): Promise<void> {
    await this.passwordReset.reset(body.resetToken, body.newPassword);
  }

  /** Moves the refresh token into its cookie; the body carries only the access token. */
  private respondWithSession(res: Response, { refreshToken, ...session }: AuthenticatedSession) {
    setRefreshCookie(res, refreshToken, this.config.auth.cookieSecure);
    return session;
  }
}
