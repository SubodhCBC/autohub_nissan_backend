import { ForbiddenException, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { AppConfig } from '../../../config/app-config.js';

/**
 * CSRF defence for endpoints authenticated by the refresh-token cookie.
 *
 * The cookie is already `SameSite=Strict`; this guard additionally requires an
 * `Origin` header from the configured front-end origins, so a cross-site page
 * can never trigger a refresh or logout on the user's behalf.
 */
@Injectable()
export class TrustedOriginGuard implements CanActivate {
  private readonly trustedOrigins: ReadonlySet<string>;

  constructor(config: AppConfig) {
    this.trustedOrigins = new Set(config.http.corsAllowedOrigins.map((origin) => new URL(origin).origin));
  }

  canActivate(context: ExecutionContext): boolean {
    const origin = context.switchToHttp().getRequest<Request>().headers.origin;
    if (!origin || !this.trustedOrigins.has(origin)) {
      throw new ForbiddenException('Request origin is not allowed');
    }
    return true;
  }
}
