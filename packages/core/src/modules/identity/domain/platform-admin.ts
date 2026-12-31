import { ipAllowed } from '../../../security/ip-allowlist.js';
import { isMfaFresh } from './totp.js';

export type PlatformAdminDecision = 'ALLOWED' | 'MFA_REQUIRED' | 'DENIED';

/**
 * The one rule for everything a Super Admin can open: the console's API, Bull Board and support
 * access (SECURITY.md §3.1, ADR-0071). Role, then address, then a two-step check from the last 12
 * hours. DENIED is answered with a 404, so outsiders do not learn that the console exists; only a
 * Super Admin on an allowed address is asked for a code. An empty allowlist allows nobody.
 */
export function platformAdminDecision(
  session: { user: { platformRole: string }; mfaVerifiedAt: Date | null } | null | undefined,
  clientIp: string | undefined,
  allowlist: readonly string[],
  now: Date = new Date(),
): PlatformAdminDecision {
  if (session?.user.platformRole !== 'SUPER_ADMIN') return 'DENIED';
  if (!ipAllowed(clientIp, allowlist)) return 'DENIED';
  return isMfaFresh(session.mfaVerifiedAt, now) ? 'ALLOWED' : 'MFA_REQUIRED';
}
