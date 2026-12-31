// @vitest-environment jsdom
// PRD MBX-01 to MBX-06 (P3.1a, P3.1b; ADR-0053, ADR-0054): connect (SMTP/IMAP and OAuth),
// settings and DNS on Channels.
import type {
  Integrations,
  Mailbox,
  MailboxList,
  MailboxOAuthProviders,
  MembershipSummary,
  SendingDomain,
} from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { IntegrationsView } from './integrations';

vi.setConfig({ testTimeout: 30_000 });
const nav = vi.hoisted(() => ({ search: '', replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: nav.replace }),
  usePathname: () => '/acme/integrations',
  useSearchParams: () => new URLSearchParams(nav.search),
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  toast.success.mockReset();
  toast.error.mockReset();
  nav.search = '';
  nav.replace.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const json = (status: number, body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
    }),
  );

const MBX_ID = '00000000-0000-7000-8000-0000000000a1';
const DOMAIN_ID = '00000000-0000-7000-8000-0000000000d1';
const mailbox = (over: Partial<Mailbox> = {}): Mailbox => ({
  id: MBX_ID,
  provider: 'SMTP_IMAP',
  preset: 'generic',
  emailAddress: 'sam@acme.test',
  displayName: 'Sam',
  signatureText: null,
  status: 'CONNECTED',
  statusReason: null,
  dailyLimit: 30,
  effectiveDailyLimit: 5,
  rampingUp: true,
  minIntervalSeconds: 120,
  sentToday: 0,
  health: {
    checkedAt: '2026-12-05T10:00:00.000Z',
    lastErrorCode: null,
    sent7d: 0,
    hardBounces7d: 0,
    bounceRate7d: null,
    pausedUntil: null,
  },
  lastSyncedAt: null,
  smtp: { host: 'smtp.acme.test', port: 465, security: 'TLS' },
  imap: { host: 'imap.acme.test', port: 993, security: 'TLS' },
  username: 'sam@acme.test',
  owner: { id: '00000000-0000-7000-8000-0000000000b1', name: 'Sam' },
  sendingDomainId: DOMAIN_ID,
  domain: 'acme.test',
  canManage: true,
  createdAt: '2026-12-05T10:00:00.000Z',
  ...over,
});
const record = (status: 'PASS' | 'MISSING', problems: string[] = []) => ({
  status,
  found: [],
  problems: problems.map((text, i) => ({ code: `P${i}`, text })),
  advisories: [],
});
const domain = (over: Partial<SendingDomain> = {}): SendingDomain => ({
  id: DOMAIN_ID,
  domain: 'acme.test',
  managedBy: null,
  spfStatus: 'MISSING',
  dkimStatus: 'PASS',
  dmarcStatus: 'PASS',
  mxStatus: 'PASS',
  dmarcPolicy: 'quarantine',
  dkimSelectors: [],
  details: {
    managedBy: null,
    preset: 'gmail',
    spf: record('MISSING', ['No SPF record was found.']),
    dkim: { ...record('PASS'), selector: 'google' },
    dmarc: record('PASS'),
    mx: record('PASS'),
    schemaVersion: 1,
  },
  lastCheckedAt: '2026-12-05T10:00:00.000Z',
  readyToSend: false,
  mailboxCount: 1,
  canCheck: true,
  ...over,
});
const integrations: Integrations = {
  providers: [],
  catalog: [],
  mailboxes: [],
  calendars: [],
  domains: [],
};

const ALL = [
  'mailboxes.connect_own',
  'mailboxes.manage_all',
  'sending_domains.manage',
  'integrations.manage',
];

const OAUTH: MailboxOAuthProviders['items'] = [
  {
    provider: 'microsoft',
    label: 'Microsoft 365 or Outlook.com',
    enabled: true,
    allowed: true,
    notice: null,
  },
  {
    provider: 'google',
    label: 'Gmail or Google Workspace',
    enabled: true,
    allowed: true,
    notice: 'While Google sign-in is in testing, it must be reconnected every 7 days.',
  },
];

