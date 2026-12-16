import { EmailClient } from '@azure/communication-email';
import { Logger } from '@nestjs/common';
import { createAzureCredential } from '../../common/azure/azure-credential.js';
import type { AppConfig } from '../../config/app-config.js';

export interface MailMessage {
  readonly to: string;
  readonly cc?: readonly string[];
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
}

/** Delivers one message. Called only by MailOutboxWorker, never on a request path. */
export abstract class MailTransport {
  abstract send(message: MailMessage): Promise<void>;
}

/** Thrown for a delivery failure. The message never contains recipient or content. */
export class MailDeliveryError extends Error {
  override readonly name = 'MailDeliveryError';
}

/**
 * Development only: prints the message (including one-time codes) to the console.
 * The environment schema refuses this transport in production.
 */
export class LogMailTransport extends MailTransport {
  private readonly logger = new Logger('DevMail');

  constructor(private readonly from: string) {
    super();
  }

  async send(message: MailMessage): Promise<void> {
    const cc = message.cc?.length ? ` cc=${message.cc.join(',')}` : '';
    this.logger.warn(
      `[DEV MAIL — not sent] from=${this.from} to=${message.to}${cc} subject="${message.subject}"\n${message.text}`,
    );
  }
}

/** Upper bound for one send, including ACS's long-running-operation polling. */
const ACS_SEND_TIMEOUT_MS = 60_000;

/**
 * Azure Communication Services Email, authenticated with the Container App's
 * managed identity (no connection string or access key exists anywhere).
 * Engagement tracking is disabled: no tracking pixels or rewritten links.
 */
export class AcsMailTransport extends MailTransport {
  private readonly client: EmailClient;

  constructor(private readonly config: AppConfig) {
    super();
    const endpoint = config.mail.acsEndpoint;
    if (!endpoint) throw new Error('ACS_ENDPOINT is required for MAIL_TRANSPORT=acs'); // unreachable: the env schema requires it
    this.client = new EmailClient(endpoint, createAzureCredential(config));
  }

  async send(message: MailMessage): Promise<void> {
    const abortSignal = AbortSignal.timeout(ACS_SEND_TIMEOUT_MS);
    const poller = await this.client.beginSend(
      {
        senderAddress: this.config.mail.from,
        content: {
          subject: message.subject,
          plainText: message.text,
          ...(message.html ? { html: message.html } : {}),
        },
        recipients: {
          to: [{ address: message.to }],
          ...(message.cc?.length ? { cc: message.cc.map((address) => ({ address })) } : {}),
        },
        disableUserEngagementTracking: true,
      },
      { abortSignal },
    );
    const result = await poller.pollUntilDone({ abortSignal });
    if (result.status !== 'Succeeded') throw new MailDeliveryError(`ACS send finished with status ${result.status}`);
  }
}

export function createMailTransport(config: AppConfig): MailTransport {
  switch (config.mail.transport) {
    case 'acs':
      return new AcsMailTransport(config);
    case 'log':
      return new LogMailTransport(config.mail.from);
  }
}
