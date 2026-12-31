// @vitest-environment jsdom
// PRD DISC-04 (P2.4, ADR-0048): upload → mapping (auto-detected, preview) → lawful basis and
// source (required) → start; progress, summary, error report link, limit panel; no access.
import type { IcpOverview, ImportBatch, MembershipSummary } from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { ImportRunView, ImportView, mappingReady } from './imports';
import { importPoll } from './import-list';

vi.setConfig({ testTimeout: 30_000 });
const push = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
  usePathname: () => '/acme/find-leads/import',
  useSearchParams: () => new URLSearchParams(),
}));

const IMPORT_ID = '00000000-0000-7000-8000-0000000000a1';
const fetchMock = vi.fn<typeof fetch>();

/** Minimal XHR double for the upload: answers with `next` on send. */
let xhrReply: { status: number; body: unknown } = { status: 201, body: {} };
class FakeXhr {
  status = 0;
  responseText = '';
  withCredentials = false;
  upload: {
    onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null;
  } = {
    onprogress: null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  headers: Record<string, string> = {};
  open() {}
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  getResponseHeader() {
    return 'application/json';
  }
  send() {
    this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 1 });
    this.status = xhrReply.status;
    this.responseText = JSON.stringify(xhrReply.body);
    setTimeout(() => this.onload?.(), 0);
  }
}

beforeEach(() => {
  // The contact meter asks by itself: unanswered here, so it takes no other answer (limits.test.tsx).
  vi.stubGlobal('fetch', ((url, init) =>
    String(url).endsWith('/billing')
      ? new Promise<Response>(() => undefined)
      : fetchMock(url, init)) as typeof fetch);
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
  fetchMock.mockReset();
  push.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const reply = (body: unknown, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
    }),
  );

const OWNER = ['prospects.import', 'billing.manage', 'analytics.view'];

