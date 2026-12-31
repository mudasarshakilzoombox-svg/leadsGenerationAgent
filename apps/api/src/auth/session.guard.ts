import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { APP_CONFIG, type ApiEnv, DomainError, SessionService, SupportAccess } from '@lga/core';
import { assertPlatformAdmin, isPlatformAdmin } from '../admin/platform-admin.js';
import { readCookie, readSessionToken, SUPPORT_COOKIE } from './cookies.js';
import {
  ADMIN_WITHOUT_MFA,
  type AuthedRequest,
  IS_PUBLIC,
  NOT_IN_SUPPORT,
  PLATFORM_ADMIN,
  REQUIRE_RECENT_AUTH,
  REQUIRE_VERIFIED_EMAIL,
  SUPPORT_ALLOWED,
  SUPPORT_WRITABLE,
} from './request-context.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Global guard, default deny: every route needs a valid session unless marked `@Public()`.
 * Also enforces `@RequireVerifiedEmail()` and `@RequireRecentAuth()`, resolves support access, and
 * refuses every change during it that is not marked (ADR-0071).
 */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionService,
    private readonly support: SupportAccess,
    @Inject(APP_CONFIG) private readonly env: ApiEnv,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const has = (key: string) =>
      this.reflector.getAllAndOverride<boolean>(key, [context.getHandler(), context.getClass()]) ??
      false;
    const req = context.switchToHttp().getRequest<AuthedRequest>();

    const token = readSessionToken(req);
    const session = token ? await this.sessions.resolve(token) : null;
    if (session) req.auth = session;

    // Read from the database each time, and only while this sign-in is still a Super Admin on an
    // allowed address with a fresh two-step check. Otherwise the cookie means nothing.
    const supportToken = readCookie(req.headers.cookie, SUPPORT_COOKIE);
    if (session && supportToken && isPlatformAdmin(session, req.ip, this.env)) {
      const support = await this.support.resolve(supportToken, session);
      if (support) req.support = support;
    }
    if (req.support) this.assertAllowedInSupport(req, has);

    if (has(IS_PUBLIC)) return true;
    if (!session) throw new DomainError('UNAUTHENTICATED', 'Sign in to continue.');

    // Before anything else is said about the route: outsiders only ever see a 404.
    if (has(PLATFORM_ADMIN)) assertPlatformAdmin(req, this.env, has(ADMIN_WITHOUT_MFA));

    if (has(REQUIRE_VERIFIED_EMAIL) && !session.user.emailVerifiedAt) {
      throw new DomainError('EMAIL_NOT_VERIFIED', 'Verify your email address to do this.');
    }
    const recentSeconds = this.reflector.getAllAndOverride<number>(REQUIRE_RECENT_AUTH, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (recentSeconds !== undefined) {
      const at = session.reauthenticatedAt?.getTime() ?? 0;
      if (Date.now() - at > recentSeconds * 1000) {
        throw new DomainError('REAUTH_REQUIRED', 'Confirm your password to continue.');
      }
    }
    return true;
  }

  private assertAllowedInSupport(req: AuthedRequest, has: (key: string) => boolean): void {
    if (has(PLATFORM_ADMIN) || has(SUPPORT_ALLOWED)) return;
    if (SAFE_METHODS.has(req.method) && !has(NOT_IN_SUPPORT)) return;
    if (!has(SUPPORT_WRITABLE))
      throw new DomainError('PERMISSION_DENIED', 'This is not available in support view.');
    if (!req.support?.writeUntil)
      throw new DomainError('PERMISSION_DENIED', 'Support view is read-only. Turn on write mode.');
  }
}
