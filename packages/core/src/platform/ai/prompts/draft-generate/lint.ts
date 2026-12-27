/**
 * Draft quality checks (PRD CAM-05, AIC-OUT-04 to 10, ADR-0058). Pure and deterministic: the same
 * rules check the Copywriter's output (inside the AI pipeline) and every human edit (the drafts
 * service), so a draft can never be approved with a blocking issue whoever wrote it.
 *
 * BLOCK issues stop approval until the text is fixed; WARN issues are shown and acknowledged by
 * approving. Workspaces cannot switch rules off (15 §10).
 */

export type LintSeverity = 'BLOCK' | 'WARN';

export const LINT_CODES = [
  'SUBJECT_EMPTY',
  'BODY_EMPTY',
  'SUBJECT_TOO_LONG',
  'BODY_TOO_LONG',
  'PLACEHOLDER',
  'LINK_NOT_ALLOWED',
  'CONTACT_DATA',
  'UNSUPPORTED_CLAIM',
  'BANNED_PHRASE',
  'SPAM_PHRASE',
  'MISSING_SIGNATURE',
  'NO_PERSONALISATION',
  'HTML_REMOVED',
  'FOOTER_TEXT',
] as const;
export type LintCode = (typeof LINT_CODES)[number];

export interface LintIssue {
  code: LintCode;
  severity: LintSeverity;
  message: string;
  /** The offending text, so the review screen can highlight it (OUT-08 "shows the phrase"). */
  excerpt?: string;
}

/** The AIC check each lint code reports under. */
export const LINT_CHECK_IDS: Record<LintCode, string> = {
  SUBJECT_EMPTY: 'AIC-OUT-04',
  BODY_EMPTY: 'AIC-OUT-04',
  SUBJECT_TOO_LONG: 'AIC-OUT-04',
  BODY_TOO_LONG: 'AIC-OUT-04',
  PLACEHOLDER: 'AIC-OUT-05',
  LINK_NOT_ALLOWED: 'AIC-OUT-06',
  CONTACT_DATA: 'AIC-OUT-07',
  UNSUPPORTED_CLAIM: 'AIC-OUT-08',
  BANNED_PHRASE: 'AIC-OUT-09',
  SPAM_PHRASE: 'AIC-OUT-09',
  MISSING_SIGNATURE: 'CAM-05',
  NO_PERSONALISATION: 'CAM-05',
  HTML_REMOVED: 'AIC-OUT-10',
  FOOTER_TEXT: 'AIC-OUT-10',
};

/** Subject limit (CAM-05 AC1). */
export const MAX_SUBJECT_CHARS = 60;
/** Default body limit for cold steps (CAM-05 AC1); configurable up to 250 (15 OUT-04). */
export const DEFAULT_MAX_BODY_WORDS = 150;
export const MAX_BODY_WORDS_LIMIT = 250;

export interface LintContext {
  maxSubjectChars?: number;
  maxBodyWords?: number;
  /** Hosts a link may point to (the business profile domain, the booking link host, …). */
  allowedDomains: readonly string[];
  /** Email addresses and phone numbers the email may contain (the sender's own). */
  allowedContacts: readonly string[];
  /**
   * Text that supports claims: proof points, offerings, the business profile's own statements and
   * the facts the draft cites (OUT-08). A number, customer name, award or guarantee in the draft
   * must appear here.
   */
  evidence: readonly string[];
  /** brand_voice.avoidPhrases (OUT-09 BLOCK). */
  bannedPhrases: readonly string[];
  /** The sender's signature block (CAM-05 "missing signature"), or the sender's name. */
  signature: string | null;
  senderName: string | null;
  /** Personalisation anchors: the lead's first name, company, and facts the draft uses. */
  firstName: string | null;
  companyName: string | null;
  factsUsed: number;
  /** The text had HTML that was removed before linting (OUT-10). */
  htmlRemoved?: boolean;
}