function wrap(
  opts: {
    items?: Mailbox[];
    usage?: MailboxList['usage'];
    domains?: SendingDomain[];
    permissions?: string[];
    role?: MembershipSummary['roleKey'];
    oauth?: MailboxOAuthProviders['items'];
  } = {},
) {
  const permissions = opts.permissions ?? ALL;
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: opts.role ?? 'OWNER',
    permissions,
    workspace: { id: 'w1', name: 'Acme', slug: 'acme', status: 'TRIALING', planKey: 'trial' },
  };
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
      }
    >
      <TooltipProvider>
        <WorkspaceProvider
          user={{
            id: 'u',
            email: 'a@acme.test',
            name: 'A',
            emailVerified: true,
            isPlatformAdmin: false,
            locale: null,
            timezone: null,
            hasPassword: true,
          }}
          membership={m}
          memberships={[m]}
          projects={[]}
          project={null}
          unreadReplies={0}
        >
          <IntegrationsView
            data={integrations}
            mailboxData={{
              mailboxes: {
                items: opts.items ?? [],
                usage: opts.usage ?? { used: opts.items?.length ?? 0, limit: 3 },
              },
              domains: { items: opts.domains ?? [] },
              oauth: { items: opts.oauth ?? OAUTH },
            }}
          />
        </WorkspaceProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

function lastCall() {
  const [url, init] = fetchMock.mock.calls.at(-1)!;
  return {
    url: String(url),
    method: init?.method,
    body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
  };
}

function openActions(address = 'sam@acme.test') {
  fireEvent.keyDown(screen.getByRole('button', { name: `Actions for ${address}` }), {
    key: 'Enter',
  });
}

