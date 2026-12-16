import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AnyAuthenticatedUser } from '../authorization/access.decorators.js';
import { globalSearchQuerySchema, type GlobalSearchQuery } from './search.schemas.js';
import { SearchService } from './search.service.js';
import { ApiOk } from '../../common/openapi/api-responses.js';
import { globalSearchResponseSchema } from '../../common/openapi/response-schemas.js';

@ApiTags('search')
@ApiBearerAuth()
@Controller('search')
export class SearchController {
  constructor(private readonly search: SearchService) {}

  /**
   * Header quick search. Any signed-in user may call it: each group is searched only with the
   * permission that group's own list route needs, and RLS still filters the rows.
   */
  @Get()
  @AnyAuthenticatedUser()
  @ApiOk(globalSearchResponseSchema)
  find(@Query({ schema: globalSearchQuerySchema }) query: GlobalSearchQuery) {
    return this.search.search(query);
  }
}
