import { z } from 'zod';

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Validated and normalised (trimmed, lower-cased) email address. */
export const emailSchema = z.string().trim().max(254).pipe(z.email()).transform(normalizeEmail);
