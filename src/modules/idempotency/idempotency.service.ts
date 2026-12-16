import { ConflictException, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { FieldEncryption } from '../../common/crypto/field-encryption.service.js';
import { DatabaseService, type Tx } from '../../database/database.service.js';
import { isUniqueViolation } from '../../database/prisma-errors.js';

/** How long a key (and its stored response) is honoured. */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000;
/** An IN_PROGRESS key older than this belongs to a request that died; a retry may take it over. */
export const IDEMPOTENCY_STALE_MS = 2 * 60_000;
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;
/** `owner` for routes without a signed-in user (dealer registration). */
export const PUBLIC_OWNER = 'public';

export type IdempotencyStart =
  | { readonly kind: 'new'; readonly id: string }
  | { readonly kind: 'replay'; readonly status: number; readonly body: unknown };

const aad = (id: string) => `idempotency_keys:${id}`;

export function hashRequestBody(body: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(body ?? null))
    .digest('hex');
}

/**
 * Storage for `Idempotency-Key`. Signed-in callers' keys are read and written as the caller (RLS:
 * own keys only); the public registration route uses the SYSTEM scope, as other pre-auth flows do.
 */
@Injectable()
export class IdempotencyService {
  constructor(
    private readonly db: DatabaseService,
    private readonly encryption: FieldEncryption,
  ) {}

  /** Claims the key for a new request, or returns the stored response of the first one. */
  async begin(scope: string, owner: string, key: string, requestHash: string): Promise<IdempotencyStart> {
    return this.run(owner, async (tx) => {
      const now = new Date();
      const existing = await tx.idempotencyKey.findUnique({
        where: { scope_owner_key: { scope, owner, key } },
      });
      if (existing) {
        const stale =
          existing.expiresAt <= now ||
          (existing.state === 'IN_PROGRESS' && now.getTime() - existing.createdAt.getTime() > IDEMPOTENCY_STALE_MS);
        if (!stale) {
          if (existing.requestHash !== requestHash) {
            throw new UnprocessableEntityException('This Idempotency-Key was already used with a different request body');
          }
          if (existing.state === 'IN_PROGRESS') {
            throw new ConflictException('A request with this Idempotency-Key is still being processed. Retry shortly.');
          }
          const body: unknown = JSON.parse(this.encryption.decrypt(existing.responseCiphertext!, aad(existing.id)));
          return { kind: 'replay', status: existing.responseStatus!, body };
        }
        await tx.idempotencyKey.delete({ where: { id: existing.id } });
      }
      try {
        const created = await tx.idempotencyKey.create({
          data: {
            scope,
            owner,
            key,
            requestHash,
            state: 'IN_PROGRESS',
            expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
          },
          select: { id: true },
        });
        return { kind: 'new', id: created.id };
      } catch (error) {
        // Another request with the same key claimed it between our read and insert.
        if (isUniqueViolation(error)) {
          throw new ConflictException('A request with this Idempotency-Key is still being processed. Retry shortly.');
        }
        throw error;
      }
    });
  }

  async complete(owner: string, id: string, status: number, body: unknown): Promise<void> {
    await this.run(owner, (tx) =>
      tx.idempotencyKey.update({
        where: { id },
        data: {
          state: 'COMPLETED',
          responseStatus: status,
          responseCiphertext: this.encryption.encrypt(JSON.stringify(body ?? null), aad(id)),
          completedAt: new Date(),
        },
        select: { id: true },
      }),
    );
  }

  /** The request failed: free the key so the client can retry with it. */
  async release(owner: string, id: string): Promise<void> {
    await this.run(owner, (tx) => tx.idempotencyKey.deleteMany({ where: { id } }));
  }

  private run<T>(owner: string, work: (tx: Tx) => Promise<T>): Promise<T> {
    return owner === PUBLIC_OWNER ? this.db.asSystem(work) : this.db.asCurrentUser(work);
  }
}
