/**
 * Credit spend order (PRD BIL-03 AC2, 10-billing §5.2, ADR-0018): included credits (TRIAL, PLAN)
 * first, then purchased and adjusted credits (PACK, ADJUSTMENT). Within each group the grant that
 * expires soonest goes first, then the oldest. Pure: no I/O.
 */

export type GrantSource = 'TRIAL' | 'PLAN' | 'PACK' | 'ADJUSTMENT';

export interface SpendableGrant {
  id: string;
  source: GrantSource;
  remainingMillicredits: bigint;
  expiresAt: Date;
  createdAt: Date;
}

export interface GrantDebit {
  grantId: string;
  millicredits: bigint;
}

const GROUP: Record<GrantSource, number> = { TRIAL: 0, PLAN: 0, PACK: 1, ADJUSTMENT: 1 };

export function orderGrants<T extends SpendableGrant>(grants: readonly T[]): T[] {
  return [...grants].sort(
    (a, b) =>
      GROUP[a.source] - GROUP[b.source] ||
      a.expiresAt.getTime() - b.expiresAt.getTime() ||
      a.createdAt.getTime() - b.createdAt.getTime() ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/**
 * Takes `need` millicredits from the grants in spend order. Expired or empty grants are skipped.
 * Whatever cannot be covered is the shortfall (absorbed by the platform, never a negative balance).
 */
export function allocate(
  grants: readonly SpendableGrant[],
  need: bigint,
  now: Date = new Date(),
): { debits: GrantDebit[]; shortfall: bigint } {
  if (need < 0n) throw new Error('Cannot allocate a negative amount');
  const debits: GrantDebit[] = [];
  let left = need;
  for (const grant of orderGrants(grants)) {
    if (left === 0n) break;
    if (grant.remainingMillicredits <= 0n || grant.expiresAt.getTime() <= now.getTime()) continue;
    const take = grant.remainingMillicredits < left ? grant.remainingMillicredits : left;
    debits.push({ grantId: grant.id, millicredits: take });
    left -= take;
  }
  return { debits, shortfall: left };
}
