import { Body, Controller, Get, HttpCode, HttpStatus, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/decorators/public.decorator.js';
import { RequirePermissions } from '../authorization/access.decorators.js';
import { Permission } from '../authorization/permissions.js';
import { updateSettingsSchema, type UpdateSettingsInput } from './settings.schemas.js';
import { SettingsService } from './settings.service.js';
import { ApiOk } from '../../common/openapi/api-responses.js';
import {
  adminSettingsResponseSchema,
  publicSettingsResponseSchema,
  settingsForCurrentUserSchema,
} from '../../common/openapi/response-schemas.js';

@ApiTags('settings')
@Controller('settings')
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  @Public()
  @Get('public')
  @ApiOk(publicSettingsResponseSchema)
  getPublic() {
    return this.settings.getPublic();
  }

  @ApiBearerAuth()
  @RequirePermissions(Permission.SettingsRead)
  @Get()
  @ApiOk(settingsForCurrentUserSchema, 'Full settings for AutoHub admins; the dealer-safe view for everyone else')
  getForCurrentUser() {
    return this.settings.getForCurrentUser();
  }

  @ApiBearerAuth()
  @RequirePermissions(Permission.SettingsManage)
  @Patch()
  @ApiOk(adminSettingsResponseSchema)
  update(@Body({ schema: updateSettingsSchema }) body: UpdateSettingsInput) {
    return this.settings.update(body);
  }

  /** Restores every setting except the party email addresses to its default. */
  @ApiBearerAuth()
  @RequirePermissions(Permission.SettingsManage)
  @Post('reset')
  @HttpCode(HttpStatus.OK)
  @ApiOk(adminSettingsResponseSchema)
  reset() {
    return this.settings.resetToDefaults();
  }
}
