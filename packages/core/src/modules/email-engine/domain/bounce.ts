// Bounce classification (PRD SND-06, 07 §7, ADR-0062). Pure. Only this deterministic code
// decides that an address bounced: the reply classifier never applies a bounce (15 §6).

export type BounceKind = 'HARD' | 'SOFT' | 'IGNORE';

/**
 * A DSN recipient block (RFC 3464 `Action` + RFC 3463 `Status`) as a bounce kind:
 * - `failed` with a 5.x.x status → HARD (the address is undeliverable);
 * - `failed` with 4.x.x, or a 4.x.x status without an action → SOFT (retried once, SND-06 AC1);
 * - `delayed`, `delivered`, `relayed`, `expanded` → IGNORE (not a bounce);
 * - anything unparseable → SOFT, so a malformed report never suppresses by itself.
 */
export function classifyDsnStatus(status: string | null, action: string | null): BounceKind {
  const a = action?.trim().toLowerCase() ?? null;
  if (a && a !== 'failed') return 'IGNORE';
  const m = /^([245])\.\d{1,3}\.\d{1,3}$/.exec(status?.trim() ?? '');
  if (!m) return 'SOFT';
  if (m[1] === '5') return 'HARD';
  if (m[1] === '4') return 'SOFT';
  // 2.x.x is success: a "failed" action with it is contradictory; treat it as no bounce.
  return 'IGNORE';
}
