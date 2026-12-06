import { describe, expect, it } from 'vitest';
import { CREDIT_COSTS_MILLI } from '../../../platform/billing/plans.js';
import { allocate, orderGrants, type SpendableGrant } from './spend-order.js';
import { creditLevel, toCredits } from './thresholds.js';

const now = new Date('2026-12-02T12:00:00Z');
const days = (n: number) => new Date(now.getTime() + n * 86_400_000);
const grant = (
  id: string,
  source: SpendableGrant['source'],
  remaining: number,
  expiresIn: number,
  createdAgo = 0,
): SpendableGrant => ({
  id,
  source,
  remainingMillicredits: BigInt(remaining),
  expiresAt: days(expiresIn),
  createdAt: days(-createdAgo),
});

describe('credit spend order (PRD BIL-03 AC2, 10-billing §5.2)', () => {
  it('spends included credits (trial, plan) before packs and adjustments, soonest expiry first', () => {
    const order = orderGrants([
      grant('pack-old', 'PACK', 1, 300, 60),
      grant('adjust', 'ADJUSTMENT', 1, 100),
      grant('plan', 'PLAN', 1, 20),
      grant('trial', 'TRIAL', 1, 5),
      grant('pack-new', 'PACK', 1, 360),
    ]).map((g) => g.id);
    expect(order).toEqual(['trial', 'plan', 'adjust', 'pack-old', 'pack-new']);
  });

  it('breaks expiry ties by age, then id', () => {
    const order = orderGrants([
      grant('b', 'PACK', 1, 30, 1),
      grant('a', 'PACK', 1, 30, 1),
      grant('older', 'PACK', 1, 30, 5),
    ]).map((g) => g.id);
    expect(order).toEqual(['older', 'a', 'b']);
  });

  it('takes from several grants in order and never more than a grant holds', () => {
    const result = allocate(
      [grant('pack', 'PACK', 5_000, 300), grant('plan', 'PLAN', 2_000, 20)],
      6_000n,
      now,
    );
    expect(result).toEqual({
      debits: [
        { grantId: 'plan', millicredits: 2_000n },
        { grantId: 'pack', millicredits: 4_000n },
      ],
      shortfall: 0n,
    });
  });

  it('skips expired and empty grants and reports what cannot be covered as shortfall', () => {
    const result = allocate(
      [
        grant('expired', 'PLAN', 9_000, -1),
        grant('empty', 'PLAN', 0, 10),
        grant('pack', 'PACK', 500, 10),
      ],
      1_000n,
      now,
    );
    expect(result).toEqual({ debits: [{ grantId: 'pack', millicredits: 500n }], shortfall: 500n });
  });

  it('allocates nothing for a zero settlement and rejects negative amounts', () => {
    expect(allocate([grant('plan', 'PLAN', 10, 10)], 0n, now)).toEqual({
      debits: [],
      shortfall: 0n,
    });
    expect(() => allocate([], -1n, now)).toThrow();
  });
});

describe('credit notice levels (PRD BIL-03 AC4)', () => {
  it('is ok below 80% used, low from 80%, empty under one credit', () => {
    expect(creditLevel({ availableMillicredits: 150_000n, grantedMillicredits: 150_000n })).toEqual(
      { level: 'ok', usedPercent: 0 },
    );
    expect(
      creditLevel({ availableMillicredits: 30_001n, grantedMillicredits: 150_000n }).level,
    ).toBe('ok');
    expect(creditLevel({ availableMillicredits: 30_000n, grantedMillicredits: 150_000n })).toEqual({
      level: 'low',
      usedPercent: 80,
    });
    expect(creditLevel({ availableMillicredits: 999n, grantedMillicredits: 150_000n }).level).toBe(
      'empty',
    );
    expect(creditLevel({ availableMillicredits: 0n, grantedMillicredits: 0n }).level).toBe('empty');
  });

  it('converts millicredits to credits exactly', () => {
    expect(toCredits(200n)).toBe(0.2);
    expect(toCredits(150_000n)).toBe(150);
  });
});

describe('credit cost table', () => {
  it('matches PRD §8.4 exactly (credits per action)', () => {
    const credits = Object.fromEntries(
      Object.entries(CREDIT_COSTS_MILLI).map(([k, v]) => [k, v / 1_000]),
    );
    expect(credits).toEqual({
      VERIFICATION: 1, // per email
      AI_DRAFT: 1, // per draft
      AI_REPLY: 1, // suggested reply
      RESEARCH: 2, // per company
      WEBSITE_ANALYSIS: 20, // after the first per profile
      ICP_GENERATION: 5, // after the first 3 per profile
      SCORE_ADJUST: 0.2, // per lead
      DISCOVERY_CONTACT: 1, // per new contact, our Hunter key only (ADR-0055)
      EMAIL_FINDER: 1, // per email found, our Hunter key only
      COMPANY_ENRICHMENT: 1, // per company with fields filled, our Hunter key only
    });
  });

  it('has no price for essential operations (always free, BIL-03 AC4)', () => {
    for (const free of [
      'REPLY_CLASSIFICATION',
      'UNSUBSCRIBE',
      'BOUNCE',
      'REPLY_SYNC',
      'DISCOVERY',
      'DNS_CHECK',
    ])
      expect(Object.keys(CREDIT_COSTS_MILLI)).not.toContain(free);
  });
});
