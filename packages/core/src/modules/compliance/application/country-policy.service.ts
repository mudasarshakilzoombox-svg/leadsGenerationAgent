import { Injectable } from '@nestjs/common';
import {
  ATTESTATION_TEXTS,
  type AttestationRecord,
  type ComplianceAttestationKey,
  COUNTRY_CODES,
  type CountryCode,
  type CountryPolicyRow,
  type CountryPolicyView,
  type SetCountryOverrideRequest,
} from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import {
  COUNTRY_POLICY_VERSION,
  defaultCountryPolicy,
  LAUNCH_MARKETS,
} from '../../../platform/compliance/country-policies.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import type { WorkspaceSettings } from '../../../tenancy/workspace-settings.js';
import type { RequestMeta } from '../../audit/index.js';
import { MembersService, WorkspaceSettingsService } from '../../workspaces/index.js';
import {
  attestationIsCurrent,
  evaluateCountryPolicy,
  type WorkspaceCountryPolicy,
} from '../domain/index.js';

/** The workspace's part of the country policy, from its parsed settings (ADR-0051). */
export function workspaceCountryPolicy(
  settings: Pick<WorkspaceSettings, 'countryPolicyOverrides' | 'complianceAttestations'>,
): WorkspaceCountryPolicy {
  return {
    overrides: settings.countryPolicyOverrides,
    attestations: settings.complianceAttestations,
  };
}

function requireCurrentText(textVersion: string, expected: string): void {
  if (textVersion !== expected) {
    throw new DomainError(
      'UNPROCESSABLE',
      'The statement has changed since you opened it. Reload the page and read it again.',
      { extensions: { reason: 'ATTESTATION_TEXT_OUTDATED' } },
    );
  }
}

/**
 * Recipient country policy settings (PRD CMP-02, ADR-0051). Owners and Admins see the launch
 * defaults, accept the workspace attestations and override single countries, each change with
 * its own audited attestation. The settings live in `workspaces.settings`, written through the
 * workspaces module that owns the table.
 */
@Injectable()
export class CountryPolicyService {
  constructor(
    private readonly settings: WorkspaceSettingsService,
    private readonly members: MembersService,
  ) {}

  async view(access: WorkspaceAccess): Promise<CountryPolicyView> {
    const policy = workspaceCountryPolicy(access.settings);
    const records: AttestationRecord[] = [
      ...Object.values(policy.overrides),
      ...Object.values(policy.attestations),
    ].filter((r): r is AttestationRecord => r !== undefined);
    const names = await this.members.namesOf(
      access,
      records.map((r) => r.attestedByUserId),
    );
    const stamp = (record: AttestationRecord, current: boolean) => ({
      at: record.attestedAt,
      byName: names.get(record.attestedByUserId) ?? null,
      textVersion: record.textVersion,
      current,
    });
    const attestation = (key: ComplianceAttestationKey) => {
      const record = policy.attestations[key];
      return record ? stamp(record, attestationIsCurrent(key, record)) : null;
    };

    const row = (code: CountryCode | null): CountryPolicyRow => {
      const evaluation = evaluateCountryPolicy({ country: code, lawfulBasis: null }, policy);
      const override = code ? policy.overrides[code] : undefined;
      return {
        code: code ?? 'UNKNOWN',
        defaultPolicy: defaultCountryPolicy(code),
        override: override
          ? {
              policy: override.policy,
              ...stamp(
                override,
                override.textVersion === ATTESTATION_TEXTS.COUNTRY_OVERRIDE.version,
              ),
            }
          : null,
        effectivePolicy: evaluation.policy,
        status: evaluation.status,
        reason: evaluation.reason,
        launchMarket: code !== null && LAUNCH_MARKETS.includes(code),
        note: evaluation.note,
      };
    };

    return {
      version: COUNTRY_POLICY_VERSION,
      attestations: {
        IMPLIED_CONSENT_CA_AU: attestation('IMPLIED_CONSENT_CA_AU'),
        WARNING_COUNTRIES: attestation('WARNING_COUNTRIES'),
      },
      countries: [...COUNTRY_CODES.map((c) => row(c)), row(null)],
    };
  }

  /** PRD CMP-02 AC2: a per-country change, with the Admin's attestation for it. */
  async setOverride(
    access: WorkspaceAccess,
    country: CountryCode,
    input: SetCountryOverrideRequest,
    meta: RequestMeta,
  ): Promise<CountryPolicyView> {
    requireCurrentText(input.attestation.textVersion, ATTESTATION_TEXTS.COUNTRY_OVERRIDE.version);
    const from =
      access.settings.countryPolicyOverrides[country]?.policy ?? defaultCountryPolicy(country);
    if (input.policy === defaultCountryPolicy(country)) {
      // Back to the default is a reset, not an override.
      await this.clearOverride(access, country, meta);
      return this.reload(access);
    }
    await this.settings.setComplianceEntry(
      access,
      {
        section: 'countryPolicyOverrides',
        key: country,
        value: {
          policy: input.policy,
          attestedByUserId: access.userId,
          attestedAt: new Date().toISOString(),
          textVersion: input.attestation.textVersion,
        },
        audit: {
          action: 'country_policy.override_set',
          metadata: {
            country,
            from,
            to: input.policy,
            textVersion: input.attestation.textVersion,
            catalogVersion: COUNTRY_POLICY_VERSION,
          },
        },
      },
      meta,
    );
    return this.reload(access);
  }

  async clearOverride(
    access: WorkspaceAccess,
    country: CountryCode,
    meta: RequestMeta,
  ): Promise<CountryPolicyView> {
    const current = access.settings.countryPolicyOverrides[country];
    await this.settings.setComplianceEntry(
      access,
      {
        section: 'countryPolicyOverrides',
        key: country,
        value: null,
        audit: {
          action: 'country_policy.override_cleared',
          metadata: {
            country,
            from: current?.policy ?? defaultCountryPolicy(country),
            to: defaultCountryPolicy(country),
          },
        },
      },
      meta,
    );
    return this.reload(access);
  }

  /** PRD CMP-02 AC2 and SECURITY §10.2: the workspace-wide attestations. */
  async acceptAttestation(
    access: WorkspaceAccess,
    key: ComplianceAttestationKey,
    textVersion: string,
    meta: RequestMeta,
  ): Promise<CountryPolicyView> {
    requireCurrentText(textVersion, ATTESTATION_TEXTS[key].version);
    await this.settings.setComplianceEntry(
      access,
      {
        section: 'complianceAttestations',
        key,
        value: {
          attestedByUserId: access.userId,
          attestedAt: new Date().toISOString(),
          textVersion,
        },
        audit: { action: 'compliance.attestation_accepted', metadata: { key, textVersion } },
      },
      meta,
    );
    return this.reload(access);
  }

  async revokeAttestation(
    access: WorkspaceAccess,
    key: ComplianceAttestationKey,
    meta: RequestMeta,
  ): Promise<CountryPolicyView> {
    await this.settings.setComplianceEntry(
      access,
      {
        section: 'complianceAttestations',
        key,
        value: null,
        audit: { action: 'compliance.attestation_revoked', metadata: { key } },
      },
      meta,
    );
    return this.reload(access);
  }

  /** The view after a write: the settings on `access` were read before it. */
  private async reload(access: WorkspaceAccess): Promise<CountryPolicyView> {
    const settings = await this.settings.currentSettings(access);
    return this.view({ ...access, settings });
  }
}
