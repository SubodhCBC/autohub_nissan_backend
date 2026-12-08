import { Module } from '@nestjs/common';
import { CryptoModule } from '../../common/crypto/crypto.module.js';
import { AppConfig } from '../../config/app-config.js';
import { MailOutboxWorker } from './mail-outbox.worker.js';
import { MailService } from './mail.service.js';
import { createMailTransport, MailTransport } from './mail-transport.js';

@Module({
  imports: [CryptoModule],
  providers: [
    MailService,
    MailOutboxWorker,
    { provide: MailTransport, inject: [AppConfig], useFactory: createMailTransport },
  ],
  exports: [MailService, MailOutboxWorker],
})
export class MailModule {}
