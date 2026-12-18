import { ForbiddenException, Injectable, Logger, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { AppConfig } from '../../../config/app-config.js';

/** The origin part of a Referer (never its path or query), for the refusal log. */
function originOf(referer: string | undefined): string {
  if (!referer) return '(none)';
  try {
    return new URL(referer).origin;
  } catch {
    return '(unparseable)';
  }
}

/**
 * CSRF defence for endpoints authenticated by the refresh-token cookie.
 *
 * The cookie is `SameSite=Strict` by default (`COOKIE_SAME_SITE`); this guard also
 * requires an `Origin` header from CORS_ALLOWED_ORIGINS, so a cross-site page can
 * never trigger a refresh or logout on the user's behalf, even with `SameSite=None`.
 */
@Injectable()
export class TrustedOriginGuard implements CanActivate {
  private readonly logger = new Logger(TrustedOriginGuard.name);
  private readonly trustedOrigins: ReadonlySet<string>;

  constructor(config: AppConfig) {
    this.trustedOrigins = new Set(config.http.corsAllowedOrigins.map((origin) => new URL(origin).origin));
  }

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const origin = request.headers.origin;
    if (!origin || !this.trustedOrigins.has(origin)) {
      // The origin is public (the browser sends it); logging it shows which front end to allow-list.
      this.logger.warn({
        message: 'Refused a cookie-authenticated request from an untrusted origin',
        path: request.path,
        origin: origin ? origin.slice(0, 200) : '(none)',
        refererOrigin: originOf(request.headers.referer),
      });
      throw new ForbiddenException('Request origin is not allowed');
    }
    return true;
  }
}
