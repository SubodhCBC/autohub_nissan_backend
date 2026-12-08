import { Body, Controller, Get, HttpCode, HttpStatus, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AnyAuthenticatedUser, RequirePermissions } from '../authorization/access.decorators.js';
import { Permission } from '../authorization/permissions.js';
import {
  createUserSchema,
  listUsersQuerySchema,
  type ListUsersQuery,
  updateUserStatusSchema,
  userIdParamSchema,
  type CreateUserInput,
  type UpdateUserStatusInput,
} from './users.schemas.js';
import { UsersService } from './users.service.js';

@ApiTags('users')
@ApiBearerAuth()
@Controller('users')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get('me')
  @AnyAuthenticatedUser()
  me() {
    return this.users.me();
  }

  @Get()
  @RequirePermissions(Permission.UsersRead)
  list(@Query({ schema: listUsersQuerySchema }) query: ListUsersQuery) {
    return this.users.list(query);
  }

  @Post()
  @RequirePermissions(Permission.UsersManage)
  create(@Body({ schema: createUserSchema }) body: CreateUserInput) {
    return this.users.create(body);
  }

  @Patch(':id/status')
  @RequirePermissions(Permission.UsersManage)
  updateStatus(
    @Param('id', { schema: userIdParamSchema }) id: string,
    @Body({ schema: updateUserStatusSchema }) body: UpdateUserStatusInput,
  ) {
    return this.users.updateStatus(id, body);
  }

  /** For a user who lost their authenticator and recovery codes. */
  @Post(':id/mfa/reset')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(Permission.UsersManage)
  resetMfa(@Param('id', { schema: userIdParamSchema }) id: string) {
    return this.users.resetMfa(id);
  }
}
