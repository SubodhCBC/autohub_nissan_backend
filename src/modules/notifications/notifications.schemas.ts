import { z } from 'zod';
import { cursorPageQuerySchema } from '../../common/http/pagination.js';
import { NotificationType } from '../../generated/prisma/enums.js';

export const notificationIdParamSchema = z.uuid();

export const listNotificationsQuerySchema = cursorPageQuerySchema.extend({
  unreadOnly: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  type: z.enum(NotificationType).optional(),
});

export type ListNotificationsQuery = z.infer<typeof listNotificationsQuerySchema>;