describe('Mailboxes (MBX-02, MBX-05, MBX-06)', () => {
  it('connects a Gmail mailbox: preset prefilled, app-password guide, password sent once', async () => {
    wrap();
    expect(screen.getByText(/No mailbox connected yet/)).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: /Connect mailbox/ })[0]!);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /Gmail/ }));
    expect(within(dialog).getByText('You need an app password')).toBeTruthy();

    fireEvent.change(within(dialog).getByLabelText('Email address'), {
      target: { value: 'sam@acme.test' },
    });
    fireEvent.blur(within(dialog).getByLabelText('Email address'));
    fireEvent.change(within(dialog).getByLabelText('App password'), {
      target: { value: 'abcd efgh ijkl mnop' },
    });
    fetchMock
      .mockReturnValueOnce(json(201, mailbox({ preset: 'gmail' })))
      // The list and domains are refetched after connecting.
      .mockReturnValueOnce(
        json(200, { items: [mailbox({ preset: 'gmail' })], usage: { used: 1, limit: 3 } }),
      )
      .mockReturnValueOnce(json(200, { items: [domain()] }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Test and connect' }));

    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    const call = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!;
    expect(String(call[0])).toContain('/workspaces/w1/mailboxes');
    const body = JSON.parse(String(call[1]!.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      preset: 'gmail',
      emailAddress: 'sam@acme.test',
      username: 'sam@acme.test',
      smtp: { host: 'smtp.gmail.com' },
      imap: { host: 'imap.gmail.com' },
    });
    expect(await screen.findByText('sam@acme.test')).toBeTruthy();
  });

  it('shows the mapped connection error on the field to fix (MBX-02 AC2)', async () => {
    wrap();
    fireEvent.click(screen.getAllByRole('button', { name: /Connect mailbox/ })[0]!);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /Other SMTP/ }));
    fireEvent.change(within(dialog).getByLabelText('Email address'), {
      target: { value: 'sam@acme.test' },
    });
    fireEvent.change(within(dialog).getByLabelText('Username'), {
      target: { value: 'sam@acme.test' },
    });
    fireEvent.change(within(dialog).getByLabelText('Password'), { target: { value: 'nope' } });
    const servers = within(dialog).getAllByLabelText('Server');
    fireEvent.change(servers[0]!, { target: { value: 'smtp.acme.test' } });
    fireEvent.change(servers[1]!, { target: { value: 'imap.acme.test' } });
    fetchMock.mockReturnValueOnce(
      json(422, {
        type: 'about:blank',
        title: 'Unprocessable',
        status: 422,
        code: 'UNPROCESSABLE',
        errors: [
          {
            pointer: '/password',
            code: 'AUTH_FAILED',
            message: 'The server rejected the username or password.',
          },
        ],
      }),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Test and connect' }));
    expect(
      await within(dialog).findByText('The server rejected the username or password.'),
    ).toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('shows the plan limit instead of the form when every slot is used', async () => {
    wrap({ items: [mailbox()], usage: { used: 1, limit: 1 } });
    fireEvent.click(screen.getAllByRole('button', { name: /Connect mailbox/ })[0]!);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByRole('button', { name: /Gmail/ })).toBeNull();
    expect(within(dialog).getByText(/1 of 1/)).toBeTruthy();
  });

  it('shows ramp-up and requires the acknowledgement above 50 a day (MBX-05)', async () => {
    wrap({ items: [mailbox()] });
    expect(screen.getByText(/0\/5 today \(warming up to 30\)/)).toBeTruthy();
    openActions();
    fireEvent.click(await screen.findByRole('menuitem', { name: /Sending settings/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Daily limit'), { target: { value: '60' } });
    const save = within(dialog).getByRole('button', { name: 'Save' });
    await waitFor(() => expect(save.hasAttribute('disabled')).toBe(true));
    fireEvent.click(within(dialog).getByLabelText(/I understand the risk/));
    await waitFor(() => expect(save.hasAttribute('disabled')).toBe(false));
    fetchMock.mockReturnValueOnce(json(200, mailbox({ dailyLimit: 60 })));
    fireEvent.click(save);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Sending settings saved.'));
    expect(lastCall()).toMatchObject({
      method: 'PATCH',
      body: { dailyLimit: 60, acknowledgeHighLimit: true },
    });
  });

  it('pauses, then shows the reason and Reconnect for a disconnected mailbox (MBX-06)', async () => {
    wrap({ items: [mailbox()] });
    openActions();
    fetchMock.mockReturnValueOnce(json(200, mailbox({ status: 'PAUSED', statusReason: 'MANUAL' })));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Pause/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Mailbox paused.'));
    expect(lastCall()).toMatchObject({ method: 'POST' });
    expect(lastCall().url).toContain(`/mailboxes/${MBX_ID}/pause`);
    cleanup();

    wrap({ items: [mailbox({ status: 'DISCONNECTED', statusReason: 'AUTH_FAILED' })] });
    expect(screen.getByText('Reconnect needed')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toMatch(
      /no longer accepts the saved sign-in or password/,
    );
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Reconnect' }));
    const dialog = await screen.findByRole('dialog');
    expect((within(dialog).getByLabelText('Username') as HTMLInputElement).value).toBe(
      'sam@acme.test',
    );
  });

  it('is read-only for Read-only users and hides actions on others’ mailboxes', () => {
    wrap({
      items: [mailbox({ canManage: false })],
      permissions: ['analytics.view'],
      role: 'READ_ONLY',
    });
    expect(screen.getByText('sam@acme.test')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Connect mailbox/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Actions for/ })).toBeNull();
    expect(screen.getByText(/can view mailboxes but not connect/)).toBeTruthy();
  });
});

