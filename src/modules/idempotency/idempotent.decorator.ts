import { UseInterceptors } from '@nestjs/common';
import { IdempotencyInterceptor } from './idempotency.interceptor.js';

/**
 * Accepts an `Idempotency-Key` header: a retry with the same key and body replays the first
 * response instead of running again. Use on POST routes a double click or a network retry must
 * not repeat (Buy Now, registration, batch imports).
 */
export const Idempotent = () => UseInterceptors(IdempotencyInterceptor);
