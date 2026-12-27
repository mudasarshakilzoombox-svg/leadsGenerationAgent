import { CREDIT_COSTS_MILLI, MILLICREDITS_PER_CREDIT } from '../../../platform/billing/plans.js';
import {
  type DataCredentialSource,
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
  /** Whose key the run uses (ADR-0055); BYOK when omitted. */
  credentialSource?: DataCredentialSource;
  /**
   * What the provider charges for discovery (ADR-0056): one search per company (Hunter), or one
   * of its credits per contact revealed (Apollo). SEARCH when omitted.
   */
  providerUnit?: 'SEARCH' | 'CREDIT';
}): DiscoveryEstimate {
  const credentialSource = input.credentialSource ?? 'BYOK';
  const providerUnit = input.providerUnit ?? 'SEARCH';
  const threshold = input.threshold ?? DISCOVERY_CONFIRM_THRESHOLD;
  const toSearch = input.companies.slice(0, input.plan.maxCompanies);
  const contacts = estimateContacts(toSearch, input.plan.contactsPerCompany);
  return {
    companiesMatching: Math.max(input.total, toSearch.length),
    companiesToSearch: toSearch.length,
    contacts,
    verificationCredits: (contacts * CREDIT_COSTS_MILLI.VERIFICATION) / MILLICREDITS_PER_CREDIT,
    credentialSource,
    // On our key each new contact costs credits (ADR-0055); `contacts` is the upper bound.
    discoveryCredits:
      credentialSource === 'PLATFORM'
        ? (contacts * CREDIT_COSTS_MILLI.DISCOVERY_CONTACT) / MILLICREDITS_PER_CREDIT
        : 0,
    // SEARCH: one domain search per company that has anyone to find. CREDIT: one provider credit
    // per contact revealed, so at most `contacts`.
    providerSearches:
      providerUnit === 'CREDIT' ? contacts : toSearch.filter((c) => c.personalEmails !== 0).length,
    providerUnit,
    // Our own account's quota is never shown to customers.
    providerSearchesRemaining:
      credentialSource === 'PLATFORM' ? null : input.providerSearchesRemaining,
    ignored: [...input.ignored],
    requiresConfirmation: contacts > threshold,
    threshold,
    estimatedAt: input.now.toISOString(),
  };
}
