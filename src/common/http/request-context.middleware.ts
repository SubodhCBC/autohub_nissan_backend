import { Logger } from '@nestjs/common';
import { trace } from '@opentelemetry/api';
import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import type { AppConfig } from '../../config/app-config.js';
import { RequestContext, type RequestContextStore } from '../context/request-context.js';
import type { ErrorResponseBody } from './all-exceptions.filter.js';
import { resolveClientIp } from './client-ip.js';

/** Container Apps probes call the app directly, not through Front Door. */
const PROBE_PATHS = new Set(['/health', '/ready']);
const REQUEST_ID_PATTERN = /^[\w.-]{8,128}$/;

/**
 * First middleware for every request:
 *  - assigns a request id (validated before it is echoed or logged);
 *  - rejects traffic that bypassed Azure Front Door (when FRONT_DOOR_ID is set);
 *  - in production, rejects requests whose client IP cannot be resolved, rather
 *    than letting them all share one anonymous rate-limit bucket;
 *  - resolves the client IP and opens the AsyncLocalStorage request context;
 *  - marks every response `Cache-Control: no-store` (all API data is private);
 *  - logs one line per request: method, path WITHOUT query string, status, duration.
 */
export function requestContextMiddleware(config: AppConfig) {
  const logger = new Logger('HTTP');
  const frontDoorId = config.http.frontDoorId;

  return (req: Request, res: Response, next: NextFunction): void => {
    const incomingId = req.header('x-request-id');
    const requestId = incomingId && REQUEST_ID_PATTERN.test(incomingId) ? incomingId : randomUUID();
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('Cache-Control', 'no-store');

    const isProbe = PROBE_PATHS.has(req.path);
    if (frontDoorId && !isProbe && req.header('x-azure-fdid') !== frontDoorId) {
      reject(res, 403, 'Forbidden', requestId);
      return;
    }

    const clientIp = resolveClientIp(req, Boolean(frontDoorId));
    if (config.isProduction && !isProbe && !clientIp) {
      logger.warn({ message: 'Rejected request without a resolvable client IP', path: req.path, requestId });
      reject(res, 400, 'Client address could not be determined', requestId);
      return;
    }

    const store: RequestContextStore = {
      requestId,
      clientIp,
      userAgent: req.header('user-agent')?.slice(0, 256) ?? null,
      principal: null,
    };
    trace.getActiveSpan()?.setAttribute('autohub.request_id', requestId);

    const startedAt = performance.now();
    res.on('finish', () => {
      if (PROBE_PATHS.has(req.path)) return;
      const entry = {
        method: req.method,
        path: req.originalUrl.split('?')[0],
        status: res.statusCode,
        durationMs: Math.round(performance.now() - startedAt),
        requestId: store.requestId,
        userId: store.principal?.userId ?? null,
      };
      if (res.statusCode >= 500) logger.error(entry);
      else if (res.statusCode >= 400) logger.warn(entry);
      else logger.log(entry);
    });

    RequestContext.run(store, () => next());
  };
}

/** Same body shape as AllExceptionsFilter (this runs before Nest's exception handling). */
function reject(res: Response, statusCode: number, message: string, requestId: string): void {
  const body: ErrorResponseBody = { statusCode, error: STATUS_CODES[statusCode] ?? 'Error', message, requestId };
  res.status(statusCode).json(body);
}
