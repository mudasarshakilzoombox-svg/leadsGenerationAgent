import {
  creditsPerLead,
  LEAD_REFILL_MIN_NEW_LEADS,
  LEAD_RUN_PREPARING_TIMEOUT_MS,
  type LeadRefillSetting,
  quickStartCredits,
} from '@lga/contracts';
import { describe, expect, it } from 'vitest';
import {
  decideRefill,
  parseLeadRefill,
  passesQualityBar,
  passingCountChanged,
  preparingDone,
  refillMonthStart,
  refillNextMonth,
  refillTapped,
  type RefillFacts,
  sizeRefillPlan,
} from './index.js';

const setting = (over: Partial<LeadRefillSetting> = {}): LeadRefillSetting => ({
  enabled: true,
  monthlyCreditCap: 300,
  tiers: ['A', 'B'],
  enabledByUserId: '0195f000-0000-7000-8000-000000000001',
  credentialSource: 'PLATFORM',
  enabledAt: '2026-12-01T00:00:00.000Z',
  stoppedReason: null,
  stoppedAt: null,
  ...over,
});

const facts = (over: Partial<RefillFacts> = {}): RefillFacts => ({
  setting: setting(),
  campaignStatus: 'ACTIVE',
  openRun: false,
  waiting: 10,
  dailyCapacity: 20,
  usedThisMonth: 0,
  perLead: 3,
  ...over,
});

