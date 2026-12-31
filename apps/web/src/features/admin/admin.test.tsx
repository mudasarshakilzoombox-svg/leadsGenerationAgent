// @vitest-environment jsdom
// Super Admin console (PRD SA-01 to SA-06, ADR-0071): the two-step lock, changes with a reason and
// a fresh code, the support bar, and the customer's audit log.
import { TooltipProvider } from '@lga/ui/components/tooltip';
import type { ActiveSupport, MembershipSummary } from '@lga/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SupportBar } from '@/components/shell/support-bar';
import { AuditLogView } from '@/features/audit-log';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { AdminGate } from './gate';
import { KillSwitchesView } from './kill-switches';
import { WorkspaceDetailView } from './workspace-detail';

const refresh = vi.fn();
const hardNavigate = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh, replace: vi.fn() }),
  usePathname: () => '/admin/workspaces',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/navigate', () => ({ hardNavigate }));

const WS = '00000000-0000-7000-8000-000000000001';
const now = () => new Date().toISOString();
type Answer = { status?: number; body?: unknown } | undefined;
let answers: Record<string, () => Answer>;
let calls: { method: string; path: string; body: unknown; headers: Headers }[];

const problem = (status: number, code: string, detail = code): Answer => ({
  status,
  body: { type: 'about:blank', title: code, status, code, detail },
});

