import { type ZodType, z } from 'zod';
import {
  classifyHttpStatus,
  type ProviderFailureKind,
  parseRetryAfter,
  sanitizeProviderMessage,
} from '../domain/index.js';
import { ProviderError } from './provider-error.js';
import type { ProviderHttpResponse, ProviderMethod, ProviderTransport } from './transport.js';

export interface ProviderHttpCall<T> {
  method: ProviderMethod;
  /** Path on the provider's base URL, e.g. `/v2/account`. */
  path: string;
  query?: Readonly<Record<string, string | number | undefined>>;
  body?: unknown;
  /** Form-encoded body (OAuth token endpoints). Its values are scrubbed from provider messages. */
  form?: Readonly<Record<string, string>>;
  /** A raw text body (Graph's MIME send): never logged or echoed in an error. */
  text?: { contentType: string; data: string };
  /**
   * `false`: send without the credential's auth headers and query (OAuth token endpoints, where
   * the client authenticates in the form instead).
   */
  auth?: false;
  /** Extra request headers (e.g. Graph's `Prefer: odata.maxpagesize`). Never credentials. */
  headers?: Readonly<Record<string, string>>;
  /** Normalises the response (INTEGRATIONS.md §1.2): anything else is INVALID_RESPONSE. */
  schema: ZodType<T>;
}

/** A call whose successful answer is raw bytes (a mailbox's raw MIME, ADR-0063). */
export type ProviderBytesCall = Omit<
  ProviderHttpCall<unknown>,
  'schema' | 'body' | 'form' | 'text'
> & {
  /** Response size cap (default 1 MB). */
  maxBytes?: number;
};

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
    const res = await this.request(call, false, undefined);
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

  /** The raw body of a successful answer; errors map like `json`. */
  async bytes(call: ProviderBytesCall): Promise<Buffer> {
    const res = await this.request({ ...call, schema: z.unknown() }, true, call.maxBytes);
    return res.bytes ?? Buffer.alloc(0);
  }

  private async request(
    call: ProviderHttpCall<unknown>,
    raw: boolean,
    maxBytes: number | undefined,
  ): Promise<ProviderHttpResponse> {
    const url = new URL(call.path, this.options.baseUrl);
    for (const [k, v] of Object.entries(call.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const authed = call.auth !== false;
    const authQuery = authed ? (this.options.authQuery ?? {}) : {};
    const secretParams = Object.keys(authQuery);
    for (const [k, v] of Object.entries(authQuery)) url.searchParams.set(k, v);
    const res = await this.transport.send({
      method: call.method,
      url: url.href,
      ...(secretParams.length ? { secretParams } : {}),
      headers: { ...call.headers, ...(authed ? this.options.authHeaders : {}) },
      ...(call.body === undefined ? {} : { body: call.body }),
      ...(call.form === undefined ? {} : { form: call.form }),
      ...(call.text === undefined ? {} : { text: call.text }),
      timeoutMs: this.options.timeoutMs,
      ...(raw ? { raw: true } : {}),
      ...(maxBytes ? { maxBytes } : {}),
    });
    // Form values (client secret, code, refresh token) never reach a stored message either.
    const secrets = [
      ...this.options.secrets,
      ...Object.values(call.form ?? {}).filter((v) => v.length >= 8),
    ];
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
          secrets,
        ),
      });
    }
    return res;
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
