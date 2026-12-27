import { COMMON_DKIM_SELECTORS, MAILBOX_PRESETS, type MailboxPresetKey } from '@lga/contracts';

// Mailbox addresses, consumer domains and preset lookups (ADR-0053). Pure.

export function normalizeMailboxAddress(address: string): string {
  return address.trim().toLowerCase();
}

export function addressDomain(address: string): string {
  const at = address.lastIndexOf('@');
  return normalizeMailboxAddress(address.slice(at + 1)).replace(/\.$/, '');
}

const CONSUMER: [RegExp, string][] = [
  [/^(gmail|googlemail)\.com$/, 'Google'],
  [/^(outlook|hotmail|live|msn|passport)\.[a-z.]+$/, 'Microsoft'],
  [/^(yahoo|ymail|rocketmail)\.[a-z.]+$/, 'Yahoo'],
  [/^(icloud|me|mac)\.com$/, 'Apple'],
  [/^(zoho|zohomail)\.(com|eu|in)$/, 'Zoho'],
  [/^aol\.com$/, 'AOL'],
  [/^(proton\.me|protonmail\.(com|ch))$/, 'Proton'],
  [/^gmx\.[a-z.]+$/, 'GMX'],
  [/^web\.de$/, 'WEB.DE'],
  [/^(fastmail\.(com|fm))$/, 'Fastmail'],
  [/^yandex\.[a-z.]+$/, 'Yandex'],
  [/^mail\.(com|ru)$/, 'Mail.com'],
  [/^(qq|163|126)\.com$/, 'your email provider'],
];

/**
 * Consumer mail domains (owner decision 2026-12-05): their DNS is the provider's, so the checks
 * show "Managed by …", count as passing and show no fix steps. null for business domains.
 */
export function consumerDomainProvider(domain: string): string | null {
  const d = domain.trim().toLowerCase().replace(/\.$/, '');
  for (const [pattern, label] of CONSUMER) if (pattern.test(d)) return label;
  return null;
}

/** The preset whose servers match these hosts, for SPF and DKIM expectations. */
export function presetForHosts(smtpHost: string): MailboxPresetKey | null {
  const host = smtpHost.toLowerCase();
  for (const preset of Object.values(MAILBOX_PRESETS)) {
    if (preset.key !== 'generic' && preset.smtp.host === host) return preset.key;
  }
  if (host.endsWith('.office365.com') || host.endsWith('.outlook.com')) return 'outlook_com';
  if (/^smtp\.zoho\.(eu|in|com\.au)$/.test(host)) return 'zoho';
  return null;
}

/** DKIM selectors to try, in order: the preset's, the user's, then the common ones (07 §9). */
export function dkimSelectorsToCheck(
  preset: MailboxPresetKey | null,
  userSelectors: readonly string[],
): string[] {
  const own = preset ? MAILBOX_PRESETS[preset].dkimSelectors : [];
  return [...new Set([...own, ...userSelectors, ...COMMON_DKIM_SELECTORS])].slice(0, 16);
}

/** Gmail shows app passwords in groups of four; the spaces are not part of the password. */
export function normalizeMailPassword(preset: MailboxPresetKey, password: string): string {
  return preset === 'gmail' ? password.replace(/\s+/g, '') : password;
}
