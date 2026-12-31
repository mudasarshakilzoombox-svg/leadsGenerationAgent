import { Injectable } from '@nestjs/common';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import { EntitlementService } from '../../billing/index.js';

type Tx = Pick<TenantTx, '$queryRaw' | '$executeRaw'>;

/**
 * Seat limit (PRD §8.3) on top of EntitlementService: plan seats + bought seats, or a custom
 * limit. Members and pending (unexpired) invitations both count.
 */
@Injectable()
export class SeatPolicy {
  constructor(private readonly entitlements: EntitlementService) {}

  /** Take this first, so concurrent invites cannot both take the last seat. */
  lock(tx: Tx, workspaceId: string): Promise<void> {
    return this.entitlements.lock(tx, workspaceId, 'seats');
  }

  async assertRoom(tx: Tx, workspaceId: string, count: () => Promise<number>): Promise<void> {
    await this.entitlements.assertRoom(
      tx,
      workspaceId,
      'seats',
      count,
      'Upgrade or add a seat to invite more people.',
    );
  }
}
