import type { ByokProviderKey } from '@lga/contracts';
import type { ProviderHttp } from './provider-http.js';

/** What a successful credential test learned (no personal data: no account email or name). */
export interface CredentialCheck {
  /** e.g. the provider plan name, for the success message. */
  plan: string | null;
}

/**
 * A vendor adapter (INTEGRATIONS.md §1.1). Capability ports (PeopleSearch, EmailFinder, ...)
 * are added per provider in P2.3+; every adapter can at least test a credential.
 */
export interface ProviderAdapter {
  readonly key: ByokProviderKey;
  /** Auth headers for a credential. Keys never go in the URL. */
  authHeaders(secret: string): Record<string, string>;
  /** The provider's error text from an error body, if any. */
  errorMessage(body: unknown): string | null;
  /** A cheap, side-effect-free call that proves the key works. */
  testCredentials(http: ProviderHttp): Promise<CredentialCheck>;
}