export interface DraftText {
  subject: string;
  body: string;
}

// ------------------------------------------------------------------ text helpers

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();
const lower = (s: string) => collapse(s).toLowerCase();

/** Plain text only (OUT-10): tags removed, entities decoded, at most one blank line in a row. */
export function toPlainText(text: string): { text: string; htmlRemoved: boolean } {
  const htmlRemoved = /<\/?[a-z][^>]*>/i.test(text);
  const plain = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*/gi, '\n\n')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text: plain, htmlRemoved };
}

export function wordCount(text: string): number {
  const words = collapse(text).match(/\S+/g);
  return words ? words.length : 0;
}

/** The body without the signature block, so the signature never counts as claims or words. */
function withoutSignature(body: string, signature: string | null): string {
  if (!signature?.trim()) return body;
  const sig = signature.trim();
  const at = body.lastIndexOf(sig);
  return at >= 0 ? body.slice(0, at) + body.slice(at + sig.length) : body;
}

// ------------------------------------------------------------------ placeholders (OUT-05)

const PLACEHOLDER_PATTERNS: RegExp[] = [
  /\{\{[^}]*\}\}/,
  /\{[A-Za-z_][\w ]{0,30}\}/,
  /\[(?:first ?name|last ?name|name|company|company name|title|your name|sender|insert[^\]]*|link|date|x+)\]/i,
  /<(?:first ?name|last ?name|name|company|company name|title|your name|insert[^>]*)>/i,
  /\b(?:INSERT|TODO|TBD|FIXME|LOREM IPSUM)\b/,
  /\bXX+\b/,
];

function placeholders(text: string): string[] {
  const found: string[] = [];
  for (const pattern of PLACEHOLDER_PATTERNS) {
    const match = pattern.exec(text);
    if (match) found.push(match[0]);
  }
  return found;
}

// ------------------------------------------------------------------ links (OUT-06)

const SHORTENERS = new Set([
  'bit.ly',
  't.co',
  'tinyurl.com',
  'goo.gl',
  'ow.ly',
  'buff.ly',
  'is.gd',
  'rb.gy',
  'cutt.ly',
  'shorturl.at',
  'lnkd.in',
  'rebrand.ly',
  'tiny.cc',
]);
const TLDS =
  'com|io|co|net|org|ai|app|dev|ly|me|so|xyz|info|biz|us|uk|de|fr|eu|ca|au|in|nl|es|it|se|ch|at|be|dk|no|fi|pl|pt|ie|nz|sg|tech|cloud|link|site|online|store|shop|page|to|gg|tv|fm';
const URL_PATTERN = /\b(?:https?:\/\/|www\.)[^\s<>()"']+/gi;
const BARE_DOMAIN = new RegExp(
  `(?<![@\\w.-])((?:[a-z0-9-]+\\.)+(?:${TLDS}))(?![\\w-])(?:/[^\\s<>()"']*)?`,
  'gi',
);
const SCHEME_PATTERN = /\b(?:javascript|data|vbscript|file):/i;

function hostOf(raw: string): string | null {
  const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    return new URL(candidate.replace(/[.,;:!?)]+$/, '')).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Domain list → normalised hosts (lower case, no "www."). */
export function normaliseDomains(domains: readonly string[]): string[] {
  return domains
    .map((d) => hostOf(d.trim()) ?? '')
    .map((h) => h.replace(/^www\./, ''))
    .filter(Boolean);
}

function hostAllowed(host: string, allowed: readonly string[]): boolean {
  const h = host.replace(/^www\./, '');
  return allowed.some((a) => h === a || h.endsWith(`.${a}`));
}

function disallowedLinks(text: string, allowedDomains: readonly string[]): string[] {
  const allowed = normaliseDomains(allowedDomains);
  const bad: string[] = [];
  const seen = new Set<string>();
  const consider = (raw: string) => {
    const host = hostOf(raw);
    const key = (host ?? raw).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (!host) return void bad.push(raw);
    const ipLiteral = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
    if (ipLiteral || SHORTENERS.has(host.replace(/^www\./, '')) || !hostAllowed(host, allowed))
      bad.push(raw.replace(/[.,;:!?)]+$/, ''));
  };
  for (const m of text.matchAll(URL_PATTERN)) consider(m[0]);
  const withoutUrls = text.replace(URL_PATTERN, ' ');
  for (const m of withoutUrls.matchAll(BARE_DOMAIN)) consider(m[0]);
  const scheme = SCHEME_PATTERN.exec(text);
  if (scheme) bad.push(scheme[0]);
  return bad;
}

