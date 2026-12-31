import type { DnsRecordKind } from './mailbox-dns.js';

// Copy-paste fix instructions for sending-domain records, per DNS host (PRD MBX-04 AC1, 07 §9).
// Pure data plus one builder, shared by the API (stored with the check) and the web UI.

export const DNS_HOST_KEYS = [
  'cloudflare',
  'godaddy',
  'namecheap',
  'squarespace',
  'hostinger',
  'other',
] as const;
export type DnsHostKey = (typeof DNS_HOST_KEYS)[number];

interface DnsHostGuide {
  label: string;
  /** How to reach the DNS record editor. */
  open: string;
  /** What to type in the "name/host" field for the root domain. */
  rootName: string;
  /** Whether the host field wants the name without the domain (`_dmarc`) or the full name. */
  relativeNames: boolean;
  note?: string;
}

export const DNS_HOSTS: Record<DnsHostKey, DnsHostGuide> = {
  cloudflare: {
    label: 'Cloudflare',
    open: 'Sign in to Cloudflare, pick the domain, then open DNS → Records → Add record.',
    rootName: '@',
    relativeNames: true,
  },
  godaddy: {
    label: 'GoDaddy',
    open: 'Sign in to GoDaddy, open My Products → Domains → your domain → DNS → Add New Record.',
    rootName: '@',
    relativeNames: true,
  },
  namecheap: {
    label: 'Namecheap',
    open: 'Sign in to Namecheap, open Domain List → Manage → Advanced DNS → Add New Record.',
    rootName: '@',
    relativeNames: true,
  },
  squarespace: {
    label: 'Squarespace (Google Domains)',
    open: 'Open Squarespace Domains, pick the domain, then DNS → DNS Settings → Add record.',
    rootName: '@',
    relativeNames: true,
  },
  hostinger: {
    label: 'Hostinger',
    open: 'Open hPanel → Domains → your domain → DNS / Nameservers → Manage DNS records.',
    rootName: '@',
    relativeNames: true,
  },
  other: {
    label: 'Other DNS host',
    open: 'Sign in where your domain’s DNS is hosted (often the registrar) and open the DNS record editor.',
    rootName: '@ (or leave the name empty)',
    relativeNames: true,
    note: 'Some hosts want the full name, for example _dmarc.example.com instead of _dmarc.',
  },
};

export interface DnsFixRecord {
  type: 'TXT' | 'MX';
  /** Name relative to the domain (`@`, `_dmarc`, `google._domainkey`). */
  name: string;
  /** The value to paste, or null when the mail provider generates it (DKIM). */
  value: string | null;
}

export interface DnsFix {
  kind: DnsRecordKind;
  summary: string;
  record: DnsFixRecord | null;
  steps: string[];
}

export interface DnsFixContext {
  domain: string;
  /** The SPF include of the mailbox provider, when known. */
  spfInclude: string | null;
  /** The domain's current SPF record, if there is exactly one (it is edited, not duplicated). */
  existingSpf: string | null;
  /** The DKIM selector the provider uses, when known. */
  dkimSelector: string | null;
  providerLabel: string | null;
}

/** Adds `include:<x>` to an SPF record before its `all` term, or builds a new one. */
export function suggestedSpf(existing: string | null, include: string | null): string {
  const inc = include ? `include:${include}` : null;
  if (!existing) return ['v=spf1', inc, '~all'].filter(Boolean).join(' ');
  const terms = existing.trim().split(/\s+/);
  const cleaned = terms.map((t) => (/^\+?all$/i.test(t) ? '~all' : t));
  if (inc && !cleaned.some((t) => t.toLowerCase() === inc.toLowerCase())) {
    const allIndex = cleaned.findIndex((t) => /^[~?-]?all$/i.test(t) || /^redirect=/i.test(t));
    if (allIndex === -1) cleaned.push(inc, '~all');
    else cleaned.splice(allIndex, 0, inc);
  }
  if (!cleaned.some((t) => /^[~?-]?all$/i.test(t) || /^redirect=/i.test(t))) cleaned.push('~all');
  return cleaned.join(' ');
}

/** The fix for one record kind, with steps for the chosen DNS host. */
export function dnsFix(kind: DnsRecordKind, host: DnsHostKey, ctx: DnsFixContext): DnsFix {
  const guide = DNS_HOSTS[host];
  const name = (relative: string) =>
    relative === '@'
      ? guide.rootName
      : guide.relativeNames
        ? relative
        : `${relative}.${ctx.domain}`;
  const add = (type: string, n: string, value: string) => [
    guide.open,
    `Type: ${type}. Name: ${n}. Value: ${value}`,
    'Save. DNS changes can take up to an hour to show; then press Re-check.',
    ...(guide.note ? [guide.note] : []),
  ];

  switch (kind) {
    case 'SPF': {
      const value = suggestedSpf(ctx.existingSpf, ctx.spfInclude);
      return {
        kind,
        summary: ctx.existingSpf
          ? 'Edit your existing SPF record. A domain must have exactly one.'
          : 'Add an SPF record so receivers know your provider may send for this domain.',
        record: { type: 'TXT', name: '@', value },
        steps: ctx.existingSpf
          ? [
              guide.open,
              `Find the TXT record at ${name('@')} that starts with v=spf1 and replace its value with: ${value}`,
              'Delete any second v=spf1 record.',
              'Save, then press Re-check.',
              ...(ctx.spfInclude
                ? []
                : ['Ask your mail provider which include it needs and add it before ~all.']),
            ]
          : [
              ...add('TXT', name('@'), value),
              ...(ctx.spfInclude
                ? []
                : ['Ask your mail provider which include it needs and add it before ~all.']),
            ],
      };
    }
    case 'DKIM': {
      const selector = ctx.dkimSelector;
      const provider = ctx.providerLabel ?? 'your email provider';
      return {
        kind,
        summary: `Turn on DKIM signing in ${provider}. It gives you the record to publish.`,
        record: selector ? { type: 'TXT', name: `${selector}._domainkey`, value: null } : null,
        steps: [
          `In the admin console of ${provider}, open the DKIM or email authentication settings and generate a key.`,
          guide.open,
          `Add the record ${provider} shows${selector ? ` (name ${name(`${selector}._domainkey`)})` : ''}. Some providers use a CNAME instead of TXT.`,
          `Back in ${provider}, press "Start authentication" or "Verify" if it has one, then press Re-check here.`,
          'If your provider uses a selector we do not check, add it under DKIM selectors.',
        ],
      };
    }
    case 'DMARC': {
      const value = 'v=DMARC1; p=none; adkim=r; aspf=r';
      return {
        kind,
        summary:
          'Add a DMARC record. Start with p=none, then move to quarantine once all mail passes.',
        record: { type: 'TXT', name: '_dmarc', value },
        steps: add('TXT', name('_dmarc'), value),
      };
    }
    case 'MX':
      return {
        kind,
        summary: 'Add the MX records of your mail provider so replies can reach you.',
        record: null,
        steps: [
          guide.open,
          `Add the MX records ${ctx.providerLabel ?? 'your email provider'} lists in its setup guide.`,
          'Save, then press Re-check.',
        ],
      };
  }
}
