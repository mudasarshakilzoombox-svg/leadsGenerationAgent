/**
 * Log redaction paths (pino `redact` syntax). Logs carry IDs, never personal data,
 * message content or secrets (docs/architecture/12-observability.md §2.2).
 */
export const REDACT_PATHS: readonly string[] = [
  'req.headers.cookie',
  'req.headers.authorization',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  '*.password',
  '*.currentPassword',
  '*.newPassword',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.apiKey',
  '*.secret',
  '*.credentials',
  '*.email',
  '*.emailAddress',
  '*.to',
  '*.from',
  '*.subject',
  '*.body',
  '*.bodyText',
  '*.bodyHtml',
  '*.content',
  '*.prompt',
  '*.completion',
  '*.firstName',
  '*.lastName',
  '*.fullName',
  '*.phone',
];

export const REDACTED = '[REDACTED]';

/** Paths whose last segment is a credential (unsubscribe links, ADR-0062). */
const TOKEN_PATH = /^((?:[a-z]+:\/\/[^/]+)?\/u\/)[^/?#]+/i;

/**
 * Strip the query string from a URL or path (query strings may carry tokens), and mask path
 * tokens such as `/u/{token}`, so neither reaches logs or error reports.
 */
export function stripQuery(url: string | undefined): string {
  if (!url) return '';
  const index = url.indexOf('?');
  const path = index === -1 ? url : url.slice(0, index);
  return path.replace(TOKEN_PATH, '$1[token]');
}
