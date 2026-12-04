import { type ZodType, z } from 'zod';
import {
  classifyHttpStatus,
  type ProviderFailureKind,
  parseRetryAfter,
  sanitizeProviderMessage,
} from '../domain/index.js';
import { ProviderError } from './provider-error.js';
import type { ProviderMethod, ProviderTransport } from './transport.js';

export interface ProviderHttpCall<T> {
  method: ProviderMethod;
  /** Path on the provider's base URL, e.g. `/v2/account`. */
  path: string;
  query?: Readonly<Record<string, string | number | undefined>>;
  body?: unknown;
  /** Normalises the response (INTEGRATIONS.md §1.2): anything else is INVALID_RESPONSE. */
  schema: ZodType<T>;
}

export interface ProviderHttpOptions {
  provider: string;
  baseUrl: string;
  timeoutMs: number;
  /** Auth headers for the credential. */
  authHeaders: Readonly<Record<string, string>>;
  /** Auth query parameters, for providers that only take the key in the URL (redacted). */
  authQuery?: Readonly<Record<string, string>>;
  /** Pulls the provider's human-readable error text out of an error body. */
  errorMessage: (body: unknown) => string | null;
  /** Values to scrub from any provider message (the credential). */
  secrets: readonly string[];
  /** Provider-specific failure kind for an error answer (`null`: the generic HTTP mapping). */
  classifyFailure?: (
    status: number,
    body: unknown,
    retryAfter: string | null,
  ) => ProviderFailureKind | null;
}

/**
 * What an adapter gets for one attempt: typed JSON calls on its provider, with non-2xx answers
 * turned into ProviderErrors (kind, status, Retry-After, sanitised provider message).
 */
export class ProviderHttp {
  constructor(
    private readonly transport: ProviderTransport,
    private readonly options: ProviderHttpOptions,
  ) {}

  async json<T>(call: ProviderHttpCall<T>): Promise<T> {
    const url = new URL(call.path, this.options.baseUrl);
    for (const [k, v] of Object.entries(call.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const secretParams = Object.keys(this.options.authQuery ?? {});
    for (const [k, v] of Object.entries(this.options.authQuery ?? {})) url.searchParams.set(k, v);
    const res = await this.transport.send({
      method: call.method,
      url: url.href,
      ...(secretParams.length ? { secretParams } : {}),
      headers: this.options.authHeaders,
      ...(call.body === undefined ? {} : { body: call.body }),
      timeoutMs: this.options.timeoutMs,
    });
    const generic = classifyHttpStatus(res.status);
    const kind = generic
      ? (safeClassify(
          this.options.classifyFailure,
          res.status,
          res.body,
          res.header('retry-after'),
        ) ?? generic)
      : null;
    if (kind) {
      throw new ProviderError(kind, {
        provider: this.options.provider,
        httpStatus: res.status,
        retryAfterSeconds: parseRetryAfter(res.header('retry-after')),
        providerMessage: sanitizeProviderMessage(
          safeMessage(this.options.errorMessage, res.body),
          this.options.secrets,
        ),
      });
    }
    const parsed = call.schema.safeParse(res.body);
    if (!parsed.success) {
      throw new ProviderError('INVALID_RESPONSE', {
        provider: this.options.provider,
        httpStatus: res.status,
        providerMessage: 'The provider returned an unexpected response.',
        cause: z.prettifyError(parsed.error),
      });
    }
    return parsed.data;
  }
}

function safeClassify(
  classify: ProviderHttpOptions['classifyFailure'],
  status: number,
  body: unknown,
  retryAfter: string | null,
): ProviderFailureKind | null {
  if (!classify) return null;
  try {
    return classify(status, body, retryAfter);
  } catch {
    return null;
  }
}

function safeMessage(extract: (body: unknown) => string | null, body: unknown): string | null {
  try {
    return extract(body);
  } catch {
    return null;
  }
}
