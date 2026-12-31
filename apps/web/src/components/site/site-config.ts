// Public site configuration (ADR-0061). The contact address is the server setting `SUPPORT_EMAIL`
// (ADR-0072), not a value in this file.

export type ContactTopic = 'sales' | 'support' | 'privacy' | 'partnership';

export const CONTACT_TOPICS: ReadonlyArray<{
  value: ContactTopic;
  label: string;
}> = [
  { value: 'sales', label: 'Plans and pricing' },
  { value: 'support', label: 'Help with my workspace' },
  { value: 'privacy', label: 'Privacy or data request' },
  { value: 'partnership', label: 'Partnership' },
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
