import { ConflictException, NotFoundException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { Prisma } from '../generated/prisma/client.js';
import { httpExceptionForPrismaError, isUniqueViolation } from './prisma-errors.js';

const prismaError = (code: string) =>
  new Prisma.PrismaClientKnownRequestError('database detail that must not leak', { code, clientVersion: 'test' });

describe('Prisma error mapping', () => {
  it.each([
    ['P2002', ConflictException, 409],
    ['P2025', NotFoundException, 404],
    ['P2034', ConflictException, 409],
  ])('maps %s to %i', (code, type, status) => {
    const mapped = httpExceptionForPrismaError(prismaError(code));
    expect(mapped).toBeInstanceOf(type);
    expect(mapped?.getStatus()).toBe(status);
    expect(JSON.stringify(mapped?.getResponse())).not.toMatch(/database detail/);
  });

  it('maps a transaction timeout to a retryable 503', () => {
    expect(httpExceptionForPrismaError(prismaError('P2028'))?.getStatus()).toBe(503);
  });

  it('leaves unknown errors as 500s', () => {
    expect(httpExceptionForPrismaError(prismaError('P1001'))).toBeNull();
    expect(httpExceptionForPrismaError(new Error('boom'))).toBeNull();
  });

  it('recognises unique violations', () => {
    expect(isUniqueViolation(prismaError('P2002'))).toBe(true);
    expect(isUniqueViolation(prismaError('P2025'))).toBe(false);
  });
});
