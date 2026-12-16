import type { CookieOptions, Request, Response } from 'express';
import type { RefreshCookiePolicy } from '../../config/app-config.js';
import type { IssuedRefreshToken } from '../sessions/sessions.service.js';

export const REFRESH_COOKIE_NAME = 'ah_refresh';
/** Sent only to the auth endpoints that need it — never to the rest of the API. */
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

function baseOptions({ secure, sameSite }: RefreshCookiePolicy): CookieOptions {
  return { httpOnly: true, secure, sameSite, path: REFRESH_COOKIE_PATH };
}

export function setRefreshCookie(response: Response, token: IssuedRefreshToken, policy: RefreshCookiePolicy): void {
  response.cookie(REFRESH_COOKIE_NAME, token.value, { ...baseOptions(policy), expires: token.expiresAt });
}

export function clearRefreshCookie(response: Response, policy: RefreshCookiePolicy): void {
  response.clearCookie(REFRESH_COOKIE_NAME, baseOptions(policy));
}

export function readRefreshCookie(request: Request): string | undefined {
  const value: unknown = request.cookies?.[REFRESH_COOKIE_NAME];
  return typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : undefined;
}