// ------------------------------------------------------------------ contact data (OUT-07)

const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE_PATTERN = /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{1,4}\)[\s.-]?)?\d[\d\s.-]{6,}\d/g;
const digits = (s: string) => s.replace(/\D/g, '');

function foreignContacts(text: string, allowed: readonly string[]): string[] {
  const allowedEmails = new Set(allowed.filter((a) => a.includes('@')).map((a) => lower(a)));
  const allowedPhones = new Set(
    allowed
      .filter((a) => !a.includes('@'))
      .map(digits)
      .filter(Boolean),
  );
  const bad: string[] = [];
  for (const m of text.matchAll(EMAIL_PATTERN)) if (!allowedEmails.has(lower(m[0]))) bad.push(m[0]);
  for (const m of text.matchAll(PHONE_PATTERN)) {
    const d = digits(m[0]);
    // 7+ digits with separators looks like a phone number; years and amounts are shorter.
    if (d.length >= 8 && !allowedPhones.has(d)) bad.push(m[0].trim());
  }
  return bad;
}

// ------------------------------------------------------------------ claims (OUT-08)

/** "a 15-minute call": short meeting lengths are an ask, not a claim. */
const MEETING_LENGTH = /\b\d{1,2}[- ]?(?:min|mins|minute|minutes)\b/gi;
const NUMBER_CLAIM =
  /(?:[$€£¥]\s?\d[\d,.]*\s?(?:k|m|bn|million|billion)?\b|\b\d[\d,.]*\s?(?:%|percent\b|x\b|k\b|m\b|bn\b|million\b|billion\b)|\b\d{2,}[\d,.]*\b)/gi;
const NAMED_CUSTOMERS =
  /\b(?:[Cc]ustomers|[Cc]lients|[Cc]ompanies|[Tt]eams|[Bb]rands|[Bb]usinesses|[Oo]rgani[sz]ations)\s+(?:like|such as|including)\s+([A-Z][\w&.'-]*(?:\s+(?:[A-Z][\w&.'-]*|&|and))*)/g;
const TRUSTED_BY =
  /\b(?:[Tt]rusted by|[Uu]sed by|[Rr]elied on by|[Cc]hosen by|[Ww]e work with|[Ww]e worked with|[Ww]orking with)\s+([A-Z][\w&.'-]*(?:\s+(?:[A-Z][\w&.'-]*|&|and))*)/g;
const AWARD =
  /\b(?:award[- ]winning|awards?|#1|no\. ?1|number one|best[- ]in[- ]class|industry[- ]leading|market[- ]leading|world[- ]class|top[- ]rated)\b/gi;
const GUARANTEE = /\b(?:guarantee[ds]?|guaranteeing|risk[- ]free|money[- ]back|no[- ]risk)\b/gi;

const normaliseNumber = (s: string) =>
  s
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/percent/, '%')
    .replace(/,(?=\d{3}\b)/g, '');

