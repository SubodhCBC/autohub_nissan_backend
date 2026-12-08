import type { Request } from 'express';
import { isIP } from 'node:net';

/**
 * The real client IP, used for rate limiting and audit.
 *
 * Behind Azure Front Door the TCP peer is Front Door itself; the client is in
 * `X-Azure-ClientIP`, which Front Door overwrites, so it cannot be spoofed —
 * provided the origin only accepts traffic carrying our `X-Azure-FDID`
 * (enforced by the request-context middleware). Elsewhere Express resolves
 * `req.ip` using the configured number of trusted proxy hops.
 */
export function resolveClientIp(request: Request, behindFrontDoor: boolean): string | null {
  const candidate = behindFrontDoor ? request.header('x-azure-clientip') : request.ip;
  if (!candidate) return null;
  const ip = candidate.startsWith('::ffff:') ? candidate.slice(7) : candidate;
  return isIP(ip) ? ip : null;
}
