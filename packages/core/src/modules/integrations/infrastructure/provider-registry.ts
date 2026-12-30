import type {
  ByokProviderKey,
  ProviderCatalogEntry,
  ProviderCategory,
  ProviderKey,
} from '@lga/contracts';
import { BYOK_PROVIDER_KEYS, MAILBOX_PROVIDER_KEYS, PLATFORM_PROVIDER_KEYS } from '@lga/contracts';

/**
 * Static configuration per provider (INTEGRATIONS.md §1, ADR-0044). Limits are per key: the
 * shared limiter counts per (provider, connection).
 */
export interface ProviderDefinition extends Omit<ProviderCatalogEntry, 'key'> {
  key: ProviderKey;
  /**
   * `byok`: the customer's own key, stored encrypted per workspace (Channels page).
   * `platform`: our key from the server env, paid for in credits (ADR-0050); never connectable.
   * `oauth`: a mailbox owner's OAuth tokens (ADR-0054). The mailboxes module opens them and
   * passes the access token per call; never in the provider catalog.
   */
  credentialSource: 'byok' | 'platform' | 'oauth';
  /**
   * A `byok` provider that may also run on our own key when a workspace has not connected one
   * (owner decision 2026-12-06, ADR-0055). Such calls pass `platform: true` and cost credits.
   */
  platformFallback?: true;
  /**
   * Data providers: what a discovery run spends from the customer's plan (ADR-0056). Hunter
   * charges one search per company searched, Apollo one credit per email revealed.
   */
  discoveryUnit?: 'SEARCH' | 'CREDIT';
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
  /**
   * Whether our own key may serve customers in real mode (ADR-0055): only after the owner has the
   * provider's written OK for that use (LONG_LEAD_TASKS item 13). A real adapter alone enables
   * customers' own keys, not ours.
   */
  platformFallbackApproved?: boolean;
}

const HUNTER: ProviderDefinition = {
  key: 'hunter',
  name: 'Hunter',
  category: 'DATA',
  description: 'Find and enrich business email addresses from a company domain.',
  docsUrl: 'https://hunter.io/api-keys',
  keyLabel: 'Hunter API key',
  credentialSource: 'byok',
  // Without a workspace key, discovery and enrichment use our key (HUNTER_API_KEY, ADR-0055).
  platformFallback: true,
  discoveryUnit: 'SEARCH',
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
  // Checked against the live API with `pnpm provider:check hunter` (owner, 2026-12-07).
  realAdapter: true,
  // Our own Hunter key stays fake-only until Hunter confirms the terms (LONG_LEAD_TASKS item 13).
  platformFallbackApproved: false,
};

