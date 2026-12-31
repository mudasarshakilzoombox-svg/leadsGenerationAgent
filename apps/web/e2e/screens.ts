// Every screen of the app, once (P6.2, docs/reviews/UX-PASS.md). `screens.test.ts` compares this
// list with the page files, so a new page cannot be left out of the quality pass.
import type { Page } from '@playwright/test';
import { SEED, SEED_ID as ID } from './seed';

export type Viewer = 'anyone' | 'owner' | 'admin';

export interface Screen {
  /** Used for test names, report rows and screenshot files. */
  id: string;
  /** The page file's route below `src/app`, route groups removed. */
  route: string;
  path: string;
  viewer: Viewer;
  /** Brings a tab, dialog or sheet up after the page has loaded. */
  open?: (page: Page) => Promise<void>;
  /** Desktop-only pages (PRD §10.2) are checked from this width. */
  minWidth?: number;
  /** Expected console errors, e.g. the 4xx behind an "invalid link" page. */
  allow?: RegExp[];
  /** The page has nothing of its own to look at: only where it leads is checked. */
  redirectsTo?: RegExp;
  /** Shows loading states on purpose, so do not wait for them to end. */
  busy?: boolean;
}

const W = `/${SEED.workspace}`;
const ws = (id: string, route: string, path: string, more: Partial<Screen> = {}): Screen => ({
  id,
  route: `/[workspaceSlug]${route}`,
  path: `${W}${path}`,
  viewer: 'owner',
  ...more,
});
const pub = (id: string, route: string, path = route, more: Partial<Screen> = {}): Screen => ({
  id,
  route,
  path,
  viewer: 'anyone',
  ...more,
});
const admin = (id: string, route: string, path: string): Screen => ({
  id: `admin-${id}`,
  route,
  path,
  viewer: 'admin',
  minWidth: 1024,
});
const tab = (name: string | RegExp) => async (page: Page) => {
  await page.getByRole('tab', { name }).click();
};
const button = (name: string | RegExp) => async (page: Page) => {
  await page
    .getByRole('main')
    .getByRole('button', { name })
    .filter({ visible: true })
    .first()
    .click();
  await page.getByRole('dialog').waitFor();
};

