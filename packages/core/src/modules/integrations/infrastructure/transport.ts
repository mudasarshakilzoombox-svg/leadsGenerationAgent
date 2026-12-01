// The wire between an adapter and a provider (ADR-0044). Real: ProviderHttpClient (HTTPS to
// allow-listed hosts). Fake: a FixtureTransport replaying recorded responses.

export type ProviderMethod = 'GET' | 'POST';

export interface ProviderRequest {
  method: ProviderMethod;
  /** Absolute https URL on one of the provider's hosts. Keys go in headers, never in the URL. */
  url: string;
  headers?: Readonly<Record<string, string>>;
  /** JSON body for POST. */
  body?: unknown;
  timeoutMs: number;
}

export interface ProviderHttpResponse {
  status: number;
  header(name: string): string | null;
  /** Parsed JSON, or null for an empty or non-JSON body. */
  body: unknown;
}

export interface ProviderTransport {
  /**
   * Sends one request. Resolves with any HTTP status; rejects with a ProviderError only for
   * network failures, timeouts and refused requests (host not allow-listed, redirect, too large).
   */
  send(request: ProviderRequest): Promise<ProviderHttpResponse>;
}

/** Resolves the transport for a provider (fake mode swaps in fixtures). */
export interface ProviderTransports {
  for(provider: string): ProviderTransport;
}

export const PROVIDER_TRANSPORTS = Symbol('PROVIDER_TRANSPORTS');
