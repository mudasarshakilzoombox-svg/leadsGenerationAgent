import type { PlanChoice } from '@lga/contracts';
import { describe, expect, it } from 'vitest';
import {
  addMonths,
  changeTiming,
  type ConfirmedSubscription,
  creditWindow,
  decideSubscription,
  fakePriceMap,
  overLimits,
  paymentBlocks,
  PRICE_CATALOG,
  PriceMap,
  proratedCredits,
  quoteIsFresh,
  readOnlyNoticeDay,
  type StoredSubscription,
  windowRef,
  type WorkspaceBilling,
} from './index.js';

const d = (iso: string) => new Date(iso);
const NOW = d('2027-01-10T12:00:00Z');
const starter: PlanChoice = {
  planKey: 'starter',
  interval: 'MONTHLY',
  extraSeats: 0,
  extraMailboxes: 0,
};
const ws = (over: Partial<WorkspaceBilling> = {}): WorkspaceBilling => ({
  status: 'TRIALING',
  statusBeforeDeletion: null,
  planKey: 'trial',
  readOnlySince: null,
  readOnlyReason: null,
  ...over,
});
const stored = (over: Partial<StoredSubscription> = {}): StoredSubscription => ({
  ...starter,
  externalId: 'sub_1',
  status: 'ACTIVE',
  gracePeriodEndsAt: null,
  ...over,
});
const incoming = (over: Partial<ConfirmedSubscription> = {}): ConfirmedSubscription => ({
  ...starter,
  externalId: 'sub_1',
  status: 'ACTIVE',
  periodEnd: d('2027-02-01T00:00:00Z'),
  endedAt: null,
  ...over,
});

describe('decideSubscription (10-billing §4)', () => {
  it('starts a plan from a trial and from a read-only workspace', () => {
    for (const w of [
      ws(),
      ws({ status: 'READ_ONLY', readOnlySince: NOW, readOnlyReason: 'TRIAL_ENDED' }),
    ]) {
      expect(decideSubscription(w, null, incoming(), NOW)).toMatchObject({
        action: 'APPLY',
        events: ['STARTED'],
        workspace: {
          status: 'ACTIVE',
          planKey: 'starter',
          readOnlySince: null,
          readOnlyReason: null,
        },
      });
    }
  });

  it('gives 7 days of grace once and never extends it', () => {
    const first = decideSubscription(
      ws({ status: 'ACTIVE', planKey: 'starter' }),
      stored(),
      incoming({ status: 'PAST_DUE' }),
      NOW,
    );
    expect(first).toMatchObject({
      gracePeriodEndsAt: d('2027-01-17T12:00:00Z'),
      events: ['PAYMENT_FAILED'],
      workspace: { status: 'PAST_DUE' },
    });
    const again = decideSubscription(
      ws({ status: 'PAST_DUE', planKey: 'starter' }),
      stored({ status: 'PAST_DUE', gracePeriodEndsAt: d('2027-01-17T12:00:00Z') }),
      incoming({ status: 'UNPAID' }),
      d('2027-01-20T00:00:00Z'),
    );
    expect(again).toMatchObject({ gracePeriodEndsAt: d('2027-01-17T12:00:00Z'), events: [] });
  });

  it('recovers after a payment', () => {
    expect(
      decideSubscription(
        ws({ status: 'PAST_DUE' }),
        stored({ status: 'PAST_DUE', gracePeriodEndsAt: NOW }),
        incoming(),
        NOW,
      ),
    ).toMatchObject({
      gracePeriodEndsAt: null,
      events: ['RECOVERED'],
      workspace: { status: 'ACTIVE' },
    });
  });

  it('becomes read-only when canceled, dated from the end, and keeps that date', () => {
    const endedAt = d('2027-01-09T00:00:00Z');
    const first = decideSubscription(
      ws({ status: 'ACTIVE' }),
      stored(),
      incoming({ status: 'CANCELED', endedAt }),
      NOW,
    );
    expect(first).toMatchObject({
      events: ['ENDED'],
      workspace: { status: 'READ_ONLY', readOnlySince: endedAt, readOnlyReason: 'CANCELED' },
    });
    const replay = decideSubscription(
      ws({ status: 'READ_ONLY', readOnlySince: endedAt, readOnlyReason: 'CANCELED' }),
      stored({ status: 'CANCELED' }),
      incoming({ status: 'CANCELED', endedAt: null }),
      NOW,
    );
    expect(replay).toMatchObject({ events: [], workspace: { readOnlySince: endedAt } });
  });

  it('ignores unpaid first checkouts and old subscriptions, and flags a second running one', () => {
    expect(decideSubscription(ws(), null, incoming({ status: 'INCOMPLETE' }), NOW).action).toBe(
      'IGNORE',
    );
    expect(
      decideSubscription(
        ws({ status: 'ACTIVE' }),
        stored(),
        incoming({ externalId: 'sub_0', status: 'CANCELED' }),
        NOW,
      ).action,
    ).toBe('IGNORE');
    expect(
      decideSubscription(ws({ status: 'ACTIVE' }), stored(), incoming({ externalId: 'sub_2' }), NOW)
        .action,
    ).toBe('DUPLICATE');
    expect(
      decideSubscription(
        ws({ status: 'READ_ONLY' }),
        stored({ status: 'CANCELED' }),
        incoming({ externalId: 'sub_2' }),
        NOW,
      ),
    ).toMatchObject({ action: 'APPLY', events: ['STARTED'] });
  });

  it('keeps a deletion in progress and remembers what a restore goes back to', () => {
    expect(
      decideSubscription(
        ws({ status: 'PENDING_DELETION', statusBeforeDeletion: 'ACTIVE' }),
        stored(),
        incoming({ status: 'CANCELED' }),
        NOW,
      ),
    ).toMatchObject({
      workspace: { status: 'PENDING_DELETION', statusBeforeDeletion: 'READ_ONLY' },
    });
    expect(decideSubscription(ws({ status: 'CLOSED' }), null, incoming(), NOW).action).toBe(
      'IGNORE',
    );
  });

  it('reports a changed plan', () => {
    expect(
      decideSubscription(
        ws({ status: 'ACTIVE' }),
        stored(),
        incoming({ planKey: 'growth', extraSeats: 2 }),
        NOW,
      ),
    ).toMatchObject({ events: ['PLAN_CHANGED'], workspace: { planKey: 'growth' } });
  });
});

