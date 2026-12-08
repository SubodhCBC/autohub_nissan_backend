import { z } from 'zod';
import { cursorPageQuerySchema } from '../../common/http/pagination.js';
import { emailSchema } from '../../common/validation/email.js';
import { UserRole, UserStatus } from '../../generated/prisma/enums.js';

const DEALER_ROLES: ReadonlySet<UserRole> = new Set([
  UserRole.DEALER_APPLICANT,
  UserRole.DEALER_USER,
  UserRole.DEALER_ADMIN,
]);

export function isDealerRole(role: UserRole): boolean {
  return DEALER_ROLES.has(role);
}

export const createUserSchema = z
  .strictObject({
    email: emailSchema,
    fullName: z.string().trim().min(1).max(120),
    role: z.enum(UserRole),
    dealerId: z.uuid().nullable().default(null),
  })
  .refine((input) => isDealerRole(input.role) === (input.dealerId !== null), {
    path: ['dealerId'],
    message: 'dealer roles require a dealerId; platform roles must not have one',
  });

export type CreateUserInput = z.infer<typeof createUserSchema>;

export const updateUserStatusSchema = z.strictObject({
  status: z.enum(['ACTIVE', 'SUSPENDED']),
});

export type UpdateUserStatusInput = z.infer<typeof updateUserStatusSchema>;

export const userIdParamSchema = z.uuid();

/** Cursor page plus optional filters for GET /users. RLS still decides which rows exist. */
export const listUsersQuerySchema = cursorPageQuerySchema.extend({
  role: z.enum(UserRole).optional(),
  status: z.enum(UserStatus).optional(),
  dealerId: z.uuid().optional(),
});

export type ListUsersQuery = z.infer<typeof listUsersQuerySchema>;
