import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import {
  AnyAuthenticatedUser,
  RequirePermissions,
} from '../authorization/access.decorators.js';
import { Permission } from '../authorization/permissions.js';
import {
  createUserSchema,
  listUsersQuerySchema,
  type ListUsersQuery,
  updateUserSchema,
  updateUserStatusSchema,
  userIdParamSchema,
  userRoleCountsQuerySchema,
  type CreateUserInput,
  type UpdateUserInput,
  type UpdateUserStatusInput,
  type UserRoleCountsQuery,
} from './users.schemas.js';
import { UsersService } from './users.service.js';
import { ApiCreated, ApiOk } from '../../common/openapi/api-responses.js';
import {
  currentUserResponseSchema,
  pageOf,
  userDetailResponseSchema,
  userResponseSchema,
  userRoleCountsResponseSchema,
} from '../../common/openapi/response-schemas.js';

@ApiTags('users')
@ApiBearerAuth()
@Controller('users')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get('me')
  @AnyAuthenticatedUser()
  @ApiOk(currentUserResponseSchema)
  me() {
    return this.users.me();
  }

  @Get()
  @RequirePermissions(Permission.UsersRead)
  @ApiOk(pageOf(userResponseSchema))
  list(@Query({ schema: listUsersQuerySchema }) query: ListUsersQuery) {
    return this.users.list(query);
  }

  /** Every role with its user count, in display order, for the role filter. Declared before `:id`. */
  @Get('roles')
  @RequirePermissions(Permission.UsersRead)
  @ApiOk(userRoleCountsResponseSchema)
  roles(
    @Query({ schema: userRoleCountsQuerySchema }) query: UserRoleCountsQuery,
  ) {
    return this.users.roleCounts(query);
  }

  @Get(':id')
  @RequirePermissions(Permission.UsersRead)
  @ApiOk(userDetailResponseSchema)
  findOne(@Param('id', { schema: userIdParamSchema }) id: string) {
    return this.users.findOne(id);
  }

  @Post()
  @RequirePermissions(Permission.UsersManage)
  @ApiCreated(userResponseSchema)
  create(@Body({ schema: createUserSchema }) body: CreateUserInput) {
    return this.users.create(body);
  }

  /** Name, role and dealership. Email (the sign-in identity) is not editable. */
  @Patch(':id')
  @RequirePermissions(Permission.UsersManage)
  @ApiOk(userResponseSchema)
  update(
    @Param('id', { schema: userIdParamSchema }) id: string,
    @Body({ schema: updateUserSchema }) body: UpdateUserInput,
  ) {
    return this.users.update(id, body);
  }

  /** Only accounts with no purchases, uploaded files or saved photos; otherwise 409 (suspend instead). */
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions(Permission.UsersManage)
  remove(
    @Param('id', { schema: userIdParamSchema }) id: string,
  ): Promise<void> {
    return this.users.remove(id);
  }

  @Patch(':id/status')
  @RequirePermissions(Permission.UsersManage)
  @ApiOk(userResponseSchema)
  updateStatus(
    @Param('id', { schema: userIdParamSchema }) id: string,
    @Body({ schema: updateUserStatusSchema }) body: UpdateUserStatusInput,
  ) {
    return this.users.updateStatus(id, body);
  }
}
