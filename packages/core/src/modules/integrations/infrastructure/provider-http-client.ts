import { ProviderError } from './provider-error.js';
import type { ProviderHttpResponse, ProviderRequest, ProviderTransport } from './transport.js';

const MAX_BODY_BYTES = 1024 * 1024;

export interface ProviderHttpClientOptions {
  provider: string;
  /** Exact host names this provider may be called on (no wildcards). */
  hosts: readonly string[];
  userAgent: string;
  maxBodyBytes?: number;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
}

/**
 * The provider HTTP client for fixed provider hosts (AGENTS.md rule 9, ADR-0044). It is not
 * SafeFetch: provider URLs are constants from the provider registry, not user input, and the
 * calls need POST and auth headers. It still refuses anything unexpected:
 * - https only, and only to the provider's allow-listed hosts;
 * - no redirects (a provider API that redirects is treated as unavailable);
 * - a hard timeout and a 1 MB response cap.
 * Bodies are JSON, or form-encoded for OAuth token endpoints (never in an error or a log).
 * It never logs; the caller records ids and outcomes only.
 */
export class ProviderHttpClient implements ProviderTransport {
  private readonly hosts: ReadonlySet<string>;
  private readonly maxBodyBytes: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: ProviderHttpClientOptions) {
    this.hosts = new Set(options.hosts.map((h) => h.toLowerCase()));
    this.maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
    // The only use of the global fetch in backend code: the URL is checked against a fixed
    // allow-list above, so this is not a user-influenced fetch (that goes through SafeFetch).
    // eslint-disable-next-line no-restricted-globals
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** Throws unless the URL is https on an allow-listed host. */
  assertAllowed(rawUrl: string): URL {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw this.refused('invalid URL');
    }
    if (url.protocol !== 'https:') throw this.refused('non-https URL');
    if (url.username || url.password) throw this.refused('credentials in URL');
    if (!this.hosts.has(url.hostname.toLowerCase())) throw this.refused('host not allow-listed');
    return url;
  }

  async send(request: ProviderRequest): Promise<ProviderHttpResponse> {
    const url = this.assertAllowed(request.url);
    const headers: Record<string, string> = {
      accept: 'application/json',
      'user-agent': this.options.userAgent,
      ...request.headers,
    };
    let body: string | undefined;
    if (request.form !== undefined) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(request.form).toString();
    } else if (request.text !== undefined) {
      headers['content-type'] = request.text.contentType;
      body = request.text.data;
    } else if (request.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(request.body);
    }
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: request.method,
        headers,
        ...(body === undefined ? {} : { body }),
        redirect: 'manual',
        signal: AbortSignal.timeout(request.timeoutMs),
      });
    } catch (error) {
      const timedOut =
        error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new ProviderError(timedOut ? 'TIMEOUT' : 'UNAVAILABLE', {
        provider: this.options.provider,
        cause: request.secretParams?.length
          ? redactedCause(error, url, request.secretParams)
          : error,
      });
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      throw new ProviderError('UNAVAILABLE', {
        provider: this.options.provider,
        httpStatus: res.status,
        providerMessage: 'The provider answered with a redirect.',
      });
    }
    const bytes = await this.readCapped(res, request.maxBytes ?? this.maxBodyBytes);
    let parsed: unknown = null;
    // Raw answers (MIME) are not JSON when they succeed; an error answer still is.
    if (bytes.length && (!request.raw || res.status >= 300)) {
      try {
        parsed = JSON.parse(bytes.toString('utf8'));
      } catch {
        parsed = null;
      }
    }
    return {
      status: res.status,
      header: (name) => res.headers.get(name),
      body: parsed,
      ...(request.raw ? { bytes } : {}),
    };
  }

  private async readCapped(res: Response, max: number): Promise<Buffer> {
    const declared = Number(res.headers.get('content-length') ?? '0');
    if (declared > max) {
      await res.body?.cancel().catch(() => undefined);
      throw this.tooLarge();
    }
    if (!res.body) return Buffer.alloc(0);
    const reader: ReadableStreamDefaultReader<Uint8Array> = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => undefined);
        throw this.tooLarge();
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  }

  private refused(reason: string): ProviderError {
    return new ProviderError('BAD_REQUEST', {
      provider: this.options.provider,
      providerMessage: `Request refused: ${reason}.`,
    });
  }

  private tooLarge(): ProviderError {
    return new ProviderError('INVALID_RESPONSE', {
      provider: this.options.provider,
      providerMessage: 'The provider response was too large.',
    });
  }
}

/**
 * A network error's text can quote the URL; when the URL carries a key (query auth), keep only
 * the error name and a message with the key replaced.
 */
export function redactedCause(error: unknown, url: URL, secretParams: readonly string[]): Error {
  const safe = new URL(url.href);
  const secrets: string[] = [];
  for (const name of secretParams) {
    const value = safe.searchParams.get(name);
    if (value) secrets.push(value);
    if (safe.searchParams.has(name)) safe.searchParams.set(name, 'REDACTED');
  }
  let message = error instanceof Error ? error.message : 'request failed';
  message = message.replaceAll(url.href, safe.href);
  for (const secret of secrets) message = message.replaceAll(secret, 'REDACTED');
  const out = new Error(message);
  out.name = error instanceof Error ? error.name : 'Error';
  return out;
}
