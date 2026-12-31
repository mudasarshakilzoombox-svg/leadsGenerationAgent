// @vitest-environment jsdom
// Campaign wizard (PRD CAM-01 AC2 autosave, CAM-02 AC2 counts, CAM-03 sequence; ADR-0057):
// debounced PATCH with If-Match, the reload prompt on 412, the sequence builder (add, reorder,
// remove, 6-step cap, PUT with If-Match), review blockers and the "Add to campaign" dialog.
import type { CampaignSetup, MembershipSummary } from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { AddToCampaignDialog } from './add-to-campaign';
import { AUTOSAVE_MS } from './wizard-common';
import { CampaignEditor } from './campaign-wizard';
import { campaignBlockers } from './review-step';
import { normalizeSequence, sequenceDays } from './sequence-step';
import { EnrollmentPreviewPanel } from './enrollment-preview';

vi.setConfig({ testTimeout: 30_000 });

let step = 'basics';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/acme/campaigns/c/edit',
  useSearchParams: () => new URLSearchParams(`step=${step}`),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const WS = '00000000-0000-7000-8000-000000000001';
const CAMPAIGN = '00000000-0000-7000-8000-0000000000c1';
const ICP = '00000000-0000-7000-8000-0000000000a1';
const PROFILE = '00000000-0000-7000-8000-0000000000b1';
const stepId = (n: number) => `00000000-0000-7000-8000-00000000005${n}`;

const setup = (over: Partial<CampaignSetup> = {}): CampaignSetup => ({
  id: CAMPAIGN,
  name: 'Spring outreach',
  status: 'DRAFT',
  businessProfile: { id: PROFILE, name: 'Acme' },
  icp: { id: ICP, name: 'Founders', status: 'ACTIVE' },
  offering: null,
  autonomyLevel: 'L1',
  allowedAutonomy: ['L0', 'L1'],
  timezoneMode: 'RECIPIENT',
  timezone: null,
  workspaceTimezone: 'UTC',
  sendWindow: { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' },
  startAt: null,
  dailyCap: null,
  allowCatchAll: false,
  steps: [
    ['INTRO', 0, 'NEW_THREAD'],
    ['FOLLOW_UP', 3, 'REPLY_IN_THREAD'],
  ].map(([intent, delayDays, threadMode], i) => ({
    id: stepId(i),
    stepOrder: i + 1,
    type: 'EMAIL',
    intent: intent as 'INTRO',
    delayDays: delayDays as number,
    businessDaysOnly: true,
    threadMode: threadMode as 'NEW_THREAD',
    aiInstructions: null,
    subjectTemplate: null,
    bodyTemplate: null,
  })),
  mailboxes: [],
  dailyCapacity: 0,
  enrollments: { total: 0, byStatus: {} },
  editable: { settings: true, basics: true, config: true, addLeads: true, removeLeads: true },
  approval: null,
  generationPaused: null,
  launchedAt: null,
  approvedAt: null,
  createdByUserId: null,
  rowVersion: 3,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...over,
});

function withWorkspace(ui: ReactNode, permissions = ['campaigns.edit', 'mailboxes.manage_all']) {
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: 'OWNER',
    permissions,
    workspace: { id: WS, name: 'Acme', slug: 'acme', status: 'TRIALING', planKey: 'trial' },
  };
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <TooltipProvider>
        <WorkspaceProvider
          user={{
            id: 'u',
            email: 'owner@acme.test',
            name: 'Olivia',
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
          {ui}
        </WorkspaceProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': status >= 400 ? 'application/problem+json' : 'application/json',
    },
  });

const icpOverview = {
  profiles: [
    {
      id: PROFILE,
      name: 'Acme',
      domain: 'acme.test',
      status: 'READY',
      summary: null,
      icps: [
        {
          id: ICP,
          name: 'Founders',
          status: 'ACTIVE',
          version: 1,
          firmographics: {},
          painPoints: [],
          rationale: null,
          leadsCount: 0,
          segments: [],
        },
      ],
    },
  ],
};

/** Routes GETs the steps make on their own; `onWrite` answers PATCH/PUT/POST. */
function route(onWrite: (url: string, init: RequestInit) => Response) {
  fetchMock.mockImplementation((input, init) => {
    const url = String(input);
    if (!init?.method || init.method === 'GET') {
      if (url.endsWith('/icps')) return Promise.resolve(json(200, icpOverview));
      return Promise.resolve(json(404, { type: 'about:blank', title: 'Not found', status: 404 }));
    }
    return Promise.resolve(onWrite(url, init));
  });
}
const writes = () =>
  fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET');

