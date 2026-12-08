import { Module } from '@nestjs/common';
import { FieldEncryption } from './field-encryption.service.js';
import { TokenHasher } from './token-hasher.service.js';

@Module({
  providers: [TokenHasher, FieldEncryption],
  exports: [TokenHasher, FieldEncryption],
})
export class CryptoModule {}
