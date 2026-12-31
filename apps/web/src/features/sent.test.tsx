// @vitest-environment jsdom
// SND-01 AC3, ADR-0023/ADR-0060: a send recorded after a crash without confirmation is marked on
// the Sent page, next to the subject (the Sent column can scroll out of view on laptops).
import type { MembershipSummary, SentItem } from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { SentView } from './project';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/acme/sent',
}));

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const item = (n: number, deliveryUnconfirmed: boolean): SentItem => ({
  id: `00000000-0000-7000-8000-00000000000${n}`,
  conversationId: `00000000-0000-7000-8000-00000000010${n}`,
  subject: `Idea ${n}`,
  toEmails: [`lee${n}@prospect.example`],
  contact: null,
  campaign: { id: '00000000-0000-7000-8000-000000000200', name: 'Spring' },
  stepOrder: 1,
  mailbox: { id: '00000000-0000-7000-8000-000000000300', emailAddress: 'sam@acme.test' },
  sentAt: '2026-12-09T10:00:00.000Z',
  deliveryUnconfirmed,
});

function view(data: SentItem[]) {
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: 'OWNER',
    permissions: [],
    workspace: { id: 'w1', name: 'Acme', slug: 'acme', status: 'ACTIVE', planKey: 'growth' },
  };
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider>
        <WorkspaceProvider
          user={{
            id: 'u',
            email: 'o@acme.test',
            name: 'O',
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
          <SentView initial={{ data, nextCursor: null }} />
        </WorkspaceProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe('Sent page (SND-01)', () => {
  it('marks only the sends whose delivery is unconfirmed', () => {
    view([item(1, false), item(2, true)]);
    // The table and the mobile cards both render the row.
    const badges = screen.getAllByText('Delivery unconfirmed');
    expect(badges.length).toBeGreaterThan(0);
    for (const badge of badges) {
      expect(
        badge.closest('tr, li, a, [data-row]')?.textContent ?? badge.parentElement?.textContent,
      ).toContain('Idea 2');
    }
    expect(screen.getAllByText('Idea 1').length).toBeGreaterThan(0);
  });
});
