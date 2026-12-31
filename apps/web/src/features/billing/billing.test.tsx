// @vitest-environment jsdom
// P5.2 (BIL-01 to BIL-06, ADR-0069): who can act, what is shown before paying, and that a return
// address alone never counts as a payment.
import type {
  Billing,
  ChangePreview,
  CheckoutState,
  MembershipSummary,
  SubscriptionState,
} from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlanBanner, planMessage, trialDaysLeft } from '@/components/shell/plan-banner';
import { hardNavigate } from '@/lib/navigate';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { BillingView } from './billing-view';
import { CheckoutReturn } from './checkout-return';
import { listPrice } from './shared';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/acme/billing',
}));
vi.mock('@/lib/navigate', () => ({ hardNavigate: vi.fn() }));

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  vi.mocked(hardNavigate).mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const json = (body: unknown, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': status < 400 ? 'application/json' : 'application/problem+json' },
    }),
  );
/** Answers by the end of the path; anything else stays open. */
const answer = (routes: Record<string, () => Promise<Response>>) =>
  fetchMock.mockImplementation((input) => {
    const path = String(input).split('?')[0]!;
    const hit = Object.keys(routes).find((k) => path.endsWith(k));
    return hit ? routes[hit]!() : new Promise<Response>(() => undefined);
  });
const lastBody = (suffix: string) => {
  const call = fetchMock.mock.calls.findLast(([url]) => String(url).endsWith(suffix));
  return JSON.parse(String(call![1]!.body)) as Record<string, unknown>;
};

type Ws = MembershipSummary['workspace'];
const workspace = (over: Partial<Ws> = {}): Ws => ({
  id: 'w1',
  name: 'Acme',
  slug: 'acme',
  status: 'ACTIVE',
  planKey: 'growth',
  ...over,
});
function wrap(ui: ReactNode, { owner = true, ws = {} as Partial<Ws> } = {}) {
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: owner ? 'OWNER' : 'ADMIN',
    permissions: owner ? ['billing.manage', 'analytics.view'] : ['analytics.view'],
    workspace: workspace(ws),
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

const plan = (key: string, name: string, monthly: number | null): Billing['catalog'][number] => ({
  key,
  name,
  priceMonthlyCents: monthly,
  priceAnnualPerMonthCents: monthly === null ? null : monthly - 1_000,
  seats: 2,
  mailboxes: 3,
  emailsPerMonth: 1_000,
  monthlyCredits: 2_000,
  contactsStored: 5_000,
  businessProfiles: 1,
  activeCampaigns: 3,
  addOns: monthly === null ? null : { seat: 1_500, mailbox: 900 },
});
const catalog = [
  plan('trial', 'Trial', null),
  plan('starter', 'Starter', 4_900),
  plan('growth', 'Growth', 14_900),
];
const data: Billing = {
  plan: { ...catalog[2]! },
  usage: {
    seats: { used: 1, limit: 2 },
    mailboxes: { used: 0, limit: 3 },
    businessProfiles: { used: 1, limit: 1 },
    activeCampaigns: { used: 0, limit: null },
    contacts: { used: 10, limit: 5_000 },
    emails: { used: 5, limit: 1_000, period: '2027-01' },
  },
  catalog,
  packs: [{ key: 'pack_1k', credits: 1_000, priceCents: 1_500 }],
} as unknown as Billing;

const sub = (
  over: Partial<NonNullable<SubscriptionState['subscription']>> = {},
): NonNullable<SubscriptionState['subscription']> => ({
  status: 'ACTIVE',
  selfService: true,
  planKey: 'growth',
  interval: 'MONTHLY',
  extraSeats: 0,
  extraMailboxes: 0,
  currentPeriodEnd: '2027-02-01T00:00:00.000Z',
  cancelAt: null,
  gracePeriodEndsAt: null,
  graceOver: false,
  pendingChange: null,
  ...over,
});
const state = (over: Partial<SubscriptionState> = {}): SubscriptionState => ({
  workspaceStatus: 'ACTIVE',
  planKey: 'growth',
  trialEndsAt: null,
  readOnly: null,
  paymentsAvailable: true,
  subscription: sub(),
  ...over,
});
const trial = state({
  workspaceStatus: 'TRIALING',
  planKey: 'trial',
  trialEndsAt: '2027-01-20T00:00:00.000Z',
  subscription: null,
});
const view = (s: SubscriptionState, owner = true) =>
  wrap(
    <BillingView
      data={data}
      state={s}
      credits={{
        available: 10,
        reserved: 0,
        granted: 10,
        usedPercent: 0,
        level: 'ok',
        grants: [],
      }}
      history={{ data: [], nextCursor: null }}
    />,
    { owner },
  );
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });

