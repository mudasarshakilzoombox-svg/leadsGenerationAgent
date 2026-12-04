import type {
  ByokProviderKey,
  ProviderCatalogEntry,
  ProviderCategory,
  ProviderKey,
} from '@lga/contracts';
import { BYOK_PROVIDER_KEYS, PLATFORM_PROVIDER_KEYS } from '@lga/contracts';

/**
 * Static configuration per provider (INTEGRATIONS.md §1, ADR-0044). Limits are per key: the
 * shared limiter counts per (provider, connection).
 */
export interface ProviderDefinition extends Omit<ProviderCatalogEntry, 'key'> {
  key: ProviderKey;
  /**
   * `byok`: the customer's own key, stored encrypted per workspace (Channels page).
   * `platform`: our key from the server env, paid for in credits (ADR-0050); never connectable.
   */
  credentialSource: 'byok' | 'platform';
  /** Exact host names the adapter may call (ProviderHttpClient allow-list). */
  hosts: readonly string[];
  baseUrl: string;
  /** Requests per minute per key (our shared limiter, kept below the provider's own limit). */
  rpm: number;
  timeoutMs: number;
  /** Attempts per call including the first (background calls; interactive calls use fewer). */
  maxAttempts: number;
  /** Provider terms (INTEGRATIONS.md §1.4): may results be stored, and for how long cached. */
  storeAllowed: boolean;
  cacheTtlSeconds: number | null;
  crossTenantShareAllowed: false;
  /**
   * Whether a real adapter has been built and checked against the live API. Until it has, the
   * provider is offered only in fake mode (INTEGRATIONS_MODE=fake).
   */
  realAdapter: boolean;
}

const HUNTER: ProviderDefinition = {
  key: 'hunter',
  name: 'Hunter',
  category: 'DATA',
  description: 'Find and enrich business email addresses from a company domain.',
  docsUrl: 'https://hunter.io/api-keys',
  keyLabel: 'Hunter API key',
  credentialSource: 'byok',
  hosts: ['api.hunter.io'],
  baseUrl: 'https://api.hunter.io',
  rpm: 300,
  timeoutMs: 15_000,
  maxAttempts: 3,
  // Terms checked at Gate 1 (docs/reviews/GATE-1.md §5): API use through a third-party product
  // is allowed. Storage and cache limits are confirmed with the P2.3 adapter.
  storeAllowed: true,
  cacheTtlSeconds: null,
  crossTenantShareAllowed: false,
  realAdapter: false,
};

const MILLIONVERIFIER: ProviderDefinition = {
  key: 'millionverifier',
  name: 'MillionVerifier',
  category: 'VERIFICATION',
  description: 'Email verification (platform-managed, paid in credits).',
  docsUrl: 'https://developer.millionverifier.com/',
  keyLabel: 'MillionVerifier API key',
  credentialSource: 'platform',
  hosts: ['api.millionverifier.com'],
  baseUrl: 'https://api.millionverifier.com',
  // Single-email API (owner decision 2026-12-04: no bulk file flow yet). Kept well under the
  // provider's per-key limit; verification jobs are batched and rate-limited.
  rpm: 600,
  timeoutMs: 20_000,
  maxAttempts: 3,
  // Results are stored per workspace only (email_verifications), never shared across tenants.
  storeAllowed: true,
  cacheTtlSeconds: null,
  crossTenantShareAllowed: false,
  realAdapter: false,
};

export const PROVIDER_DEFINITIONS: Readonly<Record<ProviderKey, ProviderDefinition>> = {
  hunter: HUNTER,
  millionverifier: MILLIONVERIFIER,
};

const KNOWN: readonly string[] = [...BYOK_PROVIDER_KEYS, ...PLATFORM_PROVIDER_KEYS];

export function providerDefinition(key: string): ProviderDefinition | null {
  return KNOWN.includes(key) ? PROVIDER_DEFINITIONS[key as ProviderKey] : null;
}

/** A provider the customer connects with their own key (never a platform provider). */
export function byokProviderDefinition(key: string): ProviderDefinition | null {
  const def = providerDefinition(key);
  return def?.credentialSource === 'byok' ? def : null;
}

export type IntegrationsMode = 'real' | 'fake';

/** Whether a provider can be connected in this environment. */
export function isProviderAvailable(def: ProviderDefinition, mode: IntegrationsMode): boolean {
  return mode === 'fake' || def.realAdapter;
}

/** The catalog shown on the Channels page. */
export function providerCatalog(
  mode: IntegrationsMode,
  category?: ProviderCategory,
): ProviderCatalogEntry[] {
  return Object.values(PROVIDER_DEFINITIONS)
    .filter(
      (def) =>
        def.credentialSource === 'byok' &&
        isProviderAvailable(def, mode) &&
        (!category || def.category === category),
    )
    .map(({ key, name, category: c, description, docsUrl, keyLabel }) => ({
      key: key as ByokProviderKey,
      name,
      category: c,
      description,
      docsUrl,
      keyLabel,
    }));
}
