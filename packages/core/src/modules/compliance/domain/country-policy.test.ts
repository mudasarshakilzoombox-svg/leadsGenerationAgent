import { ATTESTATION_TEXTS } from '@lga/contracts';
import { describe, expect, it } from 'vitest';
import {
  BLOCK_WITHOUT_CONSENT_COUNTRIES,
  defaultCountryPolicy,
  LAUNCH_MARKETS,
} from '../../../platform/compliance/country-policies.js';
import { countryCodeOf, EMPTY_COUNTRY_POLICY, evaluateCountryPolicy } from './country-policy.js';
import type { WorkspaceCountryPolicy } from './country-policy.js';

const by = '0195f000-0000-7000-8000-000000000001';
const at = '2026-12-04T10:00:00.000Z';
const attested = (key: 'IMPLIED_CONSENT_CA_AU' | 'WARNING_COUNTRIES', version?: string) => ({
  attestedByUserId: by,
  attestedAt: at,
  textVersion: version ?? ATTESTATION_TEXTS[key].version,
});
const evaluate = (
  country: string | null,
  workspace: WorkspaceCountryPolicy = EMPTY_COUNTRY_POLICY,
  lawfulBasis = 'LEGITIMATE_INTEREST',
) => evaluateCountryPolicy({ country, lawfulBasis }, workspace);

describe('country policy catalog (PRD CMP-02 AC1, SECURITY §10.2)', () => {
  it('allows the launch markets, blocks DE and AT, and warns for the rest and unknown', () => {
    for (const c of LAUNCH_MARKETS) expect(defaultCountryPolicy(c)).toBe('ALLOW');
    expect(BLOCK_WITHOUT_CONSENT_COUNTRIES).toEqual(['DE', 'AT']);
    expect(defaultCountryPolicy('DE')).toBe('BLOCK_WITHOUT_CONSENT');
    expect(defaultCountryPolicy('FR')).toBe('ALLOW_WITH_WARNING');
    expect(defaultCountryPolicy(null)).toBe('ALLOW_WITH_WARNING');
  });

  it('reads stored countries in any case and treats unknown codes as missing', () => {
    expect(countryCodeOf('gb')).toBe('GB');
    expect(countryCodeOf(' de ')).toBe('DE');
    expect(countryCodeOf('XX')).toBeNull();
    expect(countryCodeOf(null)).toBeNull();
  });
});

describe('evaluateCountryPolicy', () => {
  it('allows US, GB and IE outright, with the GB sole-trader note', () => {
    for (const c of ['US', 'GB', 'IE']) {
      expect(evaluate(c)).toMatchObject({
        status: 'ALLOWED',
        reason: 'LAUNCH_MARKET',
        policy: 'ALLOW',
      });
    }
    expect(evaluate('GB').note).toMatch(/Sole traders/);
  });

  it('needs the implied-consent attestation for CA and AU, for the current text only', () => {
    for (const c of ['CA', 'AU']) {
      expect(evaluate(c)).toMatchObject({
        status: 'NEEDS_ATTESTATION',
        reason: 'IMPLIED_CONSENT_MISSING',
      });
      expect(
        evaluate(c, {
          overrides: {},
          attestations: { IMPLIED_CONSENT_CA_AU: attested('IMPLIED_CONSENT_CA_AU') },
        }),
      ).toMatchObject({ status: 'ALLOWED', reason: 'IMPLIED_CONSENT_ATTESTED' });
    }
    const stale = {
      overrides: {},
      attestations: { IMPLIED_CONSENT_CA_AU: attested('IMPLIED_CONSENT_CA_AU', '2020-01-01.1') },
    };
    expect(evaluate('CA', stale).status).toBe('NEEDS_ATTESTATION');
  });

  it('blocks DE and AT unless the contact gave consent', () => {
    expect(evaluate('DE')).toMatchObject({ status: 'BLOCKED', reason: 'CONSENT_REQUIRED' });
    expect(evaluate('AT', EMPTY_COUNTRY_POLICY, 'CONSENT')).toMatchObject({
      status: 'ALLOWED',
      reason: 'CONSENT_ON_RECORD',
    });
    // The warning attestation does not unlock strict-consent countries.
    const warned = {
      overrides: {},
      attestations: { WARNING_COUNTRIES: attested('WARNING_COUNTRIES') },
    };
    expect(evaluate('DE', warned).status).toBe('BLOCKED');
  });

  it('needs the workspace warning attestation for other and unknown countries', () => {
    expect(evaluate('FR')).toMatchObject({
      status: 'NEEDS_ATTESTATION',
      reason: 'WARNING_ATTESTATION_MISSING',
      policy: 'ALLOW_WITH_WARNING',
    });
    expect(evaluate(null)).toMatchObject({ status: 'NEEDS_ATTESTATION', unknownCountry: true });
    expect(evaluate(null).note).toMatch(/Country unknown/);
    const warned = {
      overrides: {},
      attestations: { WARNING_COUNTRIES: attested('WARNING_COUNTRIES') },
    };
    expect(evaluate('FR', warned)).toMatchObject({ status: 'ALLOWED', reason: 'WARNING_ATTESTED' });
    expect(evaluate('XX', warned)).toMatchObject({ status: 'ALLOWED', unknownCountry: true });
  });

  it('applies per-country overrides: loosening with its attestation, tightening to a block', () => {
    const override = (policy: 'ALLOW' | 'BLOCK_WITHOUT_CONSENT') => ({
      policy,
      attestedByUserId: by,
      attestedAt: at,
      textVersion: ATTESTATION_TEXTS.COUNTRY_OVERRIDE.version,
    });
    const ws: WorkspaceCountryPolicy = {
      overrides: {
        DE: override('ALLOW'),
        FR: override('ALLOW'),
        US: override('BLOCK_WITHOUT_CONSENT'),
        CA: override('ALLOW'),
      },
      attestations: {},
    };
    expect(evaluate('DE', ws)).toMatchObject({
      status: 'ALLOWED',
      reason: 'OVERRIDE_ATTESTED',
      policy: 'ALLOW',
    });
    expect(evaluate('FR', ws)).toMatchObject({ status: 'ALLOWED', reason: 'OVERRIDE_ATTESTED' });
    expect(evaluate('CA', ws)).toMatchObject({ status: 'ALLOWED', reason: 'OVERRIDE_ATTESTED' });
    expect(evaluate('US', ws)).toMatchObject({
      status: 'BLOCKED',
      policy: 'BLOCK_WITHOUT_CONSENT',
    });
    expect(evaluate('US', ws, 'CONSENT').status).toBe('ALLOWED');
  });
});
