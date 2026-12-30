import type { PlanLimitKey } from '@lga/contracts';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { WorkspaceBilling } from '../domain/index.js';

/** The base client's transaction: billing writes run in a system context, one workspace each. */
export type BillingTx = Prisma.TransactionClient;

/**
 * The billing side of a `workspaces` row, which the workspaces module owns (ADR-0069). Both
 * methods run inside billing's transaction; `lock` takes the row lock.
 */
export interface WorkspaceBillingStore {
  lock(tx: BillingTx, workspaceId: string): Promise<WorkspaceBilling | null>;
  write(tx: BillingTx, workspaceId: string, next: WorkspaceBilling): Promise<void>;
}
export const WORKSPACE_BILLING_STORE = Symbol('WORKSPACE_BILLING_STORE');

/** What a workspace uses of its plan limits, counted by the account module. */
export interface PlanUsage {
  count(workspaceId: string): Promise<Record<PlanLimitKey, number>>;
}
export const PLAN_USAGE = Symbol('PLAN_USAGE');

/** Serialises everything that changes a workspace's plan or its plan credits. */
export async function lockBilling(tx: BillingTx, workspaceId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`billing:${workspaceId}`}, 0))`;
  // Then the ledger's lock (CreditsService): a grant never ends in the middle of a settlement.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`credits:${workspaceId}`}, 0))`;
}
export const BILLING_TX_OPTIONS = { maxWait: 15_000, timeout: 15_000 } as const;
