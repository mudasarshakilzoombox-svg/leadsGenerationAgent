import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { DomainError } from '../../errors/domain-error.js';
import { isPlanKey, PLANS, type PlanLimits } from '../../platform/billing/plans.js';

/** Plan limits that are a simple count of rows (PRD §8.3). */
export type CountedLimit = Extract<
  keyof PlanLimits,
  'businessProfiles' | 'mailboxes' | 'contactsStored'
>;

const LABELS: Record<CountedLimit, string> = {
  businessProfiles: 'business profiles',
  mailboxes: 'mailboxes',
  contactsStored: 'stored contacts',
};

/**
 * Plan limit lookups (10-billing §4): the plan catalog value, or a Super Admin OVERRIDE
 * entitlement (null value = unlimited). Seats keep their own policy (extra seats are bought).
 */
@Injectable()
export class PlanLimitPolicy {
  constructor(private readonly prisma: PrismaService) {}

  async limitFor(workspaceId: string, key: CountedLimit): Promise<number> {
    const workspace = await this.prisma.workspace.findUniqueOrThrow({
      where: { id: workspaceId },
      select: {
        planKey: true,
        subscription: { select: { extraMailboxes: true } },
        entitlements: {
          where: {
            key,
            source: 'OVERRIDE',
            OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
          },
          select: { value: true },
        },
      },
    });
    const override = workspace.entitlements[0];
    if (override) return override.value === null ? Number.MAX_SAFE_INTEGER : Number(override.value);
    const included = isPlanKey(workspace.planKey) ? PLANS[workspace.planKey].limits[key] : 0;
    // Extra mailboxes are bought with the plan (BIL-02).
    return included + (key === 'mailboxes' ? (workspace.subscription?.extraMailboxes ?? 0) : 0);
  }

  /** Throws QUOTA_EXCEEDED with the limit object the UI's LimitReachedPanel shows. */
  assertWithin(key: CountedLimit, used: number, limit: number, hint: string): void {
    if (used >= limit) {
      throw new DomainError(
        'QUOTA_EXCEEDED',
        `Your plan includes ${limit} ${LABELS[key]}. ${hint}`,
        { extensions: { limit: { key, used, limit } } },
      );
    }
  }
}

/** Advisory lock key for count-based limits, so concurrent creates cannot both take the last slot. */
export function limitLockKey(workspaceId: string, key: CountedLimit): string {
  return `limit:${key}:${workspaceId}`;
}
