import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { FieldEncryption } from '../../common/crypto/field-encryption.service.js';
import type { Tx } from '../../database/database.service.js';
import type { MailMessage } from './mail-transport.js';

export type { MailMessage } from './mail-transport.js';

/** Associated data that binds an outbox ciphertext to its row. */
export const outboxAad = (id: string) => `mail_outbox:${id}`;

/**
 * Outbound email through a transactional outbox.
 *
 * `enqueue` writes the message inside the caller's transaction, so:
 *  - a message is sent if and only if the business change commits;
 *  - a request never waits on the mail provider, so response time does not
 *    reveal whether an account exists (forgot-password), and a provider outage
 *    never turns a committed change into a 500 (user invitations);
 *  - delivery is retried with backoff by MailOutboxWorker.
 *
 * The stored payload is encrypted (it may contain a one-time code).
 */
@Injectable()
export class MailService {
  constructor(private readonly encryption: FieldEncryption) {}

  async enqueue(tx: Tx, message: MailMessage): Promise<void> {
    await this.enqueueMany(tx, [message]);
  }

  /**
   * Queues several messages with ONE insert, so a fan-out (e.g. an alert to every administrator)
   * costs one database round trip however many recipients there are.
   */
  async enqueueMany(tx: Tx, messages: readonly MailMessage[]): Promise<void> {
    if (messages.length === 0) return;
    const data = messages.map((message) => {
      const id = randomUUID();
      const payload = JSON.stringify({
        to: message.to,
        ...(message.cc?.length ? { cc: [...message.cc] } : {}),
        subject: message.subject,
        text: message.text,
        ...(message.html ? { html: message.html } : {}),
      });
      return { id, payloadCiphertext: this.encryption.encrypt(payload, outboxAad(id)) };
    });
    // createMany = INSERT without RETURNING: writers may enqueue but, by RLS
    // design, only the SYSTEM-scoped worker can read the outbox back.
    await tx.mailOutbox.createMany({ data });
  }
}
