import { Catch, HttpException, HttpStatus, Logger, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';
import { STATUS_CODES } from 'node:http';
import { httpExceptionForPrismaError } from '../../database/prisma-errors.js';
import { RequestContext } from '../context/request-context.js';

export interface ErrorResponseBody {
  statusCode: number;
  error: string;
  message: string | string[];
  requestId: string | null;
  /** Only from RowErrorsException: the rows that failed and why (e.g. a vehicle list commit). */
  rows?: readonly RowErrors[];
}

export interface RowErrors {
  readonly line: number;
  readonly errors: readonly { readonly field: string | null; readonly message: string }[];
}

/** 422 with the standard body plus `rows`: per-row problems the client puts back on its table. */
export class RowErrorsException extends HttpException {
  constructor(
    message: string,
    readonly rows: readonly RowErrors[],
  ) {
    super({ message }, HttpStatus.UNPROCESSABLE_ENTITY);
  }
}

/**
 * One error shape for the whole API: `{ statusCode, error, message, requestId }`.
 *
 * Expected errors (HttpException: validation, 401, 403, 429, ...) pass their
 * message through. Known Prisma conditions (not found, conflict, retryable
 * transaction failures) become 404/409/503 with a generic message. Anything else is logged with its stack and answered with a
 * generic 500 — stack traces, SQL and driver messages never reach the client.
 * The `requestId` lets support find the server-side log line.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(thrown: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    if (response.headersSent) return;
    const requestId = RequestContext.current()?.requestId ?? null;

    const mapped = httpExceptionForPrismaError(thrown);
    if (mapped) {
      this.logger.warn(`[${requestId}] Database error mapped to ${mapped.getStatus()}: ${(thrown as { code?: string }).code}`);
    }
    const exception = mapped ?? thrown;

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      const details = typeof body === 'object' && body !== null ? (body as { message?: unknown; error?: unknown }) : {};
      const message =
        typeof body === 'string'
          ? body
          : typeof details.message === 'string' || Array.isArray(details.message)
            ? (details.message as string | string[])
            : exception.message;

      if (status >= 500) this.logger.error(`[${requestId}] ${exception.message}`, exception.stack);
      const errorBody = this.body(status, message, requestId);
      response
        .status(status)
        .json(exception instanceof RowErrorsException ? { ...errorBody, rows: exception.rows } : errorBody);
      return;
    }

    this.logger.error(
      `[${requestId}] Unhandled error: ${exception instanceof Error ? exception.message : String(exception)}`,
      exception instanceof Error ? exception.stack : undefined,
    );
    response
      .status(HttpStatus.INTERNAL_SERVER_ERROR)
      .json(this.body(HttpStatus.INTERNAL_SERVER_ERROR, 'An unexpected error occurred', requestId));
  }

  private body(statusCode: number, message: string | string[], requestId: string | null): ErrorResponseBody {
    return { statusCode, error: STATUS_CODES[statusCode] ?? 'Error', message, requestId };
  }
}
