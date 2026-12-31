// Compliance part 1 (PRD CMP-01, CMP-02, ADR-0051): the suppression list and the recipient
// country policy. The country catalog itself is server code (core platform/compliance); the
// attestation texts live here so the UI shows exactly the text the API records.
// dashboard.ts imports this file (contact rows carry the country policy), so nothing here may
// import dashboard.ts: the list shapes below repeat its `Page` and `ListQuerySchema`.
import { z } from 'zod';

// ------------------------------------------------------------------ country policy

export const COUNTRY_POLICIES = ['ALLOW', 'ALLOW_WITH_WARNING', 'BLOCK_WITHOUT_CONSENT'] as const;
export const CountryPolicySchema = z.enum(COUNTRY_POLICIES);
export type CountryPolicy = z.infer<typeof CountryPolicySchema>;

/** What the policy means for one contact right now (enrollment and SendPolicy SP-07 use it). */
export const COUNTRY_POLICY_STATUSES = ['ALLOWED', 'NEEDS_ATTESTATION', 'BLOCKED'] as const;
export const CountryPolicyStatusSchema = z.enum(COUNTRY_POLICY_STATUSES);
export type CountryPolicyStatus = z.infer<typeof CountryPolicyStatusSchema>;

export const COUNTRY_POLICY_REASONS = [
  'LAUNCH_MARKET',
  'IMPLIED_CONSENT_ATTESTED',
  'IMPLIED_CONSENT_MISSING',
  'WARNING_ATTESTED',
  'WARNING_ATTESTATION_MISSING',
  'OVERRIDE_ATTESTED',
  'CONSENT_ON_RECORD',
  'CONSENT_REQUIRED',
] as const;
export const CountryPolicyReasonSchema = z.enum(COUNTRY_POLICY_REASONS);
export type CountryPolicyReason = z.infer<typeof CountryPolicyReasonSchema>;

export const CountryPolicyEvaluationSchema = z.object({
  policy: CountryPolicySchema,
  status: CountryPolicyStatusSchema,
  reason: CountryPolicyReasonSchema,
  /** The contact has no country: treated as a warning country. */
  unknownCountry: z.boolean(),
  /** Extra guidance for the country (for example GB sole traders). */
  note: z.string().nullable(),
});
export type CountryPolicyEvaluation = z.infer<typeof CountryPolicyEvaluationSchema>;
