import { Throttle } from '@nestjs/throttler';

const MINUTE = 60_000;

/** Default budget for every route, per signed-in user (or per IP when anonymous). */
export const DEFAULT_RATE_LIMIT = { ttl: MINUTE, limit: 300 } as const;

/**
 * Credential-handling endpoints: sign-in, MFA, password reset, token refresh.
 * 10 attempts per 15 minutes per client, then blocked for 15 minutes.
 * Works alongside the per-account lockout in AuthService.
 */
export const SensitiveRateLimit = () =>
  Throttle({ default: { limit: 10, ttl: 15 * MINUTE, blockDuration: 15 * MINUTE } });

/** File uploads (CPU, storage and malware-scan cost): 30 per hour per user. */
export const UploadRateLimit = () => Throttle({ default: { limit: 30, ttl: 60 * MINUTE } });

/** Admin batch photo uploads (up to 20 files per batch request): 60 requests per hour. */
export const BatchUploadRateLimit = () => Throttle({ default: { limit: 60, ttl: 60 * MINUTE } });
