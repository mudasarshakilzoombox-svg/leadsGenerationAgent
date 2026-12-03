import { CREDIT_COSTS_MILLI } from '../../../platform/billing/plans.js';
import {
  DISCOVERY_CONFIRM_THRESHOLD,
  type DiscoveryEstimate,
  type SearchPlan,
} from '@lga/contracts';

// Discovery estimate (PRD DISC-02 AC2/AC3, AIC-ACT-PLAN): computed deterministically from the
// provider's counts, never by a model. Pure.

export interface CandidateCount {
  personalEmails: number | null;
}

/**
 * Upper bound of contacts the run can add: per company, the named addresses the provider knows,
 * capped at `contactsPerCompany` (unknown counts as the cap). Persona filters may lower it.
 */
export function estimateContacts(
  companies: readonly CandidateCount[],
  contactsPerCompany: number,
): number {
  return companies.reduce(
    (sum, c) => sum + Math.min(c.personalEmails ?? contactsPerCompany, contactsPerCompany),
    0,
  );
}

export function buildEstimate(input: {
  plan: SearchPlan;
  total: number;
  companies: readonly CandidateCount[];
  providerSearchesRemaining: number | null;
  ignored: readonly string[];
  now: Date;
  threshold?: number;
}): DiscoveryEstimate {
  const threshold = input.threshold ?? DISCOVERY_CONFIRM_THRESHOLD;
  const toSearch = input.companies.slice(0, input.plan.maxCompanies);
  const contacts = estimateContacts(toSearch, input.plan.contactsPerCompany);
  return {
    companiesMatching: Math.max(input.total, toSearch.length),
    companiesToSearch: toSearch.length,
    contacts,
    verificationCredits: (contacts * CREDIT_COSTS_MILLI.VERIFICATION) / 1000,
    // One domain search per company that has anyone to find.
    providerSearches: toSearch.filter((c) => c.personalEmails !== 0).length,
    providerSearchesRemaining: input.providerSearchesRemaining,
    ignored: [...input.ignored],
    requiresConfirmation: contacts > threshold,
    threshold,
    estimatedAt: input.now.toISOString(),
  };
}
