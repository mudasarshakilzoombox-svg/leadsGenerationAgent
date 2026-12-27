import type { ProviderFailureKind } from '../domain/index.js';

export interface ProviderErrorOptions {
  provider: string;
  httpStatus?: number | null;
  retryAfterSeconds?: number | null;
  /** Already sanitised (no secrets); safe to store and show. */
  providerMessage?: string | null;
  cause?: unknown;
}

/**
 * A failed provider call. The message never contains the credential, the request URL's query
 * string or the response body; `providerMessage` is the sanitised text the provider returned.
 */
export class ProviderError extends Error {
  readonly provider: string;
  readonly httpStatus: number | null;
  readonly retryAfterSeconds: number | null;
  readonly providerMessage: string | null;

  constructor(
    readonly kind: ProviderFailureKind,
    options: ProviderErrorOptions,
  ) {
    super(`Provider ${options.provider} call failed: ${kind}`, { cause: options.cause });
    this.name = 'ProviderError';
    this.provider = options.provider;
    this.httpStatus = options.httpStatus ?? null;
    this.retryAfterSeconds = options.retryAfterSeconds ?? null;
    this.providerMessage = options.providerMessage ?? null;
  }
}
