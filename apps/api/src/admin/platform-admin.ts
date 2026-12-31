import { type ApiEnv, DomainError, platformAdminDecision } from '@lga/core';
import type { AuthedRequest } from '../auth/request-context.js';

type Session = Parameters<typeof platformAdminDecision>[0];
type AdminEnv = Pick<ApiEnv, 'ADMIN_IP_ALLOWLIST'>;

/** Super Admin, allowed address and a two-step check from the last 12 hours. */
export const isPlatformAdmin = (session: Session, ip: string | undefined, env: AdminEnv): boolean =>
  platformAdminDecision(session, ip, env.ADMIN_IP_ALLOWLIST) === 'ALLOWED';

/**
 * The console's rule for a request (ADR-0071), in every environment. Anyone else gets a 404, so
 * the routes are not revealed; a Super Admin on an allowed address is asked for a code.
 */
export function assertPlatformAdmin(req: AuthedRequest, env: AdminEnv, withoutMfa: boolean): void {
  const decision = platformAdminDecision(req.auth, req.ip, env.ADMIN_IP_ALLOWLIST);
  if (decision === 'DENIED') throw new DomainError('NOT_FOUND', 'Not found.');
  if (decision === 'MFA_REQUIRED' && !withoutMfa)
    throw new DomainError('MFA_REQUIRED', 'Enter a code from your authenticator app to continue.');
}