describe('autosave (CAM-01 AC2)', () => {
  it('debounces typing into one PATCH with If-Match and shows Saved', async () => {
    step = 'basics';
    route(() => json(200, setup({ name: 'Autumn push', rowVersion: 4 })));
    withWorkspace(<CampaignEditor initial={setup()} />);
    const name = screen.getByLabelText('Campaign name');
    fireEvent.change(name, { target: { value: 'Autumn' } });
    fireEvent.change(name, { target: { value: 'Autumn push' } });
    expect(writes()).toHaveLength(0);
    await waitFor(() => expect(writes()).toHaveLength(1), { timeout: AUTOSAVE_MS * 4 });
    const [url, init] = writes()[0]!;
    expect(url).toBe(`/api/v1/workspaces/${WS}/campaigns/${CAMPAIGN}`);
    expect(init?.method).toBe('PATCH');
    expect((init?.headers as Record<string, string>)['if-match']).toBe('W/"3"');
    expect(JSON.parse(init?.body as string)).toEqual({ name: 'Autumn push' });
    expect(await screen.findByText('Saved')).toBeTruthy();
  });

  it('does not save an empty name and says why', async () => {
    step = 'basics';
    route(() => json(200, setup()));
    withWorkspace(<CampaignEditor initial={setup()} />);
    fireEvent.change(screen.getByLabelText('Campaign name'), { target: { value: '  ' } });
    expect(await screen.findByText('Give the campaign a name.')).toBeTruthy();
    await new Promise((r) => setTimeout(r, AUTOSAVE_MS + 200));
    expect(writes()).toHaveLength(0);
  });

  it('shows the reload prompt when someone else saved first (412)', async () => {
    step = 'basics';
    route(() =>
      json(412, {
        type: 'about:blank',
        code: 'PRECONDITION_FAILED',
        status: 412,
        title: 'Resource was modified',
      }),
    );
    withWorkspace(<CampaignEditor initial={setup()} />);
    fireEvent.change(screen.getByLabelText('Campaign name'), { target: { value: 'Late' } });
    expect(
      await screen.findByText(/Someone else changed this campaign/, undefined, {
        timeout: AUTOSAVE_MS * 4,
      }),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: /Reload/ })).toBeTruthy();
  });

  it('shows a permission panel to people who cannot edit campaigns', () => {
    step = 'basics';
    withWorkspace(<CampaignEditor initial={setup()} />, []);
    expect(screen.getByText(/You don.t have access to editing campaigns/)).toBeTruthy();
  });
});

