// Compliance part 1 (PRD CMP-01, CMP-02, ADR-0051): the suppression list and the recipient
// country policy. The country catalog itself is server code (core platform/compliance); the
// attestation texts live here so the UI shows exactly the text the API records.
// dashboard.ts imports this file (contact rows carry the country policy), so nothing here may
// import dashboard.ts: the list shapes below repeat its `Page` and `ListQuerySchema`.
import { z } from 'zod';
import { CountryCodeSchema } from './country-codes.js';
import { CountryPolicySchema } from './country-policy.js';
import { id, iso } from './fields.js';

export const COMPLIANCE_ATTESTATION_KEYS = ['IMPLIED_CONSENT_CA_AU', 'WARNING_COUNTRIES'] as const;
export const ComplianceAttestationKeySchema = z.enum(COMPLIANCE_ATTESTATION_KEYS);
export type ComplianceAttestationKey = z.infer<typeof ComplianceAttestationKeySchema>;

/**
 * The texts an Admin accepts (PRD CMP-02 AC2, SECURITY §10.2). Changing a text means a new
 * version: earlier acceptances stay on record but no longer count, so the Admin accepts again.
 */
export const ATTESTATION_TEXTS = {
  IMPLIED_CONSENT_CA_AU: {
    version: '2026-12-04.1',
    title: 'Canada and Australia: implied consent',
    text:
      'Canada (CASL) and Australia (Spam Act) require consent for commercial email. For people in ' +
      'these countries we will only email business addresses that are conspicuously published, ' +
      'for example on their company website, that relate to the person’s role, and that are not ' +
      'published with a statement refusing unsolicited messages. Every email identifies us and ' +
      'includes a working unsubscribe link.',
  },
  WARNING_COUNTRIES: {
    version: '2026-12-04.1',
    title: 'Countries outside the launch markets',
    text:
      'Email rules outside the launch markets (United States, United Kingdom, Ireland, Canada and ' +
      'Australia) differ by country, and some require prior consent even for business email. ' +
      'Before contacting people in these countries, or people whose country is unknown, we have ' +
      'checked that our outreach is lawful there, and we take responsibility for it.',
  },
  COUNTRY_OVERRIDE: {
    version: '2026-12-04.1',
    title: 'Change the policy for one country',
    text:
      'I confirm that we have checked the email rules for this country and that the new setting ' +
      'is lawful for our outreach. We take responsibility for this choice. The change is recorded ' +
      'with my name and the time.',
  },
} as const;

/** Stored in workspaces.settings (DATABASE_DESIGN §4, ADR-0051). */
export const AttestationRecordSchema = z.object({
  attestedByUserId: id,
  attestedAt: iso,
  textVersion: z.string().max(40),
});
export type AttestationRecord = z.infer<typeof AttestationRecordSchema>;

export const CountryPolicyOverrideSchema = AttestationRecordSchema.extend({
  policy: CountryPolicySchema,
});
export type CountryPolicyOverride = z.infer<typeof CountryPolicyOverrideSchema>;

export const CountryPolicyOverridesSchema = z.partialRecord(
  CountryCodeSchema,
  CountryPolicyOverrideSchema,
);
export const ComplianceAttestationsSchema = z.partialRecord(
  ComplianceAttestationKeySchema,
  AttestationRecordSchema,
);
