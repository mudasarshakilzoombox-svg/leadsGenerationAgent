// Masking and message hygiene for provider credentials (SECURITY §6, TM-12). Pure.

/** The only part of a key ever shown: its last 4 characters (PRD DISC-01 AC1). */
export function secretHint(secret: string): string {
  const trimmed = secret.trim();
  return trimmed.slice(-4);
}

const MAX_MESSAGE = 300;

/**
 * A provider's error text, safe to store and show: every occurrence of the secret (and any long
 * token-looking run) is removed, control characters are dropped and the length is capped.
 * Providers sometimes echo the key back; it must never reach the database, logs or the UI.
 */
export function sanitizeProviderMessage(
  message: string | null | undefined,
  secrets: readonly string[] = [],
): string | null {
  if (!message) return null;
  let text = String(message);
  for (const secret of secrets) {
    const s = secret.trim();
    if (s.length >= 4) text = text.split(s).join('[redacted]');
  }
  text = text
    // Anything that looks like an API key or bearer token (24+ word characters).
    .replace(/[\w-]{24,}/g, '[redacted]')
    // Control characters (C0, DEL, C1).
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  return text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE - 1)}…` : text;
}
