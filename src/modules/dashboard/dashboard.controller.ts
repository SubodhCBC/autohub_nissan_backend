import { Controller, Get, Header, Query, StreamableFile } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { RequirePermissions } from '../authorization/access.decorators.js';
import { Permission } from '../authorization/permissions.js';
import { dashboardQuerySchema, type DashboardQuery } from './dashboard.schemas.js';
import { DashboardService } from './dashboard.service.js';
import { ApiCsv, ApiOk } from '../../common/openapi/api-responses.js';
import { dashboardSummaryResponseSchema } from '../../common/openapi/response-schemas.js';

@ApiTags('dashboard')
@ApiBearerAuth()
@Controller('dashboard')
export class DashboardController {
  constructor(private readonly dashboard: DashboardService) {}

  @Get('summary')
  @RequirePermissions(Permission.OrdersReadAll, Permission.DealersRead)
  @ApiOk(dashboardSummaryResponseSchema)
  summary(@Query({ schema: dashboardQuerySchema }) query: DashboardQuery) {
    return this.dashboard.getSummary(query);
  }

  @Get('export')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(Permission.OrdersReadAll, Permission.DealersRead, Permission.ReportsExport)
  @ApiCsv('Programme overview as CSV')
  async exportCsv(@Query({ schema: dashboardQuerySchema }) query: DashboardQuery): Promise<StreamableFile> {
    const { filename, csv } = await this.dashboard.exportCsv(query);
    return new StreamableFile(Buffer.from(csv, 'utf8'), {
      type: 'text/csv; charset=utf-8',
      disposition: `attachment; filename="${filename}"`,
    });
  }
}
