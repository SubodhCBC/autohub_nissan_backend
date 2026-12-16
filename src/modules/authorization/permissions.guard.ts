import { ForbiddenException, Injectable, Logger, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RequestContext } from '../../common/context/request-context.js';
import { AuditAction } from '../audit/audit-actions.js';
import { AuditService } from '../audit/audit.service.js';
import { IS_PUBLIC_KEY } from '../auth/decorators/public.decorator.js';
import { ANY_AUTHENTICATED_KEY, DENIED_MESSAGE_KEY, PERMISSIONS_KEY } from './access.decorators.js';
import { hasPermission, type Permission } from './permissions.js';

/**
 * Global RBAC guard — runs after authentication. Deny by default:
 *   - `@Public()`               → allowed (no user needed)
 *   - `@AnyAuthenticatedUser()` → any signed-in user
 *   - `@RequirePermissions(..)` → the caller's role must grant every permission
 *   - nothing declared          → 403, and an error is logged for the developer
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  private readonly logger = new Logger(PermissionsGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly audit: AuditService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets)) return true;

    const principal = RequestContext.principal();
    if (!principal) {
      // The authentication guard always runs first; reaching here is a wiring bug.
      throw new ForbiddenException();
    }

    if (this.reflector.getAllAndOverride<boolean>(ANY_AUTHENTICATED_KEY, targets)) return true;

    const required = this.reflector.getAllAndOverride<Permission[] | undefined>(PERMISSIONS_KEY, targets);
    if (!required?.length) {
      this.logger.error(
        `Route ${context.getClass().name}.${context.getHandler().name} declares no access rule and was denied. ` +
          'Add @RequirePermissions(), @AnyAuthenticatedUser() or @Public().',
      );
      throw new ForbiddenException();
    }

    const missing = required.filter((permission) => !hasPermission(principal.role, permission));
    if (missing.length > 0) {
      await this.audit.recordStandalone({
        action: AuditAction.AccessDenied,
        outcome: 'DENIED',
        metadata: { route: `${context.getClass().name}.${context.getHandler().name}`, missing },
      });
      throw new ForbiddenException(
        this.reflector.getAllAndOverride<string | undefined>(DENIED_MESSAGE_KEY, targets) ??
          'You do not have permission to perform this action',
      );
    }
    return true;
  }
}
