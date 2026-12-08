import { Module } from '@nestjs/common';
import { CryptoModule } from '../../common/crypto/crypto.module.js';
import { SessionsService } from './sessions.service.js';

@Module({
  imports: [CryptoModule],
  providers: [SessionsService],
  exports: [SessionsService],
})
export class SessionsModule {}
