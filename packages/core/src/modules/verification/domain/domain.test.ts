import { describe, expect, it } from 'vitest';
import {
  decideVerify,
  freshSince,
  freshUntil,
  isChargeable,
  type VerifiableContact,
  verificationCreditKey,
} from './index.js';

const DAY = 86_400_000;
const now = new Date('2026-12-04T10:00:00Z');
const contact = (patch: Partial<VerifiableContact> = {}): VerifiableContact => ({
  email: 'a@b.test',
  emailStatus: 'UNVERIFIED',
  emailVerifiedAt: null,
  status: 'ACTIVE',
  deletedAt: null,
  verificationRequestedAt: null,
  ...patch,
});

describe('verification rules (ENR-02, ADR-0050)', () => {
  it('re-uses a check for 60 days', () => {
    expect(freshUntil(now).getTime() - now.getTime()).toBe(60 * DAY);
    expect(now.getTime() - freshSince(now).getTime()).toBe(60 * DAY);
  });

  it('charges every result except UNKNOWN', () => {
    for (const r of ['VALID', 'INVALID', 'CATCH_ALL', 'DISPOSABLE', 'ROLE'] as const)
      expect(isChargeable(r)).toBe(true);
    expect(isChargeable('UNKNOWN')).toBe(false);
  });

  it('keys the reservation by contact and UTC day', () => {
    expect(verificationCreditKey('c1', now)).toBe('ver:c1:20261204');
    expect(verificationCreditKey('c1', new Date('2026-12-04T23:59:59Z'))).toBe('ver:c1:20261204');
    expect(verificationCreditKey('c1', new Date('2026-12-05T00:00:00Z'))).toBe('ver:c1:20261205');
  });

  it('decides what a request does with each contact', () => {
    expect(decideVerify(contact(), now)).toEqual({ kind: 'queue' });
    expect(decideVerify(contact({ deletedAt: now }), now)).toEqual({
      kind: 'skip',
      reason: 'DELETED',
    });
    expect(decideVerify(contact({ status: 'DO_NOT_CONTACT' }), now)).toEqual({
      kind: 'skip',
      reason: 'EXCLUDED',
    });
    // Gate 2 F1: contacts of an excluded company are never checked or charged.
    for (const companyStatus of ['EXCLUDED', 'DO_NOT_CONTACT'])
      expect(decideVerify(contact({ companyStatus }), now)).toEqual({
        kind: 'skip',
        reason: 'EXCLUDED',
      });
    expect(decideVerify(contact({ companyStatus: 'ACTIVE' }), now)).toEqual({ kind: 'queue' });
    expect(decideVerify(contact({ companyStatus: null }), now)).toEqual({ kind: 'queue' });
    expect(decideVerify(contact({ email: null }), now)).toEqual({
      kind: 'skip',
      reason: 'NO_EMAIL',
    });
    expect(decideVerify(contact({ verificationRequestedAt: now }), now)).toEqual({
      kind: 'skip',
      reason: 'PENDING',
    });
  });

  it('treats a chargeable check from the last 60 days as fresh, and nothing else', () => {
    const checked = (status: string, daysAgo: number) =>
      contact({ emailStatus: status, emailVerifiedAt: new Date(now.getTime() - daysAgo * DAY) });
    expect(decideVerify(checked('VALID', 59), now)).toEqual({ kind: 'fresh' });
    expect(decideVerify(checked('INVALID', 1), now)).toEqual({ kind: 'fresh' });
    expect(decideVerify(checked('VALID', 61), now)).toEqual({ kind: 'queue' });
    expect(decideVerify(checked('UNKNOWN', 1), now)).toEqual({ kind: 'queue' });
    expect(decideVerify(checked('NOT_FOUND', 1), now)).toEqual({ kind: 'queue' });
  });
});