beforeEach(() => {
  calls = [];
  answers = {};
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      const path = url.replace('/api/v1', '');
      calls.push({
        method,
        path,
        body: init.body ? (JSON.parse(init.body as string) as unknown) : undefined,
        headers: new Headers(init.headers),
      });
      const answer = answers[`${method} ${path.split('?')[0]}`]?.();
      const status = answer?.status ?? (answer ? 200 : 404);
      return Promise.resolve(
        new Response(status === 204 ? null : JSON.stringify(answer?.body ?? {}), { status }),
      );
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const wrap = (ui: ReactNode) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <TooltipProvider>{ui}</TooltipProvider>
    </QueryClientProvider>,
  );
const writes = () => calls.filter((c) => c.method !== 'GET');
const mfa = (over: object = {}) => ({
  enrolled: true,
  verifiedUntil: new Date(Date.now() + 3_600_000).toISOString(),
  recoveryCodesLeft: 10,
  ...over,
});

describe('AdminGate', () => {
  const gate = (hasPassword = true) =>
    wrap(<AdminGate hasPassword={hasPassword}>console</AdminGate>);

  it('opens with a recent check, and asks for a code otherwise', async () => {
    answers['GET /admin/mfa'] = () => ({ body: mfa({ verifiedUntil: null }) });
    answers['POST /admin/mfa/verify'] = () => ({ body: mfa() });
    gate();
    fireEvent.change(await screen.findByLabelText('Code'), { target: { value: '123456' } });
    expect(screen.queryByText('console')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('console')).toBeTruthy();
    expect(writes()[0]!.body).toEqual({ code: '123456' });
  });

  it('explains a refused address', async () => {
    answers['GET /admin/mfa'] = () => problem(404, 'NOT_FOUND');
    gate();
    expect(await screen.findByText('Not available from here')).toBeTruthy();
  });

  it('sets up the app: key, code, and recovery codes that must be saved first', async () => {
    let enrolled = false;
    answers['GET /admin/mfa'] = () => ({
      body: mfa(enrolled ? {} : { enrolled: false, verifiedUntil: null, recoveryCodesLeft: 0 }),
    });
    answers['POST /admin/mfa/setup'] = () => ({
      body: { secret: 'ABCDEFGH', uri: 'otpauth://totp/x?secret=ABCDEFGH' },
    });
    answers['POST /admin/mfa/confirm'] = () => {
      enrolled = true;
      return { body: { recoveryCodes: ['aaaa-bbbb', 'cccc-dddd'] } };
    };
    gate();
    fireEvent.click(await screen.findByRole('button', { name: 'Start setup' }));
    expect(await screen.findByRole('img', { name: /QR code/ })).toBeTruthy();
    expect(screen.getByTestId('mfa-key').textContent).toBe('ABCD EFGH');
    fireEvent.change(screen.getByLabelText('Code'), { target: { value: '654321' } });
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    expect(await screen.findByText('aaaa-bbbb')).toBeTruthy();
    const done = screen.getByRole<HTMLButtonElement>('button', { name: 'Done' });
    expect(done.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('I saved these codes'));
    fireEvent.click(done);
    expect(await screen.findByText('console')).toBeTruthy();
  });

  it('asks for the password, or a new sign-in when the account has none', async () => {
    answers['GET /admin/mfa'] = () => ({ body: mfa({ enrolled: false, verifiedUntil: null }) });
    answers['POST /admin/mfa/setup'] = () => problem(403, 'REAUTH_REQUIRED');
    gate();
    fireEvent.click(await screen.findByRole('button', { name: 'Start setup' }));
    expect(await screen.findByLabelText('Password')).toBeTruthy();
    cleanup();
    gate(false);
    fireEvent.click(await screen.findByRole('button', { name: 'Start setup' }));
    expect(await screen.findByText(/Sign out, sign in again/)).toBeTruthy();
  });
});

const detail = {
  id: WS,
  name: 'Acme',
  slug: 'acme',
  planKey: 'growth',
  status: 'ACTIVE',
  standing: 'GOOD',
  standingReason: null,
  createdAt: now(),
  trialEndsAt: null,
  members: 3,
  contacts: 1200,
  sends7d: 100,
  hardBounces7d: 6,
  unsubscribes7d: 1,
  bounceRate: 0.06,
  unsubscribeRate: 0.01,
  creditsAvailable: 250,
  lastActivityAt: null,
  limits: {
    seats: 5,
    businessProfiles: 3,
    mailboxes: 5,
    contactsStored: null,
    activeCampaigns: 10,
    emailsPerMonth: 5000,
    emailsTotal: null,
    emailsPerDay: null,
  },
  customLimits: [{ key: 'seats', value: 5, reason: 'Pilot', expiresAt: null, setAt: now() }],
  creditsReserved: 0,
  killSwitches: [],
};

describe('WorkspaceDetailView', () => {
  beforeEach(() => {
    answers[`GET /admin/workspaces/${WS}`] = () => ({ body: detail });
  });

  it('adds credits with a reason, asks for a code when needed, and keeps one key for the retry', async () => {
    let confirmed = false;
    answers[`POST /admin/workspaces/${WS}/credits`] = () =>
      confirmed ? { body: { creditsAvailable: 750 } } : problem(403, 'REAUTH_REQUIRED');
    answers['POST /admin/mfa/verify'] = () => {
      confirmed = true;
      return { body: mfa() };
    };
    wrap(<WorkspaceDetailView workspaceId={WS} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add or remove credits' }));
    fireEvent.change(screen.getByLabelText('Credits'), { target: { value: '500' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add credits' }));
    expect(await screen.findByText('Give a reason.')).toBeTruthy();
    expect(writes()).toHaveLength(0);
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Outage' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add credits' }));
    fireEvent.change(await screen.findByLabelText('Code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(writes()).toHaveLength(3));
    const [first, , second] = writes();
    expect(second!.body).toEqual({ credits: 500, reason: 'Outage' });
    expect(second!.headers.get('idempotency-key')).toBe(first!.headers.get('idempotency-key'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('shows what the API says when a change is refused, and keeps the dialog', async () => {
    answers[`PATCH /admin/workspaces/${WS}/standing`] = () =>
      problem(409, 'CONFLICT', 'Someone else changed it.');
    wrap(<WorkspaceDetailView workspaceId={WS} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change standing' }));
    // Nothing chosen yet: nothing to save.
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    answers[`POST /admin/workspaces/${WS}/limits/seats/end`] = () =>
      problem(409, 'CONFLICT', 'Someone else changed it.');
    fireEvent.click(screen.getByRole('button', { name: 'End custom limit: Seats' }));
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Pilot is over' } });
    fireEvent.click(screen.getByRole('button', { name: 'End limit' }));
    expect(await screen.findByText('Someone else changed it.')).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('opens support access only with a real reason, then loads the workspace', async () => {
    answers['POST /admin/impersonations'] = () => ({
      status: 201,
      body: {
        support: { id: WS, workspaceId: WS, expiresAt: now(), writeUntil: null },
        workspaceSlug: 'acme',
      },
    });
    wrap(<WorkspaceDetailView workspaceId={WS} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open for support' }));
    const reason = screen.getByLabelText('Reason');
    fireEvent.change(reason, { target: { value: 'bug' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open workspace' }));
    expect(await screen.findByText('Say why, in at least 10 characters.')).toBeTruthy();
    fireEvent.change(reason, { target: { value: 'Ticket 12: import fails' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open workspace' }));
    await waitFor(() => expect(hardNavigate).toHaveBeenCalledWith('/acme'));
  });
});

describe('KillSwitchesView', () => {
  it('lists what is on and turns it off after a confirmation', async () => {
    const row = {
      id: WS,
      scope: 'SENDING_GLOBAL',
      workspaceId: null,
      target: null,
      reason: 'Provider incident',
      setByUserId: null,
      setAt: now(),
      clearedAt: null,
      clearedByUserId: null,
    };
    let on = true;
    answers['GET /admin/kill-switches'] = () => ({ body: { data: on ? [row] : [] } });
    answers[`DELETE /admin/kill-switches/${WS}`] = () => {
      on = false;
      return { body: { killSwitch: { ...row, clearedAt: now() } } };
    };
    wrap(<KillSwitchesView />);
    expect(await screen.findByText('Provider incident')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
    expect(writes()).toHaveLength(0);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Turn off' }));
    expect(await screen.findByText('No kill switch is on')).toBeTruthy();
  });
});

describe('SupportBar', () => {
  const support = (over: Partial<ActiveSupport> = {}): ActiveSupport => ({
    id: WS,
    workspaceId: WS,
    expiresAt: new Date(Date.now() + 1_764_000).toISOString(),
    writeUntil: null,
    ...over,
  });
  const bar = (over: Partial<ActiveSupport> = {}) =>
    wrap(<SupportBar support={support(over)} workspaceName="Acme" />);

  it('counts down and leaves when the time is up', () => {
    vi.useFakeTimers();
    bar();
    expect(screen.getByText(/ends in 29:24/)).toBeTruthy();
    expect(screen.getByText('Support view, read-only')).toBeTruthy();
    act(() => void vi.advanceTimersByTime(1_765_000));
    expect(hardNavigate).toHaveBeenCalledWith(`/admin/workspaces/${WS}`);
  });

  it('turns on changes after the workspace name is typed', async () => {
    answers['POST /admin/impersonations/current/write'] = () => ({
      body: { support: support({ writeUntil: now() }) },
    });
    bar();
    fireEvent.click(screen.getByRole('button', { name: 'Write mode' }));
    const allow = await screen.findByRole<HTMLButtonElement>('button', { name: 'Allow changes' });
    expect(allow.disabled).toBe(true);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Acme' } });
    fireEvent.click(allow);
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(writes()[0]!.body).toEqual({ workspaceName: 'Acme' });
  });

  it('shows when changes are on, reloads when they stop, and ends', async () => {
    vi.useFakeTimers();
    bar({ writeUntil: new Date(Date.now() + 5_000).toISOString() });
    expect(screen.getByText('Support view, changes on')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Write mode' })).toBeNull();
    act(() => void vi.advanceTimersByTime(6_000));
    expect(screen.getByText('Support view, read-only')).toBeTruthy();
    expect(refresh).toHaveBeenCalled();
    vi.useRealTimers();
    answers['DELETE /admin/impersonations/current'] = () => ({ status: 204 });
    fireEvent.click(screen.getByRole('button', { name: 'End' }));
    await waitFor(() => expect(hardNavigate).toHaveBeenCalled());
  });
});

describe('AuditLogView', () => {
  const view = (permissions: string[]) => {
    const m: MembershipSummary = {
      membershipId: 'm',
      roleKey: 'OWNER',
      permissions,
      workspace: { id: 'w1', name: 'Acme', slug: 'acme', status: 'ACTIVE', planKey: 'growth' },
    };
    return wrap(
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
        <AuditLogView />
      </WorkspaceProvider>,
    );
  };

  it('reads as sentences, names Support without a person, and filters by date', async () => {
    const row = (n: number, actor: object, text: string, detail: string | null = null) => ({
      id: `00000000-0000-7000-8000-00000000000${n}`,
      at: now(),
      actor,
      action: 'x.y',
      text,
      detail,
    });
    answers['GET /workspaces/w1/members'] = () => ({ body: { data: [] } });
    answers['GET /workspaces/w1/audit-log'] = () => ({
      body: {
        data: [
          row(1, { kind: 'USER', name: 'Dana' }, 'launched a campaign'),
          row(2, { kind: 'SUPPORT', name: null }, 'opened the workspace for support', 'Ticket 12'),
          row(3, { kind: 'SYSTEM', name: null }, 'paused a campaign automatically'),
        ],
        nextCursor: null,
      },
    });
    view(['audit.view']);
    const table = await screen.findByRole('table');
    expect(within(table).getByText('Dana', { exact: false }).textContent).toBe(
      'Dana launched a campaign',
    );
    expect(within(table).getByText('Ticket 12')).toBeTruthy();
    expect(within(table).getByText(/^Support/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-12-01' } });
    await waitFor(() => expect(calls.at(-1)!.path).toContain('from=2026-12-01'));
  });

  it('is closed to people without the permission', () => {
    view([]);
    expect(screen.getByText(/have access to the audit log/)).toBeTruthy();
    // Only who can help is asked for (the panel names the admins).
    expect(calls.filter((c) => !c.path.endsWith('/members'))).toEqual([]);
  });
});
