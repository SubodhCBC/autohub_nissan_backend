import { ConflictException, HttpException, NotFoundException } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';

/** A unique constraint was violated (e.g. an email that is already registered). */
export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/** A foreign key blocked the change (e.g. deleting a row that others still reference). */
export function isForeignKeyViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2003';
}

/**
 * Maps Prisma errors that describe a CLIENT-visible situation to an HTTP error.
 * Everything else stays a 500 (logged, never echoed).
 *
 *   P2002 unique violation            → 409
 *   P2025 record to update not found  → 404 (with RLS this also covers "not yours")
 *   P2034 serialization failure/deadlock → 409, safe to retry
 *   P2028 interactive transaction timeout/closed → 503, safe to retry
 */
export function httpExceptionForPrismaError(error: unknown): HttpException | null {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return null;
  switch (error.code) {
    case 'P2002':
      return new ConflictException('The resource already exists');
    case 'P2025':
      return new NotFoundException();
    case 'P2034':
      return new ConflictException('The request conflicted with another update. Please retry.');
    case 'P2028':
      return new HttpException('The service is busy. Please retry.', 503);
    default:
      return null;
  }
}