describe('lead refill trigger (CAM-14)', () => {
  it('does nothing when off, stopped, not active, busy or without capacity', () => {
    expect(decideRefill(facts({ setting: null }))).toEqual({ refill: false, why: 'OFF' });
    expect(decideRefill(facts({ setting: setting({ enabled: false }) })).refill).toBe(false);
    expect(decideRefill(facts({ setting: setting({ stoppedReason: 'ICP_TAPPED' }) }))).toEqual({
      refill: false,
      why: 'OFF',
    });
    expect(decideRefill(facts({ campaignStatus: 'PAUSED' }))).toEqual({
      refill: false,
      why: 'NOT_ACTIVE',
    });
    expect(decideRefill(facts({ openRun: true }))).toEqual({ refill: false, why: 'RUN_OPEN' });
    expect(decideRefill(facts({ dailyCapacity: 0 }))).toEqual({
      refill: false,
      why: 'NO_CAPACITY',
    });
  });

  it('waits while at least 2 days of sending are waiting', () => {
    expect(decideRefill(facts({ waiting: 40 }))).toEqual({ refill: false, why: 'ENOUGH_LEADS' });
    expect(decideRefill(facts({ waiting: 39 })).refill).toBe(true);
  });

  it('sizes a refill to 3 days of sending within the month room', () => {
    // 3 × 20 = 60 leads; 60 × 3 credits = 180 ≤ 300.
    expect(decideRefill(facts())).toEqual({ refill: true, maxContacts: 60, creditBudget: 180 });
    // Room 300 − 210 = 90 credits → 30 leads.
    expect(decideRefill(facts({ usedThisMonth: 210 }))).toEqual({
      refill: true,
      maxContacts: 30,
      creditBudget: 90,
    });
  });

  it('never exceeds the monthly cap across refills', () => {
    let used = 0;
    for (let i = 0; i < 10; i++) {
      const d = decideRefill(facts({ usedThisMonth: used }));
      if (!d.refill) break;
      used += d.creditBudget;
    }
    expect(used).toBeLessThanOrEqual(300);
    expect(decideRefill(facts({ usedThisMonth: used }))).toEqual({
      refill: false,
      why: 'CAP_REACHED',
    });
  });

  it('stops below the smallest useful refill', () => {
    // Room 12 credits → 4 leads < 5.
    expect(decideRefill(facts({ usedThisMonth: 288 }))).toEqual({
      refill: false,
      why: 'CAP_REACHED',
    });
  });

  it('sizes the search so the worst case stays inside the budget', () => {
    expect(sizeRefillPlan(60, 5)).toEqual({ maxCompanies: 12, contactsPerCompany: 5 });
    expect(sizeRefillPlan(7, 5)).toEqual({ maxCompanies: 1, contactsPerCompany: 5 });
    expect(sizeRefillPlan(3, 5)).toEqual({ maxCompanies: 1, contactsPerCompany: 3 });
    // Capped at the discovery maximum.
    expect(sizeRefillPlan(10_000, 5).maxCompanies).toBe(100);
    for (const max of [5, 9, 31, 60, 499]) {
      const p = sizeRefillPlan(max, 4);
      expect(p.maxCompanies * p.contactsPerCompany).toBeLessThanOrEqual(max);
    }
  });

  it('counts per UTC month', () => {
    const now = new Date('2026-12-31T23:30:00.000Z');
    expect(refillMonthStart(now).toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(refillNextMonth(now).toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });

  it('treats a nearly empty refill as a tapped ICP', () => {
    expect(refillTapped(LEAD_REFILL_MIN_NEW_LEADS - 1)).toBe(true);
    expect(refillTapped(LEAD_REFILL_MIN_NEW_LEADS)).toBe(false);
  });

  it('reads the stored setting, treating anything unreadable as off', () => {
    expect(parseLeadRefill(null)).toBeNull();
    expect(parseLeadRefill({})).toBeNull();
    expect(parseLeadRefill({ leadRefill: { enabled: 'yes' } })).toBeNull();
    expect(parseLeadRefill({ leadRefill: setting() })?.monthlyCreditCap).toBe(300);
    // Settings written before credentialSource existed still parse.
    const { credentialSource: _omit, ...old } = setting();
    expect(parseLeadRefill({ leadRefill: old })?.credentialSource).toBeNull();
  });
});

describe('lead run preparation (CAM-13)', () => {
  const since = new Date('2026-12-12T10:00:00.000Z');
  it('is done when nothing waits for verification or scoring', () => {
    expect(
      preparingDone({
        pendingVerification: 0,
        pendingScoring: 0,
        preparingSince: since,
        now: since,
      }),
    ).toBe(true);
    expect(
      preparingDone({
        pendingVerification: 2,
        pendingScoring: 0,
        preparingSince: since,
        now: since,
      }),
    ).toBe(false);
  });

  it('goes on with what is ready after the timeout', () => {
    const later = new Date(since.getTime() + LEAD_RUN_PREPARING_TIMEOUT_MS);
    expect(
      preparingDone({
        pendingVerification: 2,
        pendingScoring: 1,
        preparingSince: since,
        now: later,
      }),
    ).toBe(true);
  });
});

describe('lead costs (CAM-13, CAM-14)', () => {
  it('charges discovery only on our key and drafts only above L0', () => {
    expect(creditsPerLead({ credentialSource: 'PLATFORM', autonomyLevel: 'L1' })).toBe(3);
    expect(creditsPerLead({ credentialSource: 'BYOK', autonomyLevel: 'L1' })).toBe(2);
    expect(creditsPerLead({ credentialSource: 'BYOK', autonomyLevel: 'L0' })).toBe(1);
  });

  it('breaks the Quick start estimate down by item', () => {
    expect(quickStartCredits(125, { credentialSource: 'PLATFORM', autonomyLevel: 'L1' })).toEqual({
      discovery: 125,
      verification: 125,
      drafts: 125,
      total: 375,
    });
    expect(quickStartCredits(10, { credentialSource: 'BYOK', autonomyLevel: 'L0' }).total).toBe(10);
  });
});

describe('Approve all that pass (APR-01 AC5)', () => {
  const ok = {
    status: 'NEEDS_REVIEW',
    hasBlockingIssues: false,
    lintIssueCount: 0,
    injectionSuspected: false,
  };
  it('passes only reviewable drafts with no issue and no suspicion', () => {
    expect(passesQualityBar(ok)).toBe(true);
    expect(passesQualityBar({ ...ok, lintIssueCount: 1 })).toBe(false);
    expect(passesQualityBar({ ...ok, hasBlockingIssues: true })).toBe(false);
    expect(passesQualityBar({ ...ok, injectionSuspected: true })).toBe(false);
    expect(passesQualityBar({ ...ok, status: 'APPROVED' })).toBe(false);
  });

  it('asks again when more than 10% more pass than were confirmed', () => {
    expect(passingCountChanged(100, 110)).toBe(false);
    expect(passingCountChanged(100, 111)).toBe(true);
    expect(passingCountChanged(0, 1)).toBe(true);
    expect(passingCountChanged(5, 3)).toBe(false);
  });
});
