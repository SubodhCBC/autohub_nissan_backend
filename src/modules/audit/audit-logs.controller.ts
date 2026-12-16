import { Controller, Get, Header, Query, StreamableFile } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { RequirePermissions } from '../authorization/access.decorators.js';
import { Permission } from '../authorization/permissions.js';
import {
  ApprovalTrailService,
  exportApprovalTrailQuerySchema,
  listApprovalTrailQuerySchema,
  type ExportApprovalTrailQuery,
  type ListApprovalTrailQuery,
} from './approval-trail.service.js';
import {
  AuditService,
  exportAuditLogsQuerySchema,
  listAuditLogsQuerySchema,
  type ExportAuditLogsQuery,
  type ListAuditLogsQuery,
  auditCountsQuerySchema,
  type AuditFilterInput,
} from './audit.service.js';
import {
  ApiCsv,
  ApiOk,
} from '../../common/openapi/api-responses.js';
import {
  approvalTrailItemSchema,
  auditCountsResponseSchema,
  auditLogResponseSchema,
  pageOf,
} from '../../common/openapi/response-schemas.js';

@ApiTags('audit')
@ApiBearerAuth()
@Controller('audit-logs')
export class AuditLogsController {
  constructor(
    private readonly audit: AuditService,
    private readonly approvalTrail: ApprovalTrailService,
  ) {}

  /** The dealer approval trail (approvals, returns, stops, suspensions, user restrictions). */
  @Get('approval-trail')
  @RequirePermissions(Permission.AuditReadApprovals)
  @ApiOk(pageOf(approvalTrailItemSchema))
  approvalTrailList(@Query({ schema: listApprovalTrailQuerySchema }) query: ListApprovalTrailQuery) {
    return this.approvalTrail.list(query);
  }

  @Get('approval-trail/export')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(Permission.AuditReadApprovals, Permission.ReportsExport)
  @ApiCsv('The approval trail as CSV (UTF-8 with BOM, formula-injection safe)')
  async approvalTrailExport(
    @Query({ schema: exportApprovalTrailQuerySchema }) query: ExportApprovalTrailQuery,
  ): Promise<StreamableFile> {
    const { filename, csv } = await this.approvalTrail.exportCsv(query);
    return new StreamableFile(Buffer.from(csv, 'utf8'), {
      type: 'text/csv; charset=utf-8',
      disposition: `attachment; filename="${filename}"`,
    });
  }

  /** Rows per category (the category dropdown), over the other filters. */
  @Get('counts')
  @RequirePermissions(Permission.AuditRead)
  @ApiOk(auditCountsResponseSchema)
  counts(@Query({ schema: auditCountsQuerySchema }) query: AuditFilterInput) {
    return this.audit.counts(query);
  }

  @Get()
  @RequirePermissions(Permission.AuditRead)
  @ApiOk(pageOf(auditLogResponseSchema))
  list(@Query({ schema: listAuditLogsQuerySchema }) query: ListAuditLogsQuery) {
    return this.audit.list(query);
  }

  @Get('export')
  @Header('Cache-Control', 'no-store')
  @RequirePermissions(Permission.AuditRead, Permission.ReportsExport)
  @ApiCsv('Audit rows as RFC 4180 CSV (formula-injection safe)')
  async exportCsv(@Query({ schema: exportAuditLogsQuerySchema }) query: ExportAuditLogsQuery): Promise<StreamableFile> {
    const { filename, csv } = await this.audit.exportCsv(query);
    return new StreamableFile(Buffer.from(csv, 'utf8'), {
      type: 'text/csv; charset=utf-8',
      disposition: `attachment; filename="${filename}"`,
    });
  }
}
