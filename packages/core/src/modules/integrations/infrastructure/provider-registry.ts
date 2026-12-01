import type { ByokProviderKey, ProviderCatalogEntry, ProviderCategory } from '@lga/contracts';
import { BYOK_PROVIDER_KEYS } from '@lga/contracts';

/**
 * Static configuration per provider (INTEGRATIONS.md §1, ADR-0044). Limits are per key: the
 * shared limiter counts per (provider, connection).
 */
export interface ProviderDefinition extends ProviderCatalogEntry {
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

export const PROVIDER_DEFINITIONS: Readonly<Record<ByokProviderKey, ProviderDefinition>> = {
  hunter: HUNTER,
};

export function providerDefinition(key: string): ProviderDefinition | null {
  return (BYOK_PROVIDER_KEYS as readonly string[]).includes(key)
    ? PROVIDER_DEFINITIONS[key as ByokProviderKey]
    : null;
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
    .filter((def) => isProviderAvailable(def, mode) && (!category || def.category === category))
    .map(({ key, name, category: c, description, docsUrl, keyLabel }) => ({
      key,
      name,
      category: c,
      description,
      docsUrl,
      keyLabel,
    }));
}
