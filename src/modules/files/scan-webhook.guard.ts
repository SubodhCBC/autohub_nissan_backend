import { Injectable, UnauthorizedException, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { AppConfig } from '../../config/app-config.js';

/** Header Event Grid sends with each delivery (configured as a secret delivery property). */
export const SCAN_WEBHOOK_SECRET_HEADER = 'x-autohub-scan-secret';

/**
 * Authenticates Event Grid deliveries with a shared secret.
 * Without a configured secret (local development) the endpoint is closed.
 */
@Injectable()
export class ScanWebhookGuard implements CanActivate {
  private readonly expected: Buffer | null;

  constructor(config: AppConfig) {
    const secret = config.storage.scanWebhookSecret;
    this.expected = secret ? digest(secret) : null;
  }

  canActivate(context: ExecutionContext): boolean {
    const presented = context.switchToHttp().getRequest<Request>().header(SCAN_WEBHOOK_SECRET_HEADER);
    // Compare fixed-length digests so neither the length nor the content leaks through timing.
    if (!this.expected || !presented || !timingSafeEqual(digest(presented), this.expected)) {
      throw new UnauthorizedException('Invalid webhook credentials');
    }
    return true;
  }
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}
