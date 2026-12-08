import { Injectable, UnauthorizedException, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { RequestContext } from '../../../common/context/request-context.js';
import { DatabaseService } from '../../../database/database.service.js';
import { SessionsService } from '../../sessions/sessions.service.js';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator.js';
import { signInBlockReason } from '../sign-in-eligibility.js';
import { AccessTokenService } from '../tokens/access-token.service.js';

/**
 * Global guard: every route requires a valid bearer access token unless it is `@Public()`.
 *
 * The token only proves *which* session is calling. The session and user are
 * then loaded from the database, so a revoked session, a suspended user or
 * dealership, or a changed role takes effect on the very next request.
 */
@Injectable()
export class AuthenticationGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly accessTokens: AccessTokenService,
    private readonly sessions: SessionsService,
    private readonly db: DatabaseService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [context.getHandler(), context.getClass()])) {
      return true;
    }

    const http = context.switchToHttp();
    const response = http.getResponse<Response>();
    const token = this.extractBearerToken(http.getRequest<Request>());
    if (!token) {
      response.setHeader('WWW-Authenticate', 'Bearer');
      throw new UnauthorizedException('Authentication required');
    }

    const claims = await this.accessTokens.verify(token);
    const user =
      claims && (await this.sessions.findActiveWithUser(this.db.auth, claims.sessionId, claims.userId));
    if (!claims || !user || signInBlockReason(user)) {
      response.setHeader('WWW-Authenticate', 'Bearer error="invalid_token"');
      throw new UnauthorizedException('Invalid or expired access token');
    }

    RequestContext.setPrincipal({
      userId: user.id,
      sessionId: claims.sessionId,
      email: user.email,
      role: user.role,
      dealerId: user.dealerId,
    });
    return true;
  }

  private extractBearerToken(request: Request): string | null {
    const header = request.headers.authorization;
    if (!header) return null;
    const [scheme, token, ...rest] = header.split(' ');
    return scheme?.toLowerCase() === 'bearer' && token && rest.length === 0 ? token : null;
  }
}
