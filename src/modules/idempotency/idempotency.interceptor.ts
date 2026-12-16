import {
  BadRequestException,
  HttpStatus,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants.js';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { from, mergeMap, of, catchError, throwError, type Observable } from 'rxjs';
import { RequestContext } from '../../common/context/request-context.js';
import {
  IDEMPOTENCY_KEY_PATTERN,
  IdempotencyService,
  PUBLIC_OWNER,
  hashRequestBody,
} from './idempotency.service.js';

export const IDEMPOTENCY_HEADER = 'idempotency-key';
export const IDEMPOTENT_REPLAYED_HEADER = 'Idempotent-Replayed';

/**
 * For routes marked @Idempotent(): with an `Idempotency-Key` header, the first response is stored
 * and a retry with the same key and body gets that response again (with `Idempotent-Replayed: true`)
 * instead of running twice. A failed request frees its key. Without the header, nothing changes.
 *
 * The key is stored in its own transaction, not the route's: if the server dies between the two,
 * the key stays IN_PROGRESS for two minutes (retries get 409) and is then taken over. The routes
 * themselves stay safe meanwhile (Buy Now locks the vehicle; chassis and dealer codes are unique).
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    private readonly idempotency: IdempotencyService,
    private readonly reflector: Reflector,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    const header = request.headers[IDEMPOTENCY_HEADER];
    if (header === undefined) return next.handle();

    const key = Array.isArray(header) ? header[0] : header;
    if (!key || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
      throw new BadRequestException('Idempotency-Key must be 8–128 characters: letters, digits, _ . : -');
    }
    const scope = `${request.method} ${request.route?.path ?? request.path}`.slice(0, 80);
    const owner = RequestContext.principal()?.userId ?? PUBLIC_OWNER;
    const status =
      this.reflector.get<number | undefined>(HTTP_CODE_METADATA, context.getHandler()) ??
      (request.method === 'POST' ? HttpStatus.CREATED : HttpStatus.OK);

    return from(this.idempotency.begin(scope, owner, key, hashRequestBody(request.body))).pipe(
      mergeMap((start) => {
        if (start.kind === 'replay') {
          response.status(start.status);
          response.setHeader(IDEMPOTENT_REPLAYED_HEADER, 'true');
          return of(start.body);
        }
        return next.handle().pipe(
          mergeMap((body) => from(this.idempotency.complete(owner, start.id, status, body).then(() => body))),
          catchError((error: unknown) =>
            from(this.idempotency.release(owner, start.id).catch(() => undefined)).pipe(
              mergeMap(() => throwError(() => error)),
            ),
          ),
        );
      }),
    );
  }
}
