import { Injectable } from '@nestjs/common';
import type { BillingTx, WorkspaceBilling, WorkspaceBillingStore } from '../../billing/index.js';

/**
 * Billing's writes to the `workspaces` row, which this module owns (ADR-0069): plan, status and
 * since when it is read-only. Runs in billing's transaction, under its lock.
 */
@Injectable()
export class WorkspaceBillingWriter implements WorkspaceBillingStore {
  async lock(tx: BillingTx, workspaceId: string): Promise<WorkspaceBilling | null> {
    // The same row lock a deletion or restore takes, so the two never overwrite each other.
    await tx.$queryRaw`SELECT 1 FROM workspaces WHERE id = ${workspaceId}::uuid FOR UPDATE`;
    return tx.workspace.findUnique({
      where: { id: workspaceId },
      select: {
        status: true,
        statusBeforeDeletion: true,
        planKey: true,
        readOnlySince: true,
        readOnlyReason: true,
      },
    });
  }

  async write(tx: BillingTx, workspaceId: string, next: WorkspaceBilling): Promise<void> {
    await tx.workspace.update({
      where: { id: workspaceId },
      data: {
        status: next.status,
        statusBeforeDeletion: next.statusBeforeDeletion,
        planKey: next.planKey,
        readOnlySince: next.readOnlySince,
        readOnlyReason: next.readOnlyReason,
      },
    });
  }
}
