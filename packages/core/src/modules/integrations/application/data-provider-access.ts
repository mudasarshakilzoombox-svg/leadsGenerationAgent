import { Inject, Injectable } from '@nestjs/common';
import { BYOK_PROVIDER_KEYS, type ByokProviderKey, type DataSourceInfo } from '@lga/contracts';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { BaseServerEnv } from '../../../config/env.js';
import { DomainError } from '../../../errors/domain-error.js';
import { CREDIT_COSTS_MILLI, MILLICREDITS_PER_CREDIT } from '../../../platform/billing/plans.js';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import {
  isPlatformFallbackAvailable,
  isProviderAvailable,
  providerDefinition,
  type ProviderDefinition,
} from '../infrastructure/provider-registry.js';
import { PLATFORM_CREDENTIALS, type PlatformCredentials } from './platform-credentials.js';

/** The data provider discovery, Find email and Enrich company fall back to (ADR-0055). */
export const FALLBACK_DATA_PROVIDER: ByokProviderKey = 'hunter';

/**
 * Which key a data-provider call uses (ADR-0055): the workspace's own (`BYOK`, 0 credits) or
 * ours (`PLATFORM`, credits per result found; the caller passes `platform: true`).
 */
export type DataProviderKey =
  | { source: 'BYOK'; provider: ByokProviderKey; connectionId: string }
  | { source: 'PLATFORM'; provider: ByokProviderKey };

/** What the request is for, used in the "connect a key" messages. */
export type DataProviderPurpose = 'discovery' | 'enrichment';

const ACTION: Record<DataProviderPurpose, string> = {
  discovery: 'running discovery',
  enrichment: 'finding emails and enriching companies',
};

/** A tenant client or a transaction on one. */
type ConnectionReader = Pick<TenantClient, 'providerConnection'>;

interface ConnectionRow {
  id: string;
  provider: string;
  status: string;
}

/**
 * Decides whose data-provider key is used (owner decision 2026-12-06, ADR-0055):
 * 1. the workspace's own connected key, if any (with several, the default one, ADR-0056); a key
 *    in ERROR is reported, never replaced by another key or ours behind the customer's back;
 * 2. otherwise our key, when this server has one (fake mode always);
 * 3. otherwise none: the customer connects a key or imports a CSV.
 * Connections are owned by this module; other modules ask here instead of reading them.
 */
@Injectable()
export class DataProviderAccess {
  constructor(
    @Inject(PLATFORM_CREDENTIALS) private readonly platformCredentials: PlatformCredentials,
    @Inject(APP_CONFIG) private readonly env: Pick<BaseServerEnv, 'INTEGRATIONS_MODE'>,
  ) {}

  /** Whether our own key can stand in for a missing workspace key on this server. */
  platformAvailable(provider: ByokProviderKey = FALLBACK_DATA_PROVIDER): boolean {
    const def = providerDefinition(provider);
    return (
      !!def &&
      isPlatformFallbackAvailable(
        def,
        this.env.INTEGRATIONS_MODE,
        this.platformCredentials.keyFor(def.key) !== null,
      )
    );
  }

  /** For the web: which key is used and what it costs (`GET .../data-source`). */
  async info(db: TenantClient, workspaceId: string): Promise<DataSourceInfo> {
    const row = await this.connection(db, workspaceId);
    const def = (row && providerDefinition(row.provider)) || this.fallbackDefinition();
    const own = row && def && isProviderAvailable(def, this.env.INTEGRATIONS_MODE);
    const source = own ? 'BYOK' : this.platformAvailable() ? 'PLATFORM' : 'NONE';
    const platform = source === 'PLATFORM';
    return {
      source,
      provider: def.key as ByokProviderKey,
      providerName: def.name,
      status: own ? (row.status as DataSourceInfo['status']) : null,
      creditsPerContact: platform
        ? CREDIT_COSTS_MILLI.DISCOVERY_CONTACT / MILLICREDITS_PER_CREDIT
        : 0,
      creditsPerCompany: platform
        ? CREDIT_COSTS_MILLI.COMPANY_ENRICHMENT / MILLICREDITS_PER_CREDIT
        : 0,
    };
  }

  /**
   * For a request: the key to use, or a 422 with the reason (`NO_DATA_PROVIDER`,
   * `PROVIDER_UNAVAILABLE`, `DATA_PROVIDER_ERROR`), as discovery and enrichment answered before.
   */
  async resolve(
    db: TenantClient,
    workspaceId: string,
    purpose: DataProviderPurpose,
  ): Promise<DataProviderKey> {
    const row = await this.connection(db, workspaceId);
    if (row) {
      const def = providerDefinition(row.provider)!;
      if (!isProviderAvailable(def, this.env.INTEGRATIONS_MODE)) {
        throw new DomainError('UNPROCESSABLE', `${def.name} is not available yet.`, {
          extensions: { reason: 'PROVIDER_UNAVAILABLE', provider: def.key },
        });
      }
      if (row.status === 'ERROR') {
        throw new DomainError(
          'UNPROCESSABLE',
          `Your ${def.name} key needs attention. Fix or remove it on the Channels page, then try again.`,
          { extensions: { reason: 'DATA_PROVIDER_ERROR', provider: def.key } },
        );
      }
      return { source: 'BYOK', provider: def.key as ByokProviderKey, connectionId: row.id };
    }
    if (this.platformAvailable()) return { source: 'PLATFORM', provider: FALLBACK_DATA_PROVIDER };
    throw new DomainError(
      'UNPROCESSABLE',
      `Connect a data provider key on the Channels page before ${ACTION[purpose]}.`,
      { extensions: { reason: 'NO_DATA_PROVIDER' } },
    );
  }

  /**
   * For a background job: the usable key, or null when there is none (no key and no fallback,
   * or the workspace's own key is in ERROR).
   */
  async forJob(db: TenantClient, workspaceId: string): Promise<DataProviderKey | null> {
    const row = await this.connection(db, workspaceId);
    if (row) {
      return row.status === 'ERROR'
        ? null
        : { source: 'BYOK', provider: row.provider as ByokProviderKey, connectionId: row.id };
    }
    return this.platformAvailable()
      ? { source: 'PLATFORM', provider: FALLBACK_DATA_PROVIDER }
      : null;
  }

  /** The id of the workspace's default data-provider key, or null (`ProviderConnection.isDefault`). */
  async defaultConnectionId(db: ConnectionReader, workspaceId: string): Promise<string | null> {
    return (await this.connection(db, workspaceId))?.id ?? null;
  }

  /**
   * The workspace's default data-provider key (ADR-0056): the live key an Owner or Admin marked
   * as default, else the oldest live one. Rows without a stored key never count.
   */
  private connection(db: ConnectionReader, workspaceId: string): Promise<ConnectionRow | null> {
    return db.providerConnection.findFirst({
      where: {
        workspaceId,
        category: 'DATA',
        provider: { in: [...BYOK_PROVIDER_KEYS] },
        revokedAt: null,
        credentialsEncrypted: { not: null },
      },
      select: { id: true, provider: true, status: true },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    });
  }

  private fallbackDefinition(): ProviderDefinition {
    return providerDefinition(FALLBACK_DATA_PROVIDER)!;
  }
}