const APOLLO: ProviderDefinition = {
  key: 'apollo',
  name: 'Apollo',
  category: 'DATA',
  description: 'Search companies and people, and find business emails and company details.',
  docsUrl: 'https://docs.apollo.io/docs/create-api-key',
  keyLabel: 'Apollo API key',
  credentialSource: 'byok',
  // Never our own key: Apollo's terms forbid resale (owner decision 2026-12-07, ADR-0056).
  discoveryUnit: 'CREDIT',
  hosts: ['api.apollo.io'],
  baseUrl: 'https://api.apollo.io',
  // Apollo's free plans allow 50 requests a minute; paid plans more.
  rpm: 50,
  timeoutMs: 20_000,
  maxAttempts: 3,
  // Apollo's API terms (§3(g)(i)(1)) need Apollo's written OK for use inside our product before
  // real mode (GATE-1 §5, docs/LONG_LEAD_TASKS.md item 14). Results stay in one workspace.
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

const MICROSOFT_GRAPH: ProviderDefinition = {
  key: 'microsoft_graph',
  name: 'Microsoft',
  category: 'MAILBOX',
  description: 'Microsoft 365 and Outlook.com mailboxes through Microsoft Graph.',
  docsUrl: 'https://learn.microsoft.com/graph/api/resources/mail-api-overview',
  keyLabel: 'Microsoft sign-in',
  credentialSource: 'oauth',
  // The token endpoint and Graph. The consent page (also login.microsoftonline.com) is opened by
  // the browser, never called by us.
  hosts: ['login.microsoftonline.com', 'graph.microsoft.com'],
  baseUrl: 'https://graph.microsoft.com',
  // Graph allows 10,000 requests per 10 minutes per mailbox; we stay far below.
  rpm: 120,
  timeoutMs: 15_000,
  maxAttempts: 3,
  // Mail is processed per workspace only (ADR-0054); nothing is cached or shared.
  storeAllowed: true,
  cacheTtlSeconds: null,
  crossTenantShareAllowed: false,
  realAdapter: false,
};

const GOOGLE_GMAIL: ProviderDefinition = {
  key: 'google_gmail',
  name: 'Google',
  category: 'MAILBOX',
  description: 'Gmail and Google Workspace mailboxes through the Gmail API (test users only).',
  docsUrl: 'https://developers.google.com/gmail/api',
  keyLabel: 'Google sign-in',
  credentialSource: 'oauth',
  hosts: ['oauth2.googleapis.com', 'gmail.googleapis.com'],
  baseUrl: 'https://gmail.googleapis.com',
  rpm: 120,
  timeoutMs: 15_000,
  maxAttempts: 3,
  storeAllowed: true,
  cacheTtlSeconds: null,
  crossTenantShareAllowed: false,
  realAdapter: false,
};

const STRIPE: ProviderDefinition = {
  key: 'stripe',
  name: 'Stripe',
  category: 'PAYMENT',
  description: 'Payments for our own plans and credit packs (ADR-0069).',
  docsUrl: 'https://docs.stripe.com/api',
  keyLabel: 'Stripe secret key',
  credentialSource: 'platform',
  hosts: ['api.stripe.com'],
  baseUrl: 'https://api.stripe.com',
  // Stripe allows 100 requests a second in live mode and 25 in a sandbox.
  rpm: 900,
  timeoutMs: 20_000,
  maxAttempts: 3,
  storeAllowed: true,
  cacheTtlSeconds: null,
  crossTenantShareAllowed: false,
  // Test keys work before that; live keys are refused until the owner ran `pnpm billing:sandbox`
  // (docs/LONG_LEAD_TASKS.md item 11).
  realAdapter: false,
};

export const PROVIDER_DEFINITIONS: Readonly<Record<ProviderKey, ProviderDefinition>> = {
  hunter: HUNTER,
  apollo: APOLLO,
  millionverifier: MILLIONVERIFIER,
  microsoft_graph: MICROSOFT_GRAPH,
  google_gmail: GOOGLE_GMAIL,
  stripe: STRIPE,
};

const KNOWN: readonly string[] = [
  ...BYOK_PROVIDER_KEYS,
  ...PLATFORM_PROVIDER_KEYS,
  ...MAILBOX_PROVIDER_KEYS,
];

export function providerDefinition(key: string): ProviderDefinition | null {
  return KNOWN.includes(key) ? PROVIDER_DEFINITIONS[key as ProviderKey] : null;
}

/** Customers never connect a payment provider, so a stored connection has no such category. */
export type ByokProviderDefinition = ProviderDefinition & {
  category: Exclude<ProviderCategory, 'PAYMENT'>;
};

/** A provider the customer connects with their own key (never a platform provider). */
export function byokProviderDefinition(key: string): ByokProviderDefinition | null {
  const def = providerDefinition(key);
  return def?.credentialSource === 'byok' && def.category !== 'PAYMENT'
    ? (def as ByokProviderDefinition)
    : null;
}

export type IntegrationsMode = 'real' | 'fake';

/** Whether a provider can be connected in this environment. */
export function isProviderAvailable(def: ProviderDefinition, mode: IntegrationsMode): boolean {
  return mode === 'fake' || def.realAdapter;
}

/**
 * Whether our own key can stand in for a missing workspace key (ADR-0055): fake mode always;
 * real mode once the adapter is real, the owner approved our key for customers' use, and the
 * server has the key.
 */
export function isPlatformFallbackAvailable(
  def: ProviderDefinition,
  mode: IntegrationsMode,
  hasPlatformKey: boolean,
): boolean {
  if (def.platformFallback !== true || !isProviderAvailable(def, mode) || !hasPlatformKey) {
    return false;
  }
  return mode === 'fake' || def.platformFallbackApproved === true;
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
