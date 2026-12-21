import { Module } from '@nestjs/common';
import { AuditLogsController } from './audit-logs.controller.js';
import { ApprovalTrailService } from './approval-trail.service.js';
import { AuditService } from './audit.service.js';

@Module({
  controllers: [AuditLogsController],
  providers: [AuditService, ApprovalTrailService],
  exports: [AuditService],
})
export class AuditModule {}
