import { z } from 'zod';
import { pageQuerySchema } from '../../common/http/pagination.js';
import { emailSchema } from '../../common/validation/email.js';
import { UserRole, UserStatus } from '../../generated/prisma/enums.js';

export function isDealerRole(role: UserRole): boolean {
  return role === UserRole.DEALER;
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
    message:
      'the DEALER role requires a dealerId; other roles must not have one',
  });

export type CreateUserInput = z.infer<typeof createUserSchema>;

export const updateUserStatusSchema = z.strictObject({
  status: z.enum(['ACTIVE', 'SUSPENDED']),
});

export type UpdateUserStatusInput = z.infer<typeof updateUserStatusSchema>;

/**
 * Admin edit of a user. Email is the sign-in identity and is not editable here. Whether role and
 * dealer fit together is checked against the stored account (a field left out keeps its value).
 */
export const updateUserSchema = z
  .strictObject({
    fullName: z.string().trim().min(1).max(120).optional(),
    role: z.enum(UserRole).optional(),
    dealerId: z.uuid().nullable().optional(),
  })
  .refine(
    (input) => Object.values(input).some((value) => value !== undefined),
    {
      message: 'Provide at least one field to update',
    },
  );

export type UpdateUserInput = z.infer<typeof updateUserSchema>;

export const userIdParamSchema = z.uuid();

/** Cursor page plus optional filters for GET /users. RLS still decides which rows exist. */
export const listUsersQuerySchema = pageQuerySchema.extend({
  /** Name or email. */
  search: z.string().trim().min(1).max(120).optional(),
  role: z.enum(UserRole).optional(),
  status: z.enum(UserStatus).optional(),
  dealerId: z.uuid().optional(),
});

export type ListUsersQuery = z.infer<typeof listUsersQuerySchema>;

/** GET /users/roles: the GET /users filters except role. They narrow the counts only. */
export const userRoleCountsQuerySchema = z.strictObject({
  search: z.string().trim().min(1).max(120).optional(),
  status: z.enum(UserStatus).optional(),
  dealerId: z.uuid().optional(),
});

export type UserRoleCountsQuery = z.infer<typeof userRoleCountsQuerySchema>;
