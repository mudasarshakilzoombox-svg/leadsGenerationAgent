// Public site configuration (ADR-0061). Contact addresses are placeholders until the owner sets
// the real ones; change them here only.

export const SITE_CONTACT = {
  general: 'hello@example.com',
  support: 'support@example.com',
  privacy: 'privacy@example.com',
  security: 'security@example.com',
} as const;

export type ContactTopic = 'sales' | 'support' | 'privacy' | 'partnership';

export const CONTACT_TOPICS: ReadonlyArray<{
  value: ContactTopic;
  label: string;
  to: string;
}> = [
  { value: 'sales', label: 'Plans and pricing', to: SITE_CONTACT.general },
  { value: 'support', label: 'Help with my workspace', to: SITE_CONTACT.support },
  { value: 'privacy', label: 'Privacy or data request', to: SITE_CONTACT.privacy },
  { value: 'partnership', label: 'Partnership', to: SITE_CONTACT.general },
];

export const SITE_NAV = [
  { href: '/#how-it-works', label: 'How it works' },
  { href: '/pricing', label: 'Pricing' },
  { href: '/security', label: 'Security' },
  { href: '/about', label: 'About' },
  { href: '/contact', label: 'Contact' },
] as const;

export const SITE_FOOTER = [
  {
    title: 'Product',
    links: [
      { href: '/#how-it-works', label: 'How it works' },
      { href: '/pricing', label: 'Pricing' },
      { href: '/security', label: 'Security' },
      { href: '/signup', label: 'Start a free trial' },
      { href: '/login', label: 'Sign in' },
    ],
  },
  {
    title: 'Company',
    links: [
      { href: '/about', label: 'About' },
      { href: '/contact', label: 'Contact' },
    ],
  },
  {
    title: 'Legal',
    links: [
      { href: '/privacy', label: 'Privacy' },
      { href: '/terms', label: 'Terms of Service' },
      { href: '/terms#acceptable-use', label: 'Acceptable use' },
    ],
  },
] as const;

/** Who each plan is for (PRD §8.1 "For" row). Marketing copy, not limits. */
export const PLAN_AUDIENCE = {
  trial: 'Try the whole flow on your own website',
  starter: 'Freelancers and solo founders',
  growth: 'Startups and sales teams',
  agency: 'Marketing and lead-gen agencies',
} as const;
