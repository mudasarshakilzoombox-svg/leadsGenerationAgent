import type { EnrollmentSkipReason, EnrollmentTier } from '@lga/contracts';

/**
 * CAM-02 enrollment rules (ADR-0057), pure. The application layer gathers the facts (suppression
 * hits, country policy, live enrollments) and this decides, in a fixed order, whether a contact
 * may join a campaign. The first failing rule is the reason reported to the user.
 */
export type EnrollmentCandidate = {
  /** Already a recipient of this campaign (any status). */
  inThisCampaign: boolean;
  contactDeleted: boolean;
  contactStatus: 'ACTIVE' | 'DO_NOT_CONTACT';
  companyStatus: 'ACTIVE' | 'EXCLUDED' | 'DO_NOT_CONTACT' | null;
  /** Email or company domain on the suppression list. */
  suppressed: boolean;
  email: string | null;
  emailStatus: string;
  /** A verification is queued or running (the status will change soon). */
  verificationPending: boolean;
  leadStage: string | null;
  /** They declined on a lead of any version of this ICP (INB-03, ADR-0065). */
  notInterested: boolean;
  /** Result of `evaluateCountryPolicy`. */
  countryStatus: 'ALLOWED' | 'BLOCKED' | 'NEEDS_ATTESTATION';
  /** The contact has (or can get) a lead for the campaign's ICP. */
  hasLead: boolean;
  /** Live (pending, active or paused) in another campaign of the workspace. */
  liveElsewhere: boolean;
};

export type EnrollmentPolicy = {
  /** The campaign opted into catch-all addresses (PRD CAM-02 AC1). */
  allowCatchAll: boolean;
};

/** Email statuses that may be enrolled (ADR-0050: VALID, or CATCH_ALL with the opt-in). */
export function emailAcceptable(emailStatus: string, policy: EnrollmentPolicy): boolean {
  return emailStatus === 'VALID' || (policy.allowCatchAll && emailStatus === 'CATCH_ALL');
}

export function enrollmentSkipReason(
  c: EnrollmentCandidate,
  policy: EnrollmentPolicy,
): EnrollmentSkipReason | null {
  if (c.inThisCampaign) return 'ALREADY_ENROLLED';
  if (c.contactDeleted || c.contactStatus !== 'ACTIVE') return 'CONTACT_UNAVAILABLE';
  if (c.companyStatus !== null && c.companyStatus !== 'ACTIVE') return 'COMPANY_EXCLUDED';
  if (c.suppressed) return 'SUPPRESSED';
  if (!c.email || c.emailStatus === 'NOT_FOUND') return 'NO_EMAIL';
  if (c.emailStatus === 'UNVERIFIED' || c.verificationPending) return 'NOT_VERIFIED';
  if (!emailAcceptable(c.emailStatus, policy)) return 'EMAIL_NOT_VALID';
  if (c.leadStage === 'DISQUALIFIED') return 'DISQUALIFIED';
  if (c.notInterested) return 'NOT_INTERESTED';
  if (c.countryStatus === 'BLOCKED') return 'COUNTRY_BLOCKED';
  if (c.countryStatus === 'NEEDS_ATTESTATION') return 'COUNTRY_NEEDS_ATTESTATION';
  if (!c.hasLead) return 'NO_LEAD';
  if (c.liveElsewhere) return 'IN_ANOTHER_CAMPAIGN';
  return null;
}

/** Counts per reason, for the preview and the result (CAM-02 AC2). */
export function tallySkips(
  reasons: ReadonlyArray<EnrollmentSkipReason | null>,
): Partial<Record<EnrollmentSkipReason, number>> {
  const out: Partial<Record<EnrollmentSkipReason, number>> = {};
  for (const r of reasons) if (r) out[r] = (out[r] ?? 0) + 1;
  return out;
}

/** Whether a lead's tier matches a tier filter (`UNSCORED` = no tier yet). */
export function tierMatches(tier: string | null, tiers: readonly EnrollmentTier[]): boolean {
  return tier === null ? tiers.includes('UNSCORED') : (tiers as readonly string[]).includes(tier);
}
