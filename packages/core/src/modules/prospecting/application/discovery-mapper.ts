import {
  type DiscoveryEstimate,
  DiscoveryEstimateSchema,
  type DiscoveryRun,
  type SearchPlan,
  SearchPlanSchema,
} from '@lga/contracts';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client.js';
import { discoveryPercent } from '../domain/index.js';

export const discoveryRunSelect = {
  id: true,
  workspaceId: true,
  businessProfileId: true,
  icp: { select: { id: true, name: true } },
  personaIds: true,
  provider: true,
  providerConnectionId: true,
  credentialSource: true,
  status: true,
  queryPlan: true,
  estimate: true,
  estimateError: true,
  requiresConfirmation: true,
  companiesTotal: true,
  companiesProcessed: true,
  resultsFound: true,
  resultsNew: true,
  resultsDuplicate: true,
  resultsSuppressed: true,
  resultsExcluded: true,
  cancelRequestedAt: true,
  errorCode: true,
  errorMessage: true,
  createdByUserId: true,
  createdAt: true,
  startedAt: true,
  finishedAt: true,
} satisfies Prisma.DiscoveryRunSelect;

export type DiscoveryRunRow = Prisma.DiscoveryRunGetPayload<{ select: typeof discoveryRunSelect }>;

const EstimateErrorSchema = z.object({ code: z.string(), message: z.string() });

/** The stored plan (written by us; a row that no longer parses is a bug, not user input). */
export function planOf(row: { queryPlan: unknown }): SearchPlan {
  return SearchPlanSchema.parse(row.queryPlan);
}

export function estimateOf(row: { estimate: unknown }): DiscoveryEstimate | null {
  const parsed = DiscoveryEstimateSchema.safeParse(row.estimate);
  return parsed.success ? parsed.data : null;
}

export function toDiscoveryRun(row: DiscoveryRunRow): DiscoveryRun {
  const estimateError = EstimateErrorSchema.safeParse(row.estimateError);
  return {
    id: row.id,
    businessProfileId: row.businessProfileId,
    icp: row.icp,
    personaIds: row.personaIds,
    provider: row.provider,
    credentialSource: row.credentialSource,
    status: row.status,
    plan: planOf(row),
    estimate: estimateOf(row),
    estimateError: estimateError.success ? estimateError.data : null,
    progress: {
      companiesTotal: row.companiesTotal,
      companiesProcessed: row.companiesProcessed,
      found: row.resultsFound,
      new: row.resultsNew,
      duplicates: row.resultsDuplicate,
      suppressed: row.resultsSuppressed,
      excluded: row.resultsExcluded,
      percent: discoveryPercent(row.companiesProcessed, row.companiesTotal, row.status),
    },
    cancelRequested: row.cancelRequestedAt !== null,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}
