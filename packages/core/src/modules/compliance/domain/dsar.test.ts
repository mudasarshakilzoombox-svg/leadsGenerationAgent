import { describe, expect, it } from 'vitest';
import { DSAR_STATUSES, dsarDueState } from '@lga/contracts';
import {
  dsarDueAt,
  dsarTransition,
  isAllowedReceivedAt,
  suppressionStrength,
  type DsarEvent,
} from './dsar.js';

const DAY = 86_400_000;

describe('dsarTransition', () => {
  it('follows RECEIVED → VERIFYING → IN_PROGRESS → COMPLETED', () => {
    expect(dsarTransition('RECEIVED', 'wait_for_identity')).toBe('VERIFYING');
    expect(dsarTransition('VERIFYING', 'confirm_identity')).toBe('IN_PROGRESS');
    expect(dsarTransition('IN_PROGRESS', 'complete')).toBe('COMPLETED');
  });

  it('lets identity be confirmed straight from RECEIVED', () => {
    expect(dsarTransition('RECEIVED', 'confirm_identity')).toBe('IN_PROGRESS');
  });

  it('completes only once identity is confirmed', () => {
    expect(dsarTransition('RECEIVED', 'complete')).toBeNull();
    expect(dsarTransition('VERIFYING', 'complete')).toBeNull();
  });

  it('rejects any open request and nothing closed', () => {
    for (const s of ['RECEIVED', 'VERIFYING', 'IN_PROGRESS'] as const) {
      expect(dsarTransition(s, 'reject')).toBe('REJECTED');
    }
    const events: DsarEvent[] = ['wait_for_identity', 'confirm_identity', 'complete', 'reject'];
    for (const e of events) {
      expect(dsarTransition('COMPLETED', e)).toBeNull();
      expect(dsarTransition('REJECTED', e)).toBeNull();
    }
  });

  it('does not go back to waiting once identity is confirmed', () => {
    expect(dsarTransition('IN_PROGRESS', 'wait_for_identity')).toBeNull();
    expect(dsarTransition('VERIFYING', 'wait_for_identity')).toBeNull();
  });

  it('defines every status', () => {
    for (const s of DSAR_STATUSES) expect(() => dsarTransition(s, 'reject')).not.toThrow();
  });
});

describe('due dates', () => {
  const received = new Date('2026-12-01T10:00:00.000Z');

  it('is due 30 days after it was received', () => {
    expect(dsarDueAt(received).toISOString()).toBe('2026-12-31T10:00:00.000Z');
  });

  it('accepts a received date up to 30 days back and not in the future', () => {
    const now = new Date('2026-12-08T12:00:00.000Z');
    expect(isAllowedReceivedAt(now, now)).toBe(true);
    expect(isAllowedReceivedAt(new Date(now.getTime() - 30 * DAY), now)).toBe(true);
    expect(isAllowedReceivedAt(new Date(now.getTime() - 30 * DAY - 1), now)).toBe(false);
    expect(isAllowedReceivedAt(new Date(now.getTime() + 30_000), now)).toBe(true);
    expect(isAllowedReceivedAt(new Date(now.getTime() + 2 * 60_000), now)).toBe(false);
  });

  it('reports due, due soon, overdue and closed', () => {
    const dueAt = '2026-12-31T10:00:00.000Z';
    const at = (iso: string) => new Date(iso);
    expect(dsarDueState({ status: 'RECEIVED', dueAt }, at('2026-12-01T10:00:00Z'))).toEqual({
      kind: 'due',
      days: 30,
    });
    expect(dsarDueState({ status: 'VERIFYING', dueAt }, at('2026-12-25T10:00:00Z'))).toEqual({
      kind: 'due_soon',
      days: 6,
    });
    expect(dsarDueState({ status: 'IN_PROGRESS', dueAt }, at('2026-12-31T09:00:00Z'))).toEqual({
      kind: 'due_soon',
      days: 0,
    });
    expect(dsarDueState({ status: 'RECEIVED', dueAt }, at('2026-12-31T11:00:00Z'))).toEqual({
      kind: 'overdue',
      days: 1,
    });
    expect(dsarDueState({ status: 'RECEIVED', dueAt }, at('2027-01-03T11:00:00Z'))).toEqual({
      kind: 'overdue',
      days: 3,
    });
    expect(dsarDueState({ status: 'COMPLETED', dueAt }, at('2027-02-01T00:00:00Z'))).toEqual({
      kind: 'closed',
    });
  });
});

describe('suppressionStrength', () => {
  it("ranks erasure over the person's own opt-outs over everything else", () => {
    expect(suppressionStrength('ERASURE_REQUEST')).toBeGreaterThan(
      suppressionStrength('OBJECTION'),
    );
    expect(suppressionStrength('OBJECTION')).toBe(suppressionStrength('UNSUBSCRIBED'));
    expect(suppressionStrength('COMPLAINT')).toBe(suppressionStrength('UNSUBSCRIBED'));
    expect(suppressionStrength('UNSUBSCRIBED')).toBeGreaterThan(suppressionStrength('MANUAL'));
    expect(suppressionStrength('UNSUBSCRIBED')).toBeGreaterThan(suppressionStrength('HARD_BOUNCE'));
    expect(suppressionStrength('INVALID_ADDRESS')).toBe(suppressionStrength('MANUAL'));
  });
});