describe('BillingView', () => {
  it('sends the Owner of a trial to the payment page with the choice, never a price', async () => {
    answer({
      '/billing/checkout': () => json({ url: 'https://pay.test/cs_1' }),
    });
    view(trial);
    fireEvent.click(button('Yearly'));
    fireEvent.click(button('Choose Starter'));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Extra mailboxes'), { target: { value: '2' } });
    // (39 + 2 x 9) x 12
    expect(within(dialog).getByText('$684 / year')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue to payment' }));
    await waitFor(() => expect(hardNavigate).toHaveBeenCalledWith('https://pay.test/cs_1'));
    expect(lastBody('/billing/checkout')).toEqual({
      kind: 'SUBSCRIPTION',
      planKey: 'starter',
      interval: 'ANNUAL',
      extraSeats: 0,
      extraMailboxes: 2,
    });
  });

  it('keeps packs for paid plans and says why', async () => {
    view(trial);
    expect(button('Buy credits').disabled).toBe(true);
    expect(screen.getByText(/Credit packs are for paid plans/)).toBeTruthy();
    cleanup();
    answer({ '/billing/checkout': () => json({ url: 'https://pay.test/cs_2' }) });
    view(state());
    fireEvent.click(button('Buy credits'));
    fireEvent.click(await screen.findByRole('button', { name: /^Buy.*1,000 credits/ }));
    await waitFor(() => expect(hardNavigate).toHaveBeenCalled());
    expect(lastBody('/billing/checkout')).toEqual({ kind: 'PACK', packKey: 'pack_1k' });
  });

  it('others see the plans but cannot act', () => {
    view(state(), false);
    expect(button('Change to Starter').disabled).toBe(true);
    expect(screen.getByText('Only the workspace Owner can change the plan.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Buy credits' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Card, invoices/ })).toBeNull();
  });

  it('explains why a plan cannot be changed', () => {
    const cases: Array<[SubscriptionState, RegExp]> = [
      [state({ paymentsAvailable: false }), /not set up yet\. Contact us/],
      [state({ subscription: sub({ selfService: false }) }), /arranged with us directly/],
      [
        state({ workspaceStatus: 'PAST_DUE', subscription: sub({ status: 'PAST_DUE' }) }),
        /Pay the open invoice first\. Then/,
      ],
      [state({ subscription: sub({ cancelAt: '2027-02-01T00:00:00.000Z' }) }), /plan is ending/],
    ];
    for (const [s, why] of cases) {
      view(s);
      expect(screen.getByText(why)).toBeTruthy();
      expect(button('Change to Starter').disabled).toBe(true);
      cleanup();
    }
  });

  it('undoes a planned change', async () => {
    const pendingChange = {
      planKey: 'starter',
      interval: 'MONTHLY' as const,
      extraSeats: 0,
      extraMailboxes: 0,
      at: '2027-02-01T00:00:00.000Z',
    };
    answer({
      '/billing/change': () => json({ result: 'CHANGED', paymentUrl: null, state: state() }),
    });
    view(state({ subscription: sub({ pendingChange }) }));
    expect(screen.getByText(/Your plan changes to Starter/)).toBeTruthy();
    fireEvent.click(button('Keep my plan'));
    await waitFor(() => expect(screen.queryByText(/Your plan changes to/)).toBeNull());
  });
});

describe('changing a plan', () => {
  const preview = (over: Partial<ChangePreview> = {}): ChangePreview => ({
    when: 'NOW',
    effectiveAt: '2027-01-10T00:00:00.000Z',
    dueNowMinor: 2_450,
    currency: 'USD',
    creditsNow: 500,
    overLimits: [],
    pricedAt: 1_800_000_000,
    ...over,
  });
  const open = async (name = 'Change to Starter') => {
    view(state());
    fireEvent.click(button(name));
    return screen.findByRole('dialog');
  };

  it('shows the price of today first and sends its time back', async () => {
    answer({
      '/change/preview': () => json(preview()),
      '/billing/change': () => json({ result: 'CHANGED', paymentUrl: null, state: state() }),
    });
    const dialog = await open();
    const confirm = () =>
      within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Pay and change' });
    expect(confirm().disabled).toBe(true);
    expect(await within(dialog).findByText('$24.50')).toBeTruthy();
    fireEvent.click(confirm());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(lastBody('/billing/change')).toMatchObject({
      planKey: 'starter',
      pricedAt: 1_800_000_000,
    });
  });

  it('lists what to reduce before a smaller plan and blocks it', async () => {
    answer({
      '/change/preview': () =>
        json(
          preview({
            when: 'PERIOD_END',
            dueNowMinor: 0,
            creditsNow: 0,
            overLimits: [{ key: 'mailboxes', used: 5, limit: 3 }],
          }),
        ),
    });
    const dialog = await open();
    expect(
      await within(dialog).findByText(/Mailboxes: 5 in use, the plan includes 3/),
    ).toBeTruthy();
    expect(within(dialog).getByText(/You pay nothing today/)).toBeTruthy();
    expect(
      within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Schedule the change' })
        .disabled,
    ).toBe(true);
  });

  it('says that nothing changed when the card is declined, with the way to pay', async () => {
    answer({
      '/change/preview': () => json(preview()),
      '/billing/change': () =>
        json({ result: 'PAYMENT_NEEDED', paymentUrl: 'https://pay.test/in_1', state: state() }),
    });
    const dialog = await open();
    await within(dialog).findByText('$24.50');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Pay and change' }));
    expect(await within(dialog).findByText(/nothing has changed yet/)).toBeTruthy();
    expect(
      within(dialog)
        .getByRole('link', { name: /Finish the payment/ })
        .getAttribute('href'),
    ).toBe('https://pay.test/in_1');
  });
});