describe('sequence builder (CAM-03)', () => {
  it('adds steps up to six, reorders and removes, then saves with PUT and If-Match', async () => {
    step = 'sequence';
    route((_url, init) => {
      const body = JSON.parse(init.body as string) as { steps: unknown[] };
      return json(200, setup({ rowVersion: 4, steps: setup().steps.slice(0, body.steps.length) }));
    });
    withWorkspace(<CampaignEditor initial={setup()} />);
    const add = await screen.findByRole('button', { name: 'Add step' });
    for (let i = 0; i < 4; i++) fireEvent.click(add);
    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(6);
    expect(screen.getByRole('button', { name: 'At most 6 steps' }).hasAttribute('disabled')).toBe(
      true,
    );
    expect(screen.getByLabelText('Timeline').textContent).toContain('Step 6: day 15');

    // Move the follow-up to the top: it becomes the first email (no wait, new thread).
    fireEvent.click(screen.getByRole('button', { name: 'Move step 2 up' }));
    expect(screen.getAllByRole('heading', { level: 3 })[0]!.textContent).toBe('Step 1 · Follow-up');
    fireEvent.click(screen.getByRole('button', { name: 'Remove step 6' }));
    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(5);

    fireEvent.click(screen.getByRole('button', { name: 'Save sequence' }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    const [url, init] = writes()[0]!;
    expect(url).toBe(`/api/v1/workspaces/${WS}/campaigns/${CAMPAIGN}/steps`);
    expect(init?.method).toBe('PUT');
    expect((init?.headers as Record<string, string>)['if-match']).toBe('W/"3"');
    const sent = JSON.parse(init?.body as string) as {
      steps: Array<{ id?: string; intent: string; delayDays: number; threadMode: string }>;
    };
    expect(sent.steps).toHaveLength(5);
    expect(sent.steps[0]).toMatchObject({
      id: stepId(1),
      intent: 'FOLLOW_UP',
      delayDays: 0,
      threadMode: 'NEW_THREAD',
    });
    expect(sent.steps[1]).toMatchObject({ id: stepId(0), intent: 'INTRO' });
    expect(sent.steps.slice(2).every((s) => s.id === undefined)).toBe(true);
  });

  it('normalizes the first step and computes the timeline', () => {
    const steps = normalizeSequence([
      {
        key: 'a',
        type: 'EMAIL',
        intent: 'FOLLOW_UP',
        delayDays: 4,
        businessDaysOnly: true,
        threadMode: 'REPLY_IN_THREAD',
      },
      {
        key: 'b',
        type: 'EMAIL',
        intent: 'BREAKUP',
        delayDays: 5,
        businessDaysOnly: true,
        threadMode: 'REPLY_IN_THREAD',
      },
    ]);
    expect(steps[0]).toMatchObject({ delayDays: 0, threadMode: 'NEW_THREAD' });
    expect(
      sequenceDays([{ delayDays: 0 }, { delayDays: 3 }, { delayDays: 4 }, { delayDays: 5 }]),
    ).toEqual([0, 3, 7, 12]);
  });
});

describe('review and enrollment', () => {
  it('lists what still blocks a launch', () => {
    expect(campaignBlockers(setup()).map((b) => b.step)).toEqual(['leads', 'senders']);
    const ready = setup({
      enrollments: { total: 3, byStatus: { PENDING: 3 } },
      mailboxes: [
        {
          inboxConnectionId: stepId(9),
          emailAddress: 'a@acme.test',
          displayName: null,
          status: 'PAUSED',
          ownerUserId: null,
          weight: 1,
          dailyLimit: 30,
          rampingUp: false,
        },
      ],
    });
    expect(campaignBlockers(ready).map((b) => b.text)).toEqual([
      'None of the sender mailboxes is connected.',
    ]);
  });

  it('shows the preview counts by reason (CAM-02 AC2)', () => {
    withWorkspace(
      <EnrollmentPreviewPanel
        preview={{
          total: 10,
          eligible: 7,
          truncated: false,
          skipped: { SUPPRESSED: 1, IN_ANOTHER_CAMPAIGN: 2 },
        }}
      />,
    );
    expect(screen.getByRole('status').textContent).toContain('7 of 10 can be enrolled');
    const reasons = screen.getByRole('list', { name: 'Skipped leads by reason' });
    expect(within(reasons).getByText('On the suppression list')).toBeTruthy();
    expect(within(reasons).getByText('2')).toBeTruthy();
  });

  it('"Add to campaign" previews the only open campaign and enrolls with an idempotency key', async () => {
    fetchMock.mockImplementation((input, init) => {
      const url = String(input);
      if (url.includes('/campaigns?limit=100')) {
        return Promise.resolve(
          json(200, {
            data: [
              {
                id: CAMPAIGN,
                name: 'Spring outreach',
                status: 'DRAFT',
                autonomyLevel: 'L1',
                businessProfileName: 'Acme',
                icpName: 'Founders',
                recipients: 0,
                sent: 0,
                replies: 0,
                meetings: 0,
                launchedAt: null,
                createdAt: '2026-12-01T00:00:00.000Z',
              },
            ],
            nextCursor: null,
          }),
        );
      }
      if (url.endsWith('/enrollments/preview')) {
        return Promise.resolve(
          json(200, { total: 2, eligible: 1, truncated: false, skipped: { NO_EMAIL: 1 } }),
        );
      }
      if (url.endsWith('/enrollments') && init?.method === 'POST') {
        return Promise.resolve(
          json(200, { enrolled: 1, leadsCreated: 0, truncated: false, skipped: { NO_EMAIL: 1 } }),
        );
      }
      return Promise.resolve(json(404, { type: 'about:blank', title: 'Not found', status: 404 }));
    });
    const onDone = vi.fn();
    withWorkspace(
      <AddToCampaignDialog
        open
        onOpenChange={() => undefined}
        source={{ kind: 'contacts', contactIds: [stepId(1), stepId(2)] }}
        what="2 contacts"
        onDone={onDone}
      />,
    );
    const enroll = await screen.findByRole('button', { name: 'Enroll 1' });
    expect(screen.getByText('No email address')).toBeTruthy();
    fireEvent.click(enroll);
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    const post = fetchMock.mock.calls.find(
      ([u, i]) => String(u).endsWith('/enrollments') && i?.method === 'POST',
    )!;
    expect((post[1]?.headers as Record<string, string>)['idempotency-key']).toMatch(
      /^[0-9a-f]{32}$/,
    );
    expect(JSON.parse(post[1]?.body as string)).toEqual({
      source: { kind: 'contacts', contactIds: [stepId(1), stepId(2)] },
    });
  });
});
