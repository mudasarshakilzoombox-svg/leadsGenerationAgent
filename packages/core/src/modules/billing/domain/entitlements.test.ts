import { describe, expect, it } from 'vitest';
import { PLANS } from '../../../platform/billing/plans.js';
import { effectiveLimits, ENTITLEMENT_KEYS, nextExpiry, roomFor } from './entitlements.js';

const NOW = new Date('2026-12-30T12:00:00Z');
const later = new Date('2026-12-31T12:00:00Z');
const earlier = new Date('2026-12-29T12:00:00Z');
const base = { planKey: 'starter', extraSeats: 0, extraMailboxes: 0, overrides: [] };

describe('effectiveLimits', () => {
  it('is the plan catalog for every plan', () => {
    for (const planKey of ['trial', 'starter', 'growth', 'agency'] as const) {
      const limits = effectiveLimits({ ...base, planKey }, NOW);
      for (const key of ENTITLEMENT_KEYS) expect(limits[key]).toBe(PLANS[planKey].limits[key]);
      expect(limits.autonomy).toEqual(PLANS[planKey].limits.autonomy);
    }
  });

  it('adds bought seats and mailboxes to their own limits only', () => {
    const limits = effectiveLimits({ ...base, extraSeats: 2, extraMailboxes: 3 }, NOW);
    expect(limits).toMatchObject({ seats: 4, mailboxes: 6, businessProfiles: 1 });
  });

  it('lets a custom limit replace the plan and its add-ons, null meaning unlimited', () => {
    const limits = effectiveLimits(
      {
        ...base,
        extraSeats: 5,
        overrides: [
          { key: 'seats', value: 3, expiresAt: null },
          { key: 'activeCampaigns', value: null, expiresAt: later },
          { key: 'contactsStored', value: 5, expiresAt: earlier },
          { key: 'unknown', value: 5, expiresAt: null },
        ],
      },
      NOW,
    );
    expect(limits).toMatchObject({ seats: 3, activeCampaigns: null, contactsStored: 10_000 });
  });

  it('allows nothing on an unknown plan, except what was granted by hand', () => {
    const limits = effectiveLimits(
      {
        ...base,
        planKey: 'gone',
        extraSeats: 4,
        overrides: [{ key: 'mailboxes', value: 1, expiresAt: null }],
      },
      NOW,
    );
    expect(limits).toMatchObject({ seats: 0, emailsPerMonth: 0, mailboxes: 1, autonomy: [] });
  });
});

describe('nextExpiry and roomFor', () => {
  it('finds the first custom limit still to expire', () => {
    const o = (expiresAt: Date | null) => ({ key: 'seats', value: 1, expiresAt });
    const far = new Date('2027-02-01T00:00:00Z');
    expect(
      nextExpiry({ ...base, overrides: [o(far), o(later), o(earlier), o(null)] }, NOW),
    ).toEqual(later);
    expect(nextExpiry({ ...base, overrides: [o(earlier), o(null)] }, NOW)).toBeNull();
  });

  it('counts what still fits, never below zero', () => {
    expect(roomFor(9, 10).left).toBe(1);
    expect(roomFor(10, 10).left).toBe(0);
    expect(roomFor(12, 10).left).toBe(0);
    expect(roomFor(12, null).left).toBe(Infinity);
  });
});
