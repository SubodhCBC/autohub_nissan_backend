import { Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AnyAuthenticatedUser } from '../authorization/access.decorators.js';
import {
  listNotificationsQuerySchema,
  notificationIdParamSchema,
  type ListNotificationsQuery,
} from './notifications.schemas.js';
import { NotificationsService } from './notifications.service.js';
import { ApiOk } from '../../common/openapi/api-responses.js';
import {
  markAllNotificationsReadResponseSchema,
  markNotificationReadResponseSchema,
  notificationPageResponseSchema,
} from '../../common/openapi/response-schemas.js';

@ApiTags('notifications')
@ApiBearerAuth()
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  @AnyAuthenticatedUser()
  @ApiOk(notificationPageResponseSchema)
  list(@Query({ schema: listNotificationsQuerySchema }) query: ListNotificationsQuery) {
    return this.notifications.list(query);
  }

  @Post('read-all')
  @HttpCode(HttpStatus.OK)
  @AnyAuthenticatedUser()
  @ApiOk(markAllNotificationsReadResponseSchema)
  markAllRead() {
    return this.notifications.markAllRead();
  }

  @Post(':id/read')
  @HttpCode(HttpStatus.OK)
  @AnyAuthenticatedUser()
  @ApiOk(markNotificationReadResponseSchema)
  markRead(@Param('id', { schema: notificationIdParamSchema }) id: string) {
    return this.notifications.markRead(id);
  }
}
