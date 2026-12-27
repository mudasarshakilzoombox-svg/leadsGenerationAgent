import {
  ATTESTATION_TEXTS,
  type AttestationRecord,
  type ComplianceAttestationKey,
  type CountryCode,
  CountryCodeSchema,
  type CountryPolicyEvaluation,
  type CountryPolicyOverride,
} from '@lga/contracts';
import {
  COUNTRY_NOTES,
  defaultCountryPolicy,
  IMPLIED_CONSENT_COUNTRIES,
  UNKNOWN_COUNTRY_NOTE,
} from '../../../platform/compliance/country-policies.js';

// Recipient country policy evaluation (PRD CMP-02, SECURITY §10.2, ADR-0051). Pure, no I/O:
// enrollment and SendPolicy SP-07 (Phase 3) and the contact read models call it.

/** The workspace's part of the policy, from `workspaces.settings`. */
export interface WorkspaceCountryPolicy {
  overrides: Partial<Record<CountryCode, CountryPolicyOverride>>;
  attestations: Partial<Record<ComplianceAttestationKey, AttestationRecord>>;
}

export const EMPTY_COUNTRY_POLICY: WorkspaceCountryPolicy = { overrides: {}, attestations: {} };

/** A workspace attestation counts only for the current version of its text. */
export function attestationIsCurrent(
  key: ComplianceAttestationKey,
  record: AttestationRecord | undefined,
): boolean {
  return record !== undefined && record.textVersion === ATTESTATION_TEXTS[key].version;
}

/** A stored country (any case) as a known ISO code, or null when missing or unknown. */
export function countryCodeOf(country: string | null | undefined): CountryCode | null {
  if (!country) return null;
  const parsed = CountryCodeSchema.safeParse(country.trim().toUpperCase());
  return parsed.success ? parsed.data : null;
}

/**
 * What the policy means for one recipient:
 * - BLOCK_WITHOUT_CONSENT: allowed only with `lawful_basis = CONSENT`;
 * - an override (with its own attestation) otherwise allows the country;
 * - ALLOW: launch markets; CA and AU also need the implied-consent attestation;
 * - ALLOW_WITH_WARNING (and unknown countries): need the workspace warning attestation.
 */
export function evaluateCountryPolicy(
  recipient: { country: string | null | undefined; lawfulBasis: string | null | undefined },
  workspace: WorkspaceCountryPolicy,
): CountryPolicyEvaluation {
  const code = countryCodeOf(recipient.country);
  const override = code ? workspace.overrides[code] : undefined;
  const policy = override?.policy ?? defaultCountryPolicy(code);
  const base = {
    policy,
    unknownCountry: code === null,
    note: code ? (COUNTRY_NOTES[code] ?? null) : UNKNOWN_COUNTRY_NOTE,
  };

  if (policy === 'BLOCK_WITHOUT_CONSENT') {
    return recipient.lawfulBasis === 'CONSENT'
      ? { ...base, status: 'ALLOWED', reason: 'CONSENT_ON_RECORD' }
      : { ...base, status: 'BLOCKED', reason: 'CONSENT_REQUIRED' };
  }
  if (override) return { ...base, status: 'ALLOWED', reason: 'OVERRIDE_ATTESTED' };
  if (policy === 'ALLOW') {
    if (code && IMPLIED_CONSENT_COUNTRIES.includes(code)) {
      return attestationIsCurrent(
        'IMPLIED_CONSENT_CA_AU',
        workspace.attestations.IMPLIED_CONSENT_CA_AU,
      )
        ? { ...base, status: 'ALLOWED', reason: 'IMPLIED_CONSENT_ATTESTED' }
        : { ...base, status: 'NEEDS_ATTESTATION', reason: 'IMPLIED_CONSENT_MISSING' };
    }
    return { ...base, status: 'ALLOWED', reason: 'LAUNCH_MARKET' };
  }
  return attestationIsCurrent('WARNING_COUNTRIES', workspace.attestations.WARNING_COUNTRIES)
    ? { ...base, status: 'ALLOWED', reason: 'WARNING_ATTESTED' }
    : { ...base, status: 'NEEDS_ATTESTATION', reason: 'WARNING_ATTESTATION_MISSING' };
}
