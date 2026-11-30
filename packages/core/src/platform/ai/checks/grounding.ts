/**
 * Token-overlap grounding (AIC-OUT-15): a claim is grounded in a text when at least `threshold`
 * of its meaningful tokens appear in that text. Deterministic and language-light: lower case,
 * NFKC, letters and digits only, a small English stop list, and a crude plural fold.
 */

const STOP_WORDS = new Set(
  'a an and are as at be by for from has have in is it its of on or our that the their this to we with you your'.split(
    ' ',
  ),
);

function fold(token: string): string {
  if (token.length > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1);
  return token;
}

export function tokenize(text: string): string[] {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .split(/[^\p{L}\p{N}%]+/u)
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t))
    .map(fold);
}

export function tokenSet(text: string): Set<string> {
  return new Set(tokenize(text));
}

/** Share of the claim's tokens present in the haystack (1 for a claim with no tokens). */
export function overlap(claim: string, haystack: Set<string>): number {
  const tokens = tokenize(claim);
  if (!tokens.length) return 1;
  return tokens.filter((t) => haystack.has(t)).length / tokens.length;
}

export const GROUNDING_THRESHOLD = 0.8;

export function isGrounded(claim: string, haystack: Set<string>, threshold = GROUNDING_THRESHOLD) {
  return overlap(claim, haystack) >= threshold;
}
