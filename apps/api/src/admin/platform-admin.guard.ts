import {
  applyDecorators,
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { APP_CONFIG, type ApiEnv } from '@lga/core';
import { ADMIN_WITHOUT_MFA, type AuthedRequest, PLATFORM_ADMIN } from '../auth/request-context.js';
import { assertPlatformAdmin } from './platform-admin.js';

/**
 * Super Admin routes (SA-01 to SA-06; ADR-0071). SessionGuard already applies the same rule to
 * classes marked `@PlatformAdmin()`; this one makes the routes safe by themselves.
 */
@Injectable()
export class PlatformAdminGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(APP_CONFIG) private readonly env: ApiEnv,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const withoutMfa = this.reflector.getAllAndOverride<boolean>(ADMIN_WITHOUT_MFA, [
      context.getHandler(),
      context.getClass(),
    ]);
    assertPlatformAdmin(
      context.switchToHttp().getRequest<AuthedRequest>(),
      this.env,
      withoutMfa ?? false,
    );
    return true;
  }
}

/** On every controller of the console. */
export const PlatformAdmin = () =>
  applyDecorators(SetMetadata(PLATFORM_ADMIN, true), UseGuards(PlatformAdminGuard));