export const SCREENS: Screen[] = [
  pub('home', '/'),
  pub('pricing', '/pricing'),
  pub('about', '/about'),
  pub('contact', '/contact'),
  pub('privacy', '/privacy'),
  pub('terms', '/terms'),
  pub('security', '/security'),
  pub('login', '/login'),
  pub('signup', '/signup'),
  pub('forgot-password', '/forgot-password'),
  pub('reset-password', '/reset-password', '/reset-password?token=not-a-token'),
  pub('verify-email', '/verify-email', '/verify-email?token=not-a-token', { allow: [/4\d\d/] }),
  pub('email-confirm', '/email/confirm', '/email/confirm?token=not-a-token', { allow: [/4\d\d/] }),
  pub('email-revert', '/email/revert', '/email/revert?token=not-a-token', { allow: [/4\d\d/] }),
  pub('invitation', '/invitations/accept', '/invitations/accept?token=not-a-token', {
    allow: [/4\d\d/],
  }),
  pub('login-link', '/login/link', '/login/link', { allow: [/404/] }),
  pub('login-link-confirm', '/login/link/confirm', '/login/link/confirm?token=not-a-token', {
    allow: [/4\d\d/],
  }),
  pub('not-found', '/not-found', '/no/such/page', { allow: [/404/] }),
  pub('dev-states', '/dev/states', undefined, { busy: true }),

  { id: 'app-entry', route: '/app', path: '/app', viewer: 'owner', redirectsTo: /\/acme-growth$/ },
  // Someone with one workspace goes straight to it unless they are adding another.
  { id: 'workspaces', route: '/workspaces', path: '/workspaces?create=1', viewer: 'owner' },
  {
    id: 'workspace-create',
    route: '/workspaces',
    path: '/workspaces?create=1',
    viewer: 'owner',
  },
  ws('dashboard', '', ''),
  ws('onboarding', '/onboarding', '/onboarding'),
  ws('business-profiles', '/business-profiles', '/business-profiles'),
  ws('business-profile-new', '/business-profiles/new', '/business-profiles/new'),
  ws('business-profile', '/business-profiles/[profileId]', `/business-profiles/${ID.profile}`),
  ws('icp-list', '/icp', '/icp'),
  ws('icp-editor', '/icps/[icpId]', `/icps/${ID.icp}`),
  ws('find-leads', '/find-leads', '/find-leads'),
  ws('discover', '/find-leads/discover', '/find-leads/discover'),
  ws('discovery-run', '/find-leads/runs/[runId]', '/find-leads/runs/{run}'),
  ws('import', '/find-leads/import', '/find-leads/import'),
  ws('import-progress', '/find-leads/imports/[importId]', '/find-leads/imports/{import}'),
  ws('companies', '/companies', '/companies'),
  ws('company', '/companies/[companyId]', `/companies/${ID.company}`),
  ws('contacts', '/contacts', '/contacts'),
  ws('contacts-no-results', '/contacts', '/contacts', {
    open: async (page) => {
      await page.getByRole('searchbox').first().fill('zzz-nobody');
      await page
        .getByText(/No .*match|No results/i)
        .first()
        .waitFor();
    },
  }),
  ws('contact-add', '/contacts', '/contacts', { open: button(/Add contact/) }),
  ws('contact-detail', '/contacts/[contactId]', `/contacts/${ID.contact}`),
  ws('lead-lists', '/lead-lists', '/lead-lists'),
  ws('lead-list', '/lead-lists/[listId]', `/lead-lists/${ID.list}`),
  ws('campaigns', '/campaigns', '/campaigns'),
  ws('campaign-new', '/campaigns/new', '/campaigns/new'),
  ws('campaign-new-steps', '/campaigns/new', '/campaigns/new?mode=step'),
  ws('campaign', '/campaigns/[campaignId]', `/campaigns/${ID.campaign}`),
  ws('campaign-edit', '/campaigns/[campaignId]/edit', `/campaigns/${ID.campaign}/edit`),
  ws('campaign-review', '/campaigns/[campaignId]/review', `/campaigns/${ID.campaign}/review`),
  ws('campaign-approvals', '/campaigns/approvals', '/campaigns/approvals'),
  ws('sequences', '/sequences', '/sequences'),
  ws('inbox', '/inbox', '/inbox'),
  ws('inbox-thread', '/inbox', '/inbox', {
    open: async (page) => {
      await page.getByRole('button', { name: 'All', exact: true }).first().click();
      await page
        .getByRole('button', { name: /Response times at Globex/ })
        .first()
        .click();
    },
  }),
  ws('sent', '/sent', '/sent'),
  ws('meetings', '/meetings', '/meetings'),
  ws('meeting-log', '/meetings', '/meetings', { open: button(/Log (a )?meeting/) }),
  ws('integrations', '/integrations', '/integrations'),
  ws('analytics', '/analytics', '/analytics'),
  ws('analytics-deliverability', '/analytics/deliverability', '/analytics/deliverability'),
  ws('analytics-usage', '/analytics/usage', '/analytics/usage'),
  ws('campaign-report', '/analytics/campaigns/[campaignId]', `/analytics/campaigns/${ID.campaign}`),
  ws('billing', '/billing', '/billing'),
  ws('billing-return', '/billing/return', '/billing/return?checkout=unknown', { allow: [/4\d\d/] }),
  ws('settings', '/settings', '/settings'),
  ws('settings-team', '/settings', '/settings', { open: tab('Team') }),
  ws('settings-sessions', '/settings', '/settings', { open: tab('Sessions') }),
  ws('settings-profile', '/settings', '/settings', { open: tab('Profile') }),
  ws('audit-log', '/settings/audit-log', '/settings/audit-log'),
  ws('compliance', '/settings/compliance', '/settings/compliance'),
  ws('compliance-countries', '/settings/compliance', '/settings/compliance', {
    open: tab(/Country/),
  }),
  ws('compliance-requests', '/settings/compliance', '/settings/compliance', {
    open: tab(/requests/i),
  }),
  ws(
    'data-request',
    '/settings/compliance/requests/[requestId]',
    '/settings/compliance/requests/{request}',
  ),
  ws('navigation-more', '', '', {
    open: async (page) => {
      const more = page.getByRole('button', { name: /^More/ });
      if (await more.isVisible()) await more.click();
    },
  }),

  admin('home', '/admin', '/admin'),
  ...['workspaces', 'standing', 'kill-switches', 'support', 'health', 'audit', 'two-step'].map(
    (s) => admin(s, '/admin/[section]', `/admin/${s}`),
  ),
  admin('workspace', '/admin/workspaces/[workspaceId]', '/admin/workspaces/{workspace}'),
];