describe('OAuth mailboxes (MBX-01, MBX-03)', () => {
  it('links Microsoft and Google sign-in to the consent start route', () => {
    wrap();
    fireEvent.click(screen.getAllByRole('button', { name: /Connect mailbox/ })[0]!);
    const list = screen.getByRole('list', { name: 'Sign-in providers' });
    expect(
      within(list)
        .getByRole('link', { name: /Sign in with Microsoft/ })
        .getAttribute('href'),
    ).toBe('/api/v1/workspaces/w1/mailboxes/oauth/microsoft/start');
    const google = within(list).getByRole('link', { name: /Sign in with Google/ });
    expect(google.getAttribute('href')).toBe('/api/v1/workspaces/w1/mailboxes/oauth/google/start');
    expect(google.textContent).toContain('every 7 days');
  });

  it('sends users outside the Gmail test list to the app-password path (MBX-03 AC1)', () => {
    wrap({ oauth: [OAUTH[0]!, { ...OAUTH[1]!, allowed: false }] });
    fireEvent.click(screen.getAllByRole('button', { name: /Connect mailbox/ })[0]!);
    const list = screen.getByRole('list', { name: 'Sign-in providers' });
    expect(within(list).queryByRole('link', { name: /Sign in with Google/ })).toBeNull();
    fireEvent.click(within(list).getByRole('button', { name: /limited to test users/ }));
    expect(screen.getByText('You need an app password')).toBeTruthy();
    expect(screen.getByLabelText('App password')).toBeTruthy();
  });

  it('shows a provider that is not set up as unavailable, without a link', () => {
    wrap({ oauth: [{ ...OAUTH[0]!, enabled: false }, OAUTH[1]!] });
    fireEvent.click(screen.getAllByRole('button', { name: /Connect mailbox/ })[0]!);
    const list = screen.getByRole('list', { name: 'Sign-in providers' });
    expect(within(list).getByText(/not set up on this server/)).toBeTruthy();
    expect(within(list).queryByRole('link', { name: /Sign in with Microsoft/ })).toBeNull();
  });

  it('labels OAuth mailboxes and reconnects them through the provider (MBX-01 AC2)', () => {
    wrap({
      items: [
        mailbox({
          provider: 'MICROSOFT',
          preset: null,
          smtp: null,
          imap: null,
          username: null,
          status: 'DISCONNECTED',
          statusReason: 'AUTH_FAILED',
        }),
      ],
    });
    const row = within(screen.getByRole('list', { name: 'Connected mailboxes' })).getByRole(
      'listitem',
    );
    expect(row.textContent).toContain('Microsoft 365');
    expect(row.textContent).toContain('Reconnect needed');
    expect(
      within(row).getByRole('link', { name: 'Reconnect with Microsoft' }).getAttribute('href'),
    ).toBe(`/api/v1/workspaces/w1/mailboxes/oauth/microsoft/start?mailboxId=${MBX_ID}`);
  });

  it('shows the result of the provider redirect once, then clears it from the URL', async () => {
    nav.search = 'mailbox=ADMIN_CONSENT_REQUIRED';
    wrap();
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(String(toast.error.mock.calls[0]![0])).toContain('administrator');
    expect(nav.replace).toHaveBeenCalledWith('/acme/integrations', { scroll: false });
  });

  it('confirms a connected mailbox from the redirect', async () => {
    nav.search = 'mailbox=connected';
    wrap();
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
  });
});

describe('Sending domains (MBX-04)', () => {
  it('shows per-record status and copyable fix steps for the chosen DNS host, then re-checks', async () => {
    wrap({ items: [mailbox()], domains: [domain()] });
    expect(screen.getByText('SPF missing')).toBeTruthy();
    expect(screen.getByText('DKIM pass')).toBeTruthy();
    expect(screen.getByText(/Not ready/)).toBeTruthy();
    // Fix steps stay folded until asked for.
    expect(screen.queryByText('No SPF record was found.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'How to fix (1)' }));
    expect(screen.getByText('No SPF record was found.')).toBeTruthy();
    expect(screen.getAllByText(/include:_spf\.google\.com/).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /Copy SPF record value/ })).toBeTruthy();

    fetchMock.mockReturnValueOnce(
      json(
        200,
        domain({
          spfStatus: 'PASS',
          readyToSend: true,
          details: { ...domain().details!, spf: record('PASS') },
        }),
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: /Re-check/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('acme.test is ready to send.'));
    expect(lastCall().url).toContain(`/sending-domains/${DOMAIN_ID}/check`);
    expect(await screen.findByText('SPF pass')).toBeTruthy();
  });

  it('marks consumer domains as managed by the provider without fix steps', () => {
    wrap({
      domains: [
        domain({
          domain: 'gmail.com',
          managedBy: 'Google',
          spfStatus: 'PASS',
          readyToSend: true,
          details: { ...domain().details!, managedBy: 'Google' },
        }),
      ],
    });
    expect(screen.getByText(/Managed by Google/)).toBeTruthy();
    expect(screen.queryByText(/How to fix/)).toBeNull();
  });
});