function unsupportedClaims(text: string, evidence: string): string[] {
  const ev = lower(evidence);
  const evNumbers = new Set(
    [...ev.replace(/,(?=\d{3}\b)/g, '').matchAll(/\d[\d.]*/g)].map((m) => m[0]),
  );
  const claims: string[] = [];
  // Contact details and links are checked by OUT-06/07, never as claims.
  const scrubbed = text
    .replace(EMAIL_PATTERN, ' ')
    .replace(URL_PATTERN, ' ')
    .replace(PHONE_PATTERN, (m) => (digits(m).length >= 8 ? ' ' : m))
    .replace(MEETING_LENGTH, ' ');
  for (const m of scrubbed.matchAll(NUMBER_CLAIM)) {
    const raw = m[0].trim();
    // Years on their own ("in 2026") are dates, not claims; anything else needs evidence.
    if (/^(?:19|20)\d{2}$/.test(raw)) continue;
    const core = normaliseNumber(raw).match(/\d[\d.]*/)?.[0];
    if (!core || evNumbers.has(core) || ev.includes(normaliseNumber(raw))) continue;
    claims.push(raw);
  }
  for (const pattern of [NAMED_CUSTOMERS, TRUSTED_BY]) {
    for (const m of text.matchAll(pattern)) {
      const names = (m[1] ?? '')
        .split(/\s*(?:,|&|\band\b)\s*/)
        .map((n) => n.trim())
        .filter((n) => n.length > 1);
      const missing = names.filter((n) => !ev.includes(n.toLowerCase()));
      if (missing.length) claims.push(m[0].trim());
    }
  }
  for (const pattern of [AWARD, GUARANTEE]) {
    for (const m of text.matchAll(pattern)) {
      // "award-winning" is backed by any award in the evidence; other phrases by themselves.
      const phrase = m[0].toLowerCase().replace(/[- ]/g, ' ');
      const needle = phrase.includes('award') ? 'award' : phrase.replace(/s$/, '');
      if (!ev.replace(/-/g, ' ').includes(needle)) claims.push(m[0]);
    }
  }
  return [...new Set(claims)];
}

// ------------------------------------------------------------------ spam phrases (OUT-09 WARN)

/** Classic spam-filter triggers. Deliberately short: a match is a warning, not a block. */
export const SPAM_PHRASES = [
  'act now',
  'limited time',
  'limited offer',
  'urgent',
  'click here',
  'click below',
  'buy now',
  'order now',
  'once in a lifetime',
  'no obligation',
  'no strings attached',
  'special promotion',
  'exclusive deal',
  'earn money',
  'make money',
  'extra cash',
  'free money',
  'winner',
  'congratulations',
  'dear friend',
  'amazing offer',
  'incredible deal',
  'best price',
  'lowest price',
  '100% free',
  'totally free',
  'cash bonus',
  'double your',
  'increase sales fast',
  'what are you waiting for',
  'apply now',
  'sign up free',
  'this is not spam',
  'not junk',
  'unsecured credit',
  'miracle',
];

