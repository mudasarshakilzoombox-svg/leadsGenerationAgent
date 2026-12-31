import { z } from 'zod';

export const DISCOVERY_RUN_STATUSES = [
  'PLANNED',
  'AWAITING_CONFIRMATION',
  'QUEUED',
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'CANCELED',
] as const;
export const DiscoveryRunStatusSchema = z.enum(DISCOVERY_RUN_STATUSES);
export type DiscoveryRunStatus = z.infer<typeof DiscoveryRunStatusSchema>;

export const DiscoveryProgressSchema = z.object({
  companiesTotal: z.int().nonnegative(),
  companiesProcessed: z.int().nonnegative(),
  /** People the provider returned. */
  found: z.int().nonnegative(),
  /** New contacts added. */
  new: z.int().nonnegative(),
  /** Already in the workspace (not duplicated). */
  duplicates: z.int().nonnegative(),
  /** Skipped: on a suppression list. */
  suppressed: z.int().nonnegative(),
  /** Skipped: ICP exclusions, excluded companies, webmail or disposable domains. */
  excluded: z.int().nonnegative(),
  percent: z.int().min(0).max(100),
});
export type DiscoveryProgress = z.infer<typeof DiscoveryProgressSchema>;
