import { Body, Controller, HttpCode, HttpStatus, Logger, Post, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { AppConfig } from '../../config/app-config.js';
import { AnyAuthenticatedUser } from '../authorization/access.decorators.js';
import { SensitiveRateLimit } from '../rate-limit/rate-limit.decorators.js';
import {
  changePasswordSchema,
  forgotPasswordSchema,
  loginResendSchema,
  loginSchema,
  loginVerifySchema,
  resetPasswordSchema,
  verifyResetCodeSchema,
  type ChangePasswordInput,
  type ForgotPasswordInput,
  type LoginInput,
  type LoginResendInput,
  type LoginVerifyInput,
  type ResetPasswordInput,
  type VerifyResetCodeInput,
} from './auth.schemas.js';
import { AuthService, type AuthenticatedSession } from './auth.service.js';
import { Public } from './decorators/public.decorator.js';
import { TrustedOriginGuard } from './guards/trusted-origin.guard.js';
import { PasswordResetService } from './password/password-reset.service.js';
import { clearRefreshCookie, readRefreshCookie, setRefreshCookie } from './refresh-cookie.js';
import { ApiAccepted, ApiOk } from '../../common/openapi/api-responses.js';
import {
  loginCodeResentResponseSchema,
  loginResponseSchema,
  messageResponseSchema,
  resetTokenResponseSchema,
  sessionResponseSchema,
} from '../../common/openapi/response-schemas.js';

/**
 * Sign-in flow (a code is emailed on EVERY sign-in; a password alone never signs in):
 *
 *   POST /auth/login          email + password  → emails a 6-digit code, returns { next: OTP_VERIFY, challengeToken }
 *   POST /auth/login/verify   challenge + code  → session
 *   POST /auth/login/resend   challenge         → emails a fresh code (once a minute)
 *
 * A session = short-lived access token (JSON body, keep it in memory) plus a
 * rotating refresh token in an HttpOnly, Secure, SameSite=Strict cookie.
 */
@ApiTags('auth')
@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private readonly auth: AuthService,
    private readonly passwordReset: PasswordResetService,
    private readonly config: AppConfig,
  ) {}

  @Public()
  @SensitiveRateLimit()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOk(loginResponseSchema)
  login(@Body({ schema: loginSchema }) body: LoginInput) {
    return this.auth.login(body.email, body.password);
  }

  @Public()
  @SensitiveRateLimit()
  @Post('login/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOk(sessionResponseSchema, 'Session; the refresh token is set as the ah_refresh cookie')
  async verifyLoginCode(@Body({ schema: loginVerifySchema }) body: LoginVerifyInput, @Res({ passthrough: true }) res: Response) {
    return this.respondWithSession(res, await this.auth.verifyLoginCode(body.challengeToken, body.code));
  }

  /** 429 with the wait in the message when asked again within a minute. */
  @Public()
  @SensitiveRateLimit()
  @Post('login/resend')
  @HttpCode(HttpStatus.OK)
  @ApiOk(loginCodeResentResponseSchema)
  resendLoginCode(@Body({ schema: loginResendSchema }) body: LoginResendInput) {
    return this.auth.resendLoginCode(body.challengeToken);
  }

  /** Cookie-authenticated: only callable from a trusted front-end origin. */
  @Public()
  @UseGuards(TrustedOriginGuard)
  @SensitiveRateLimit()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOk(sessionResponseSchema, 'New session; the cookie is rotated')
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const refreshToken = readRefreshCookie(req);
    if (!refreshToken) {
      // Names only, never values: tells "the browser sent no cookie" apart from "a bad token".
      this.logger.warn({
        message: 'Refresh without the refresh cookie',
        origin: req.headers.origin ?? '(none)',
        cookieNames: Object.keys(req.cookies ?? {}).slice(0, 20),
      });
      throw new UnauthorizedException('Session expired. Please sign in again.');
    }
    try {
      return this.respondWithSession(res, await this.auth.refresh(refreshToken));
    } catch (error) {
      this.logger.warn({ message: 'Refresh cookie present but refused (expired, reused, revoked or user blocked)', origin: req.headers.origin ?? '(none)' });
      clearRefreshCookie(res, this.config.auth.refreshCookie);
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
    clearRefreshCookie(res, this.config.auth.refreshCookie);
  }

  @ApiBearerAuth()
  @AnyAuthenticatedUser()
  @Post('logout-all')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logoutAll(@Res({ passthrough: true }) res: Response): Promise<void> {
    await this.auth.logoutEverywhere();
    clearRefreshCookie(res, this.config.auth.refreshCookie);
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
  @ApiAccepted(messageResponseSchema, 'Always the same answer, whether or not the account exists')
  async forgotPassword(@Body({ schema: forgotPasswordSchema }) body: ForgotPasswordInput) {
    await this.passwordReset.request(body.email);
    return { message: 'If an account exists for this email, a verification code has been sent.' };
  }

  @Public()
  @SensitiveRateLimit()
  @Post('password/verify-code')
  @HttpCode(HttpStatus.OK)
  @ApiOk(resetTokenResponseSchema)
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
    setRefreshCookie(res, refreshToken, this.config.auth.refreshCookie);
    return session;
  }
}
