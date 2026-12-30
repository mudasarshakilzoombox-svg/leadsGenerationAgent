// The wire between an adapter and a provider (ADR-0044). Real: ProviderHttpClient (HTTPS to
// allow-listed hosts). Fake: a FixtureTransport replaying recorded responses.

export type ProviderMethod = 'GET' | 'POST' | 'DELETE';

export interface ProviderRequest {
  method: ProviderMethod;
  /**
   * Absolute https URL on one of the provider's hosts. Keys go in headers, except for providers
   * that only accept them in the query (`secretParams` names those parameters).
   */
  url: string;
  /** Query parameters holding a credential: never logged, redacted from errors. */
  secretParams?: readonly string[];
  headers?: Readonly<Record<string, string>>;
  /** JSON body for POST. */
  body?: unknown;
  /**
   * Form-encoded body for POST (OAuth token endpoints, RFC 6749). Values may be secrets (client
   * secret, code, refresh token): never logged, scrubbed from provider messages.
   */
  form?: Readonly<Record<string, string>>;
  /**
   * A raw text body with its content type (Microsoft Graph's MIME send, ADR-0060). It can hold a
   * message: never logged.
   */
  text?: { contentType: string; data: string };
  timeoutMs: number;
  /**
   * Return the raw response bytes too (a mailbox reading raw MIME, ADR-0063). Message content:
   * never logged.
   */
  raw?: boolean;
  /** Response size cap for this request, when larger than the default 1 MB (raw mail). */
  maxBytes?: number;
}

export interface ProviderHttpResponse {
  status: number;
  header(name: string): string | null;
  /** Parsed JSON, or null for an empty or non-JSON body. */
  body: unknown;
  /** The raw body, only when the request asked for it. */
  bytes?: Buffer;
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
