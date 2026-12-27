import { ProviderError } from '../provider-error.js';

// Shared pieces of the Graph and Gmail inbox readers (inbox sync, ADR-0063).

/** Raw messages above this are read as headers only (07 §7: 2 MB cap). */
export const MAX_RAW_MESSAGE_BYTES = 2 * 1024 * 1024;

/** The response cap was hit (ProviderHttpClient): the caller falls back to headers only. */
export function isTooLarge(error: unknown): boolean {
  return (
    error instanceof ProviderError &&
    error.kind === 'INVALID_RESPONSE' &&
    /too large/i.test(error.providerMessage ?? '')
  );
}

/** A header-only RFC 5322 message from a provider's header list. */
export function headerBlock(headers: readonly { name: string; value: string }[]): Buffer {
  const lines = headers
    .filter((h) => /^[!-9;-~]{1,100}$/.test(h.name))
    .slice(0, 500)
    .map((h) => `${h.name}: ${h.value.replace(/[\r\n]+/g, ' ').slice(0, 4_000)}`);
  return Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'utf8');
}

/** Oldest first; unknown times last, in the provider's order. */
export function byArrival<T extends { receivedAt: Date | null }>(list: T[]): T[] {
  return list
    .map((m, i) => ({ m, i }))
    .sort(
      (a, b) =>
        (a.m.receivedAt?.getTime() ?? Number.MAX_SAFE_INTEGER) -
          (b.m.receivedAt?.getTime() ?? Number.MAX_SAFE_INTEGER) || a.i - b.i,
    )
    .map(({ m }) => m);
}