const overview: IcpOverview = {
  profiles: [
    {
      id: '00000000-0000-7000-8000-0000000000b1',
      name: 'Brightdesk',
      domain: 'brightdesk.test',
      status: 'READY',
      summary: null,
      icps: [
        {
          id: '00000000-0000-7000-8000-0000000000c1',
          name: 'Support teams',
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

const batch = (over: Partial<ImportBatch> = {}): ImportBatch => ({
  id: IMPORT_ID,
  fileName: 'leads.csv',
  status: 'MAPPING',
  encoding: 'utf-8',
  columns: ['Email', 'Name', 'Notes'],
  mapping: { Email: 'email', Name: 'fullName', Notes: null },
  icp: null,
  lawfulBasis: null,
  sourceDescription: null,
  attestedAt: null,
  progress: {
    rowCount: 2,
    rowsProcessed: 0,
    imported: 0,
    updated: 0,
    duplicates: 0,
    suppressed: 0,
    skipped: 0,
    failed: 0,
    percent: 0,
  },
  hasErrorReport: false,
  errorCode: null,
  errorMessage: null,
  createdAt: '2026-12-03T10:00:00.000Z',
  startedAt: null,
  finishedAt: null,
  ...over,
});

function wrap(ui: ReactNode, permissions: string[] = OWNER) {
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: permissions.includes('billing.manage') ? 'OWNER' : 'READ_ONLY',
    permissions: permissions as MembershipSummary['permissions'],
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
          {ui}
        </WorkspaceProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

const file = () => new File(['Email,Name\na@acme.io,Ann Lee\n'], 'leads.csv', { type: 'text/csv' });

describe('ImportView (DISC-04 AC1/AC2)', () => {
  it('is not offered without prospects.import', () => {
    wrap(<ImportView overview={overview} />, ['analytics.view']);
    expect(screen.getByText(/You don.t have access to CSV import/)).toBeTruthy();
  });

  it('uploads, shows the mapping and preview, requires the attestation, then starts', async () => {
    xhrReply = {
      status: 201,
      body: {
        import: batch(),
        preview: { columns: ['Email', 'Name', 'Notes'], rows: [['a@acme.io', 'Ann Lee', '=1+1']] },
      },
    };
    wrap(<ImportView overview={overview} />);
    expect(screen.getByRole('link', { name: 'Download the template' }).getAttribute('href')).toBe(
      '/templates/contacts-import.csv',
    );
    fireEvent.change(screen.getByLabelText('CSV file'), { target: { files: [file()] } });
    await screen.findByText('2. Map the columns');
    // Formula-looking cells are shown as text.
    expect(screen.getAllByText('=1+1').length).toBeGreaterThan(0);

    const start = screen.getByRole('button', { name: 'Start import' }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: /Consent/ }));
    expect(start.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Where does this data come from?'), {
      target: { value: 'Event attendees who opted in' },
    });
    expect(start.disabled).toBe(false);

    fetchMock.mockImplementationOnce(() => reply(batch({ status: 'QUEUED' }), 202));
    fireEvent.click(start);
    await waitFor(() => expect(push).toHaveBeenCalledWith(`/acme/find-leads/imports/${IMPORT_ID}`));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(`/api/v1/workspaces/w1/imports/${IMPORT_ID}/start`);
    expect(JSON.parse(String(init?.body))).toEqual({
      mapping: { Email: 'email', Name: 'fullName', Notes: null },
      lawfulBasis: 'CONSENT',
      sourceDescription: 'Event attendees who opted in',
      icpId: null,
    });
  });

  it('explains a rejected file', async () => {
    xhrReply = {
      status: 422,
      body: {
        type: 'about:blank',
        title: 'Unprocessable',
        status: 422,
        code: 'UNPROCESSABLE',
        detail: 'The file has more than 50,000 rows. Split it and upload the parts.',
      },
    };
    wrap(<ImportView overview={overview} />);
    fireEvent.change(screen.getByLabelText('CSV file'), { target: { files: [file()] } });
    expect(await screen.findByText("We couldn't use this file")).toBeTruthy();
    expect(screen.getByText(/more than 50,000 rows/)).toBeTruthy();
  });

  it('knows when a mapping is usable', () => {
    expect(mappingReady({ A: 'email' })).toBe(true);
    expect(mappingReady({ A: 'firstName', B: 'lastName' })).toBe(true);
    expect(mappingReady({ A: 'firstName' })).toBe(false);
    expect(mappingReady({ A: null })).toBe(false);
  });
});

describe('ImportRunView (DISC-04 AC3/AC4)', () => {
  it('shows progress while importing', () => {
    wrap(
      <ImportRunView
        initial={batch({
          status: 'PROCESSING',
          startedAt: new Date().toISOString(),
          progress: {
            ...batch().progress,
            rowCount: 1000,
            rowsProcessed: 250,
            imported: 240,
            percent: 25,
          },
        })}
      />,
    );
    expect(screen.getByText('Importing contacts')).toBeTruthy();
    expect(screen.getByText('250 of 1,000 rows')).toBeTruthy();
  });

  it('summarises a finished import with the error report and contacts link', () => {
    wrap(
      <ImportRunView
        initial={batch({
          status: 'COMPLETED',
          hasErrorReport: true,
          lawfulBasis: 'CONSENT',
          sourceDescription: 'Event attendees who opted in',
          progress: {
            ...batch().progress,
            rowCount: 10,
            rowsProcessed: 10,
            imported: 6,
            updated: 1,
            duplicates: 1,
            suppressed: 1,
            failed: 1,
            percent: 100,
          },
        })}
      />,
    );
    expect(screen.getByText('Import finished')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Download error report' }).getAttribute('href')).toBe(
      `/api/v1/workspaces/w1/imports/${IMPORT_ID}/error-report`,
    );
    expect(screen.getByRole('link', { name: 'View contacts' }).getAttribute('href')).toBe(
      '/acme/contacts',
    );
    expect(screen.getByText('Event attendees who opted in')).toBeTruthy();
  });

  it('shows the plan limit when the import stopped at it', async () => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockImplementation(() =>
      reply({
        plan: {
          key: 'trial',
          name: 'Trial',
          priceMonthlyCents: null,
          status: 'TRIALING',
          trialEndsAt: null,
        },
        subscription: null,
        usage: {
          seats: { used: 1, limit: 2 },
          mailboxes: { used: 0, limit: 1 },
          businessProfiles: { used: 1, limit: 1 },
          activeCampaigns: { used: 0, limit: 1 },
          contacts: { used: 1000, limit: 1000 },
          emails: { used: 0, limit: 100, period: '2026-12' },
          credits: { remaining: 150, monthlyIncluded: 0 },
        },
        catalog: [],
        packs: [],
      }),
    );
    wrap(<ImportRunView initial={batch({ status: 'COMPLETED', errorCode: 'CONTACT_LIMIT' })} />);
    expect(
      await screen.findByText(/Stored contacts limit reached \(1,000 of 1,000\)/),
    ).toBeTruthy();
  });

  it('polls only while queued or importing', () => {
    const now = Date.parse('2026-12-03T10:10:00Z');
    expect(
      importPoll(batch({ status: 'PROCESSING', startedAt: '2026-12-03T10:09:40Z' }), now),
    ).toBe(3_000);
    expect(
      importPoll(batch({ status: 'PROCESSING', startedAt: '2026-12-03T10:00:00Z' }), now),
    ).toBe(10_000);
    expect(importPoll(batch({ status: 'COMPLETED' }), now)).toBe(false);
  });
});