describe('CheckoutReturn (BIL-01 AC2)', () => {
  const checkout = (over: Partial<CheckoutState> = {}): CheckoutState => ({
    id: '00000000-0000-7000-8000-0000000000c1',
    kind: 'SUBSCRIPTION',
    status: 'OPEN',
    planKey: 'starter',
    packKey: null,
    credits: null,
    ...over,
  });

  it('waits for the confirmation and only then says it is done', async () => {
    let status: CheckoutState['status'] = 'OPEN';
    answer({ [`/checkouts/${checkout().id}`]: () => json(checkout({ status, credits: 2_000 })) });
    wrap(<CheckoutReturn initial={checkout()} />);
    expect(screen.getByText('Confirming your payment')).toBeTruthy();
    expect(screen.queryByText(/Payment confirmed/)).toBeNull();
    status = 'COMPLETED';
    expect(await screen.findByText('Welcome to Starter', {}, { timeout: 8_000 })).toBeTruthy();
    expect(screen.getByText(/2,000 credits were added/)).toBeTruthy();
  });

  it('tells apart a slow payment and one that did not complete', () => {
    wrap(<CheckoutReturn initial={checkout({ status: 'PROCESSING' })} />);
    expect(screen.getByText('Your payment is on its way')).toBeTruthy();
    cleanup();
    wrap(<CheckoutReturn initial={checkout({ status: 'EXPIRED' })} />);
    expect(screen.getByText('This payment was not completed')).toBeTruthy();
  });
});

describe('plan banner', () => {
  const now = Date.parse('2027-01-10T12:00:00.000Z');
  const inDays = (d: number) => new Date(now + d * 86_400_000).toISOString();

  it('counts started days', () => {
    expect(trialDaysLeft(null, now)).toBeNull();
    expect(trialDaysLeft(inDays(13.2), now)).toBe(14);
    expect(trialDaysLeft(inDays(0.01), now)).toBe(1);
    expect(trialDaysLeft(inDays(-1), now)).toBe(0);
  });

  it('says what stops and when', () => {
    const say = (ws: Partial<Ws>) => planMessage(workspace(ws), now)?.title ?? null;
    expect(say({})).toBeNull();
    expect(say({ status: 'TRIALING', trialEndsAt: inDays(10) })).toBeNull();
    expect(say({ status: 'TRIALING', trialEndsAt: inDays(2) })).toMatch(/trial ends on/);
    expect(say({ status: 'READ_ONLY', readOnlyReason: 'TRIAL_ENDED' })).toMatch(/trial has ended/);
    expect(say({ status: 'READ_ONLY', readOnlyReason: 'CANCELED' })).toMatch(/plan has ended/);
    expect(say({ status: 'PAST_DUE', gracePeriodEndsAt: inDays(3) })).toMatch(/payment failed/);
    expect(say({ status: 'PAST_DUE', gracePeriodEndsAt: inDays(-1) })).toMatch(/paused/);
  });

  it('gives the button to the Owner and asks others to contact them', () => {
    const ws = { status: 'READ_ONLY', readOnlyReason: 'TRIAL_ENDED' } as const;
    wrap(<PlanBanner />, { ws });
    expect(screen.getByRole('link', { name: 'Choose a plan' })).toBeTruthy();
    cleanup();
    wrap(<PlanBanner />, { ws, owner: false });
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText(/Ask the workspace Owner/)).toBeTruthy();
  });
});

describe('listPrice', () => {
  it('adds the add-ons to every month of the period', () => {
    const p = catalog[1]!;
    const pick = { extraSeats: 1, extraMailboxes: 1 };
    expect(listPrice(p, { interval: 'MONTHLY', ...pick })).toBe(7_300);
    expect(listPrice(p, { interval: 'ANNUAL', ...pick })).toBe(6_300 * 12);
  });
});
