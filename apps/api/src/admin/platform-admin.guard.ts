import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type ApiEnv, DomainError } from '@lga/core';
import type { AuthedRequest } from '../auth/request-context.js';
import { isPlatformAdmin } from './bull-board.js';

/**
 * Super Admin routes (SA-02, SA-03; ADR-0062). Same placeholder rule as Bull Board until P6.1:
 * a SUPER_ADMIN session from an allow-listed IP, and always denied in staging and production
 * (no MFA yet). Anyone else gets a 404, so the routes are not revealed. Runs after SessionGuard.
 */
@Injectable()
export class PlatformAdminGuard implements CanActivate {
  constructor(@Inject(APP_CONFIG) private readonly env: ApiEnv) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    if (!isPlatformAdmin(req.auth ?? null, req.ip, this.env)) {
      throw new DomainError('NOT_FOUND', 'Not found.');
    }
    return true;
  }
}
