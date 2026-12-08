import type { CookieOptions, Request, Response } from 'express';
import type { IssuedRefreshToken } from '../sessions/sessions.service.js';

export const REFRESH_COOKIE_NAME = 'ah_refresh';
/** Sent only to the auth endpoints that need it — never to the rest of the API. */
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

function baseOptions(secure: boolean): CookieOptions {
  return { httpOnly: true, secure, sameSite: 'strict', path: REFRESH_COOKIE_PATH };
}

export function setRefreshCookie(response: Response, token: IssuedRefreshToken, secure: boolean): void {
  response.cookie(REFRESH_COOKIE_NAME, token.value, { ...baseOptions(secure), expires: token.expiresAt });
}

export function clearRefreshCookie(response: Response, secure: boolean): void {
  response.clearCookie(REFRESH_COOKIE_NAME, baseOptions(secure));
}

export function readRefreshCookie(request: Request): string | undefined {
  const value: unknown = request.cookies?.[REFRESH_COOKIE_NAME];
  return typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : undefined;
}