describe('paymentBlocks and notices', () => {
  it('blocks after the grace period and when read-only', () => {
    expect(paymentBlocks('PAST_DUE', d('2027-01-11T00:00:00Z'), NOW)).toBe(false);
    expect(paymentBlocks('PAST_DUE', NOW, NOW)).toBe(true);
    expect(paymentBlocks('PAST_DUE', null, NOW)).toBe(true);
    expect(paymentBlocks('READ_ONLY', null, NOW)).toBe(true);
    expect(paymentBlocks('ACTIVE', null, NOW)).toBe(false);
  });
  it('sends only the latest notice due', () => {
    const since = d('2027-01-01T00:00:00Z');
    expect(readOnlyNoticeDay('TRIAL_ENDED', since, since)).toBe(0);
    expect(readOnlyNoticeDay('TRIAL_ENDED', since, d('2027-01-15T00:00:00Z'))).toBe(14);
    expect(readOnlyNoticeDay('TRIAL_ENDED', since, d('2027-03-01T00:00:00Z'))).toBe(25);
    expect(readOnlyNoticeDay('CANCELED', since, d('2027-01-20T00:00:00Z'))).toBe(0);
  });
});

describe('credit months', () => {
  it('clamps to the end of shorter months, always from the anchor', () => {
    const jan31 = d('2027-01-31T10:00:00Z');
    expect(addMonths(jan31, 1).toISOString()).toBe('2027-02-28T10:00:00.000Z');
    expect(addMonths(jan31, 2).toISOString()).toBe('2027-03-31T10:00:00.000Z');
    expect(addMonths(d('2027-11-30T00:00:00Z'), 3).toISOString()).toBe('2028-02-29T00:00:00.000Z');
  });
  it('splits a paid year into 12 months without gaps', () => {
    const period = {
      start: d('2027-01-31T00:00:00Z'),
      end: d('2028-01-31T00:00:00Z'),
      interval: 'ANNUAL' as const,
    };
    let at = period.start;
    const seen: number[] = [];
    while (at < period.end) {
      const w = creditWindow(period, at)!;
      expect(w.start).toEqual(at);
      seen.push(w.index);
      at = w.end;
    }
    expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(creditWindow(period, period.end)).toBeNull();
    expect([windowRef('in_1', 0), windowRef('in_1', 3)]).toEqual(['in_1', 'in_1_m3']);
  });
  it('prorates the credit difference and rounds up', () => {
    const w = { start: d('2027-01-01T00:00:00Z'), end: d('2027-01-31T00:00:00Z') };
    expect(proratedCredits(2000, 8000, w, d('2027-01-16T00:00:00Z'))).toBe(3000);
    expect(proratedCredits(2000, 8000, w, w.start)).toBe(6000);
    expect(proratedCredits(2000, 8000, w, d('2027-01-30T23:59:59Z'))).toBe(1);
    expect(proratedCredits(8000, 2000, w, w.start)).toBe(0);
  });
});