function spamPhrases(text: string): string[] {
  const t = lower(text);
  const hits = SPAM_PHRASES.filter((p) => new RegExp(`\\b${escapeRe(p)}\\b`).test(t));
  if (/!{2,}/.test(text)) hits.push('!!');
  const shouting = text.match(/\b[A-Z]{4,}\b/g)?.filter((w) => !/^(?:[A-Z]{2,5}S?)$/.test(w));
  if (shouting?.length) hits.push(shouting[0]!);
  return hits;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ------------------------------------------------------------------ the lint

export function lintDraft(draft: DraftText, ctx: LintContext): LintIssue[] {
  const issues: LintIssue[] = [];
  const add = (code: LintCode, severity: LintSeverity, message: string, excerpt?: string) =>
    issues.push({ code, severity, message, ...(excerpt ? { excerpt } : {}) });

  const subject = draft.subject.trim();
  const body = draft.body.trim();
  const maxSubject = ctx.maxSubjectChars ?? MAX_SUBJECT_CHARS;
  const maxWords = Math.min(ctx.maxBodyWords ?? DEFAULT_MAX_BODY_WORDS, MAX_BODY_WORDS_LIMIT);
  const both = `${subject}\n${body}`;
  const content = withoutSignature(body, ctx.signature);

  // Length (OUT-04)
  if (!subject) add('SUBJECT_EMPTY', 'BLOCK', 'Add a subject line.');
  else if (subject.length > maxSubject)
    add(
      'SUBJECT_TOO_LONG',
      'BLOCK',
      `Subject is ${subject.length} characters; keep it to ${maxSubject}.`,
    );
  if (!body) add('BODY_EMPTY', 'BLOCK', 'Add the email text.');
  else {
    const words = wordCount(content);
    if (words > maxWords)
      add('BODY_TOO_LONG', 'BLOCK', `The email is ${words} words; keep it to ${maxWords}.`);
  }

  // Placeholders (OUT-05)
  for (const p of placeholders(both))
    add('PLACEHOLDER', 'BLOCK', 'Replace the placeholder with real text.', p);

  // Links (OUT-06)
  for (const link of disallowedLinks(both, ctx.allowedDomains))
    add(
      'LINK_NOT_ALLOWED',
      'BLOCK',
      'Links may only point to your own website or booking link.',
      link,
    );

  // Contact data (OUT-07)
  for (const c of foreignContacts(content.concat('\n', subject), ctx.allowedContacts))
    add(
      'CONTACT_DATA',
      'BLOCK',
      'Only your own email address or phone number may appear in the email.',
      c,
    );

  // Unsupported claims (OUT-08)
  // The lead's own name and company are never claims ("3M", "Studio 54").
  const evidence = [...ctx.evidence, ctx.companyName ?? '', ctx.firstName ?? ''].join('\n');
  for (const claim of unsupportedClaims(`${subject}\n${content}`, evidence))
    add(
      'UNSUPPORTED_CLAIM',
      'BLOCK',
      'This claim is not in your business profile, offerings, proof points or the cited facts.',
      claim,
    );

  // Brand voice: phrases to avoid (OUT-09 BLOCK)
  const text = lower(both);
  for (const phrase of ctx.bannedPhrases) {
    const p = lower(phrase);
    if (p && text.includes(p))
      add('BANNED_PHRASE', 'BLOCK', 'Your brand voice says to avoid this phrase.', phrase.trim());
  }

  // Spam phrases (OUT-09 WARN)
  for (const s of spamPhrases(both))
    add('SPAM_PHRASE', 'WARN', 'Spam filters may flag this wording.', s);

  // Footer and unsubscribe are added at send time, never written in the draft (OUT-10)
  if (/\b(unsubscribe|opt[- ]out|privacy (?:notice|policy))\b/i.test(body))
    add(
      'FOOTER_TEXT',
      'WARN',
      'The unsubscribe link and footer are added automatically; remove them from the text.',
    );
  if (ctx.htmlRemoved)
    add('HTML_REMOVED', 'WARN', 'Formatting was removed: emails are sent as plain text.');

  // Signature (CAM-05 AC1)
  const signatureLine = ctx.signature
    ?.split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  const anchor = signatureLine ?? ctx.senderName?.trim();
  if (body && anchor && !lower(body).includes(lower(anchor)))
    add('MISSING_SIGNATURE', 'WARN', 'End the email with your signature.');

  // Personalisation (prompt pack: "missing personalisation")
  const personal =
    ctx.factsUsed > 0 ||
    (ctx.firstName?.trim() && text.includes(lower(ctx.firstName))) ||
    (ctx.companyName?.trim() && text.includes(lower(ctx.companyName)));
  if (body && !personal)
    add(
      'NO_PERSONALISATION',
      'WARN',
      "Mention the lead's name, company or a fact about them so the email reads personal.",
    );

  return issues;
}

export function hasBlocking(issues: readonly LintIssue[]): boolean {
  return issues.some((i) => i.severity === 'BLOCK');
}
