import type { CountryCode, CountryPolicy } from '@lga/contracts';

/**
 * Recipient country policy catalog (PRD CMP-02, SECURITY §10.2, ADR-0013, ADR-0051).
 *
 * A code catalog, like plans.ts: versioned, reviewed by counsel before launch, changed in code
 * and never in the database. Workspaces override single countries (with an audited
 * attestation); they never edit this table.
 */
export const COUNTRY_POLICY_VERSION = '2026-12-04.1';

/** Launch markets (PRD D14, AD-22): allowed by default. */
export const LAUNCH_MARKETS: readonly CountryCode[] = ['US', 'GB', 'IE', 'CA', 'AU'];

/** Allowed, but only after the workspace's one-time implied-consent attestation (CASL, Spam Act). */
export const IMPLIED_CONSENT_COUNTRIES: readonly CountryCode[] = ['CA', 'AU'];

/**
 * Strict-consent countries: only contacts with `lawful_basis = CONSENT` can be emailed. Owner
 * decision 2026-12-04: DE and AT as documented; counsel extends the list before launch.
 */
export const BLOCK_WITHOUT_CONSENT_COUNTRIES: readonly CountryCode[] = ['DE', 'AT'];

/** Plain-language guidance shown with the country. */
export const COUNTRY_NOTES: Partial<Record<CountryCode, string>> = {
  US: 'CAN-SPAM: honest subject lines, your postal address and a working opt-out in every email.',
  GB: 'PECR: business email to companies is allowed. Sole traders and partnerships need consent.',
  IE: 'GDPR and ePrivacy: business contacts only, with the privacy notice and an opt-out.',
  CA: 'CASL: only addresses published by the person for their role (implied consent).',
  AU: 'Spam Act: only addresses published by the person for their role (inferred consent).',
  DE: 'Business email generally needs prior consent. Only contacts with consent can be emailed.',
  AT: 'Business email generally needs prior consent. Only contacts with consent can be emailed.',
};

export const UNKNOWN_COUNTRY_NOTE =
  'Country unknown. Add the country so the right rules apply; until then it is treated as a warning country.';

/** The default policy for a recipient country; an unknown country is a warning country. */
export function defaultCountryPolicy(country: CountryCode | null): CountryPolicy {
  if (country === null) return 'ALLOW_WITH_WARNING';
  if (BLOCK_WITHOUT_CONSENT_COUNTRIES.includes(country)) return 'BLOCK_WITHOUT_CONSENT';
  if (LAUNCH_MARKETS.includes(country)) return 'ALLOW';
  return 'ALLOW_WITH_WARNING';
}