describe('plan changes (BIL-02)', () => {
  const p = (over: Partial<PlanChoice>): PlanChoice => ({ ...starter, ...over });
  it.each([
    [p({ planKey: 'growth' }), 'NOW'],
    [p({ planKey: 'growth', interval: 'ANNUAL' }), 'NOW'],
    [p({ interval: 'ANNUAL' }), 'NOW'],
    [p({ extraSeats: 1 }), 'NOW'],
    [p({}), 'SAME'],
  ])('from Starter monthly to %o: %s', (to, timing) => {
    expect(changeTiming(starter, to)).toBe(timing);
  });
  it('lowers at the period end and splits mixed changes', () => {
    const from = p({ planKey: 'growth', interval: 'ANNUAL', extraSeats: 2, extraMailboxes: 2 });
    expect(changeTiming(from, p({}))).toBe('PERIOD_END');
    expect(changeTiming(from, { ...from, interval: 'MONTHLY' })).toBe('PERIOD_END');
    expect(changeTiming(from, { ...from, extraSeats: 3, extraMailboxes: 1 })).toBe('MIXED');
    expect(changeTiming(from, { ...from, planKey: 'agency', interval: 'MONTHLY' })).toBe('MIXED');
  });
  it('lists what is over the target plan, counting add-ons', () => {
    const usage = {
      seats: 3,
      mailboxes: 4,
      businessProfiles: 1,
      contactsStored: 10_000,
      activeCampaigns: 6,
    };
    expect(overLimits(p({ extraMailboxes: 1 }), usage)).toEqual([
      { key: 'seats', used: 3, limit: 2 },
      { key: 'activeCampaigns', used: 6, limit: 5 },
    ]);
    expect(overLimits(p({ planKey: 'growth' }), usage)).toEqual([]);
  });
  it('accepts a quoted price for 15 minutes', () => {
    const t = Math.floor(NOW.getTime() / 1000);
    expect(quoteIsFresh(t, NOW)).toBe(true);
    expect(quoteIsFresh(t - 901, NOW)).toBe(false);
    expect(quoteIsFresh(t + 600, NOW)).toBe(false);
  });
});

describe('price map', () => {
  const file = fakePriceMap();
  const map = new PriceMap(file);
  it('covers the catalog with yearly amounts', () => {
    expect(PRICE_CATALOG.size).toBe(3 * 2 * 3 + 4);
    expect(PRICE_CATALOG.get('plan:starter:ANNUAL')?.amountMinor).toBe(46_800);
    expect(PRICE_CATALOG.get('seat:agency:ANNUAL')?.amountMinor).toBe(12_000);
    expect(PRICE_CATALOG.get('pack:pack_1k')?.amountMinor).toBe(1_500);
  });
  it('reads back what it wrote and ignores zero quantities', () => {
    const choice: PlanChoice = {
      planKey: 'growth',
      interval: 'ANNUAL',
      extraSeats: 2,
      extraMailboxes: 0,
    };
    expect(map.choiceOf(map.lines(choice))).toEqual(choice);
  });
  it('refuses unknown prices, two plans, and no plan', () => {
    const plan = map.idOf({ type: 'PLAN', planKey: 'starter', interval: 'MONTHLY' });
    const seat = map.idOf({ type: 'SEAT', planKey: 'starter', interval: 'MONTHLY' });
    expect(() => map.choiceOf([{ priceId: 'price_x', quantity: 1 }])).toThrow('Unknown price');
    expect(() => map.choiceOf([{ priceId: plan, quantity: 2 }])).toThrow('More than one');
    expect(() => map.choiceOf([{ priceId: seat, quantity: 2 }])).toThrow('No plan');
  });
  it('refuses a file that does not match the catalog', () => {
    const { ['pack:pack_1k']: _gone, ...rest } = file.prices;
    expect(() => new PriceMap({ ...file, prices: rest })).toThrow('missing [pack:pack_1k]');
    expect(() => new PriceMap({ ...file, catalogVersion: 0 })).toThrow('billing:prices');
    expect(
      () => new PriceMap({ ...file, prices: { ...file.prices, 'plan:x:MONTHLY': 'p' } }),
    ).toThrow('unknown');
    expect(
      new PriceMap({ ...file, legacy: { price_old: 'pack:pack_1k' } }).itemOf('price_old'),
    ).toEqual({ type: 'PACK', packKey: 'pack_1k' });
  });
});
