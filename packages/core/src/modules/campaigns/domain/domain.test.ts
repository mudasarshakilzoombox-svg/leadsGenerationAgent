import { CAMPAIGN_STATUSES, RECIPIENT_STATUSES, type CampaignStatus } from '@lga/contracts';
import { describe, expect, it } from 'vitest';
import {
  addDays,
  acceptsNewLeads,
  CAMPAIGN_EVENT_TYPES,
  campaignTransition,
  canRemoveEnrollment,
  combinedDailyCapacity,
  DEFAULT_SEQUENCE,
  distributeByCapacity,
  editableIn,
  ENROLLMENT_EVENT_TYPES,
  enrollmentSkipReason,
  enrollmentTransition,
  inSendWindow,
  isLiveEnrollment,
  needsReapprovalOnChange,
  nextStepTemplate,
  nextWindowOpen,
  recipientTimezone,
  scheduleProblems,
  sendWindowOf,
  sequenceProblems,
  sequenceTimeline,
  tallySkips,
  tierMatches,
  zonedParts,
  type CampaignEvent,
  type EnrollmentCandidate,
  type EnrollmentEvent,
} from './index.js';

const campaignEvent = (type: CampaignEvent['type'], startNow = true): CampaignEvent =>
  type === 'APPROVE' || type === 'LAUNCH' ? { type, startNow } : { type };

describe('campaign state machine (ARCHITECTURE §7.6, ADR-0057)', () => {
  // Every allowed transition; everything else must be rejected.
  const allowed: Record<CampaignStatus, Partial<Record<CampaignEvent['type'], CampaignStatus>>> = {
    DRAFT: { SUBMIT: 'PENDING_APPROVAL', LAUNCH: 'ACTIVE', ARCHIVE: 'ARCHIVED' },
    PENDING_APPROVAL: {
      APPROVE: 'ACTIVE',
      REJECT: 'DRAFT',
      CONFIG_CHANGED: 'DRAFT',
      UNSCHEDULE: 'DRAFT',
    },
    SCHEDULED: { START_REACHED: 'ACTIVE', CONFIG_CHANGED: 'DRAFT', UNSCHEDULE: 'DRAFT' },
    ACTIVE: { PAUSE: 'PAUSED', COMPLETE: 'COMPLETED' },
    PAUSED: { RESUME: 'ACTIVE', COMPLETE: 'COMPLETED' },
    COMPLETED: { ARCHIVE: 'ARCHIVED' },
    ARCHIVED: {},
  };

  for (const status of CAMPAIGN_STATUSES) {
    for (const type of CAMPAIGN_EVENT_TYPES) {
      const expected = allowed[status][type] ?? null;
      it(`${status} + ${type} → ${expected ?? 'rejected'}`, () => {
        expect(campaignTransition(status, campaignEvent(type))).toBe(expected);
      });
    }
  }

  it('schedules instead of activating when the start time is in the future', () => {
    expect(campaignTransition('DRAFT', { type: 'LAUNCH', startNow: false })).toBe('SCHEDULED');
    expect(campaignTransition('PENDING_APPROVAL', { type: 'APPROVE', startNow: false })).toBe(
      'SCHEDULED',
    );
  });

  it('decides what can be edited in each status', () => {
    expect(editableIn('DRAFT')).toEqual({
      settings: true,
      basics: true,
      config: true,
      addLeads: true,
      removeLeads: true,
    });
    expect(editableIn('SCHEDULED').basics).toBe(false);
    expect(editableIn('SCHEDULED').config).toBe(true);
    // Never-contacted leads can be removed after launch (SND-07, ADR-0062).
    for (const s of ['ACTIVE', 'PAUSED'] as const) {
      expect(editableIn(s)).toMatchObject({ config: false, addLeads: true, removeLeads: true });
    }
    for (const s of ['COMPLETED', 'ARCHIVED'] as const) {
      expect(Object.values(editableIn(s)).every((v) => !v)).toBe(true);
    }
    expect(needsReapprovalOnChange('PENDING_APPROVAL')).toBe(true);
    expect(needsReapprovalOnChange('SCHEDULED')).toBe(true);
    expect(needsReapprovalOnChange('DRAFT')).toBe(false);
    expect(CAMPAIGN_STATUSES.filter(acceptsNewLeads)).toEqual([
      'DRAFT',
      'PENDING_APPROVAL',
      'SCHEDULED',
      'ACTIVE',
      'PAUSED',
    ]);
  });
});

describe('enrollment state machine (ARCHITECTURE §7.5, ADR-0057)', () => {
  const allowed: Record<
    (typeof RECIPIENT_STATUSES)[number],
    Partial<Record<EnrollmentEvent['type'], (typeof RECIPIENT_STATUSES)[number]>>
  > = {
    PENDING: {
      ACTIVATE: 'ACTIVE',
      UNSUBSCRIBE: 'UNSUBSCRIBED',
      STOP: 'STOPPED',
      MEETING_BOOKED: 'STOPPED',
    },
    ACTIVE: {
      STEP_SENT: 'ACTIVE',
      PAUSE: 'PAUSED',
      REPLY: 'REPLIED',
      HARD_BOUNCE: 'BOUNCED',
      UNSUBSCRIBE: 'UNSUBSCRIBED',
      STOP: 'STOPPED',
      MEETING_BOOKED: 'STOPPED',
    },
    PAUSED: {
      RESUME: 'ACTIVE',
      REPLY: 'REPLIED',
      HARD_BOUNCE: 'BOUNCED',
      UNSUBSCRIBE: 'UNSUBSCRIBED',
      STOP: 'STOPPED',
      MEETING_BOOKED: 'STOPPED',
    },
    REPLIED: {},
    BOUNCED: {},
    UNSUBSCRIBED: {},
    COMPLETED: {},
    STOPPED: {},
  };
  const event = (type: EnrollmentEvent['type']): EnrollmentEvent =>
    type === 'STEP_SENT' ? { type, last: false } : { type };

  for (const status of RECIPIENT_STATUSES) {
    for (const type of ENROLLMENT_EVENT_TYPES) {
      const expected = allowed[status][type] ?? null;
      it(`${status} + ${type} → ${expected ?? 'rejected'}`, () => {
        expect(enrollmentTransition(status, event(type))).toBe(expected);
      });
    }
  }

  it('completes after the last step and knows which statuses are live', () => {
    expect(enrollmentTransition('ACTIVE', { type: 'STEP_SENT', last: true })).toBe('COMPLETED');
    expect(RECIPIENT_STATUSES.filter(isLiveEnrollment)).toEqual(['PENDING', 'ACTIVE', 'PAUSED']);
    expect(canRemoveEnrollment('PENDING', null)).toBe(true);
    expect(canRemoveEnrollment('PENDING', new Date())).toBe(false);
    expect(canRemoveEnrollment('ACTIVE', null)).toBe(true);
    expect(canRemoveEnrollment('PAUSED', new Date())).toBe(false);
    expect(canRemoveEnrollment('STOPPED', null)).toBe(false);
  });
});

describe('enrollment rules (CAM-02)', () => {
  const ok: EnrollmentCandidate = {
    inThisCampaign: false,
    contactDeleted: false,
    contactStatus: 'ACTIVE',
    companyStatus: 'ACTIVE',
    suppressed: false,
    email: 'a@acme.test',
    emailStatus: 'VALID',
    verificationPending: false,
    leadStage: 'NEW',
    notInterested: false,
    countryStatus: 'ALLOWED',
    hasLead: true,
    liveElsewhere: false,
  };
  const policy = { allowCatchAll: false };
  const reason = (patch: Partial<EnrollmentCandidate>, p = policy) =>
    enrollmentSkipReason({ ...ok, ...patch }, p);

  it('enrolls an eligible contact', () => {
    expect(reason({})).toBeNull();
    expect(reason({ companyStatus: null })).toBeNull();
  });

  it('reports each rule', () => {
    expect(reason({ inThisCampaign: true })).toBe('ALREADY_ENROLLED');
    expect(reason({ contactDeleted: true })).toBe('CONTACT_UNAVAILABLE');
    expect(reason({ contactStatus: 'DO_NOT_CONTACT' })).toBe('CONTACT_UNAVAILABLE');
    expect(reason({ companyStatus: 'EXCLUDED' })).toBe('COMPANY_EXCLUDED');
    expect(reason({ companyStatus: 'DO_NOT_CONTACT' })).toBe('COMPANY_EXCLUDED');
    expect(reason({ suppressed: true })).toBe('SUPPRESSED');
    expect(reason({ email: null })).toBe('NO_EMAIL');
    expect(reason({ emailStatus: 'NOT_FOUND' })).toBe('NO_EMAIL');
    expect(reason({ emailStatus: 'UNVERIFIED' })).toBe('NOT_VERIFIED');
    expect(reason({ verificationPending: true })).toBe('NOT_VERIFIED');
    for (const s of ['INVALID', 'DISPOSABLE', 'ROLE', 'UNKNOWN', 'CATCH_ALL']) {
      expect(reason({ emailStatus: s })).toBe('EMAIL_NOT_VALID');
    }
    expect(reason({ leadStage: 'DISQUALIFIED' })).toBe('DISQUALIFIED');
    expect(reason({ notInterested: true })).toBe('NOT_INTERESTED');
    expect(reason({ countryStatus: 'BLOCKED' })).toBe('COUNTRY_BLOCKED');
    expect(reason({ countryStatus: 'NEEDS_ATTESTATION' })).toBe('COUNTRY_NEEDS_ATTESTATION');
    expect(reason({ hasLead: false })).toBe('NO_LEAD');
    expect(reason({ liveElsewhere: true })).toBe('IN_ANOTHER_CAMPAIGN');
  });

  it('accepts catch-all only when the campaign opts in (CAM-02 AC1)', () => {
    expect(reason({ emailStatus: 'CATCH_ALL' }, { allowCatchAll: true })).toBeNull();
  });

  it('applies the rules in order: the first failing rule is reported', () => {
    expect(reason({ inThisCampaign: true, suppressed: true })).toBe('ALREADY_ENROLLED');
    expect(reason({ suppressed: true, emailStatus: 'INVALID' })).toBe('SUPPRESSED');
    expect(reason({ emailStatus: 'UNVERIFIED', countryStatus: 'BLOCKED' })).toBe('NOT_VERIFIED');
    expect(reason({ countryStatus: 'BLOCKED', liveElsewhere: true })).toBe('COUNTRY_BLOCKED');
  });

  it('counts skips per reason and matches tiers', () => {
    expect(tallySkips(['SUPPRESSED', null, 'SUPPRESSED', 'NO_EMAIL'])).toEqual({
      SUPPRESSED: 2,
      NO_EMAIL: 1,
    });
    expect(tierMatches('A', ['A', 'B'])).toBe(true);
    expect(tierMatches('C', ['A', 'B'])).toBe(false);
    expect(tierMatches(null, ['UNSCORED'])).toBe(true);
    expect(tierMatches(null, ['A'])).toBe(false);
  });
});

describe('sequence (CAM-03)', () => {
  it('proposes intro, follow-up, value-add and break-up at +0, +3, +4, +5 business days', () => {
    expect(DEFAULT_SEQUENCE.map((s) => [s.intent, s.delayDays, s.threadMode])).toEqual([
      ['INTRO', 0, 'NEW_THREAD'],
      ['FOLLOW_UP', 3, 'REPLY_IN_THREAD'],
      ['VALUE_ADD', 4, 'REPLY_IN_THREAD'],
      ['BREAKUP', 5, 'REPLY_IN_THREAD'],
    ]);
    expect(DEFAULT_SEQUENCE.every((s) => s.businessDaysOnly)).toBe(true);
    expect(sequenceProblems(DEFAULT_SEQUENCE)).toEqual([]);
  });

  it('adds follow-ups that reply in the same thread (CAM-03 AC3)', () => {
    expect(nextStepTemplate([]).threadMode).toBe('NEW_THREAD');
    expect(nextStepTemplate(DEFAULT_SEQUENCE)).toMatchObject({
      intent: 'FOLLOW_UP',
      threadMode: 'REPLY_IN_THREAD',
      delayDays: 3,
    });
  });

  it('finds sequence problems', () => {
    expect(sequenceProblems([])).toEqual([{ code: 'EMPTY' }]);
    const tooMany = Array.from({ length: 7 }, () => DEFAULT_SEQUENCE[1]!);
    const codes = sequenceProblems(tooMany).map((p) => p.code);
    expect(codes).toEqual(['TOO_MANY', 'FIRST_STEP_DELAY', 'FIRST_STEP_THREAD']);
  });

  it('builds the day timeline over weekends', () => {
    // Mon 0 → +3 business days = Thu 3 → +4 = Wed 9 → +5 = Wed 16.
    expect(sequenceTimeline(DEFAULT_SEQUENCE)).toEqual([0, 3, 9, 16]);
    expect(
      sequenceTimeline([
        { delayDays: 0, businessDaysOnly: true },
        { delayDays: 6, businessDaysOnly: false },
      ]),
    ).toEqual([0, 6]);
  });
});

describe('schedule (CAM-06)', () => {
  const window = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' };

  it('reads wall-clock parts in a time zone', () => {
    // 2026-12-07 is a Monday.
    const p = zonedParts(new Date('2026-12-07T14:30:00Z'), 'America/New_York');
    expect(p).toMatchObject({ year: 2026, month: 12, day: 7, hour: 9, minute: 30, weekday: 1 });
  });

  it('adds business days at the same local time, skipping weekends', () => {
    const fri = new Date('2026-12-11T15:00:00Z'); // Friday 10:00 in New York
    const next = addDays(fri, 1, 'America/New_York', true);
    expect(zonedParts(next, 'America/New_York')).toMatchObject({ weekday: 1, hour: 10, day: 14 });
    const cal = addDays(fri, 1, 'America/New_York', false);
    expect(zonedParts(cal, 'America/New_York')).toMatchObject({ weekday: 6, hour: 10 });
    // A Saturday start with 0 business days moves to Monday.
    const sat = addDays(new Date('2026-12-12T15:00:00Z'), 0, 'America/New_York', true);
    expect(zonedParts(sat, 'America/New_York').weekday).toBe(1);
  });

  it('keeps the local time across a DST change', () => {
    // Friday 2026-03-06 09:00 in New York (EST) + 1 business day = Monday 03-09 09:00 (EDT).
    const start = new Date('2026-03-06T14:00:00Z');
    const next = addDays(start, 1, 'America/New_York', true);
    expect(next.toISOString()).toBe('2026-03-09T13:00:00.000Z');
  });

  it('checks the send window in the recipient time zone and finds the next opening', () => {
    const monday0930ny = new Date('2026-12-07T14:30:00Z');
    expect(inSendWindow(monday0930ny, window, 'America/New_York')).toBe(true);
    expect(inSendWindow(monday0930ny, window, 'Asia/Tokyo')).toBe(false); // 23:30 Monday
    const friday1800 = new Date('2026-12-11T23:00:00Z'); // Fri 18:00 New York
    expect(nextWindowOpen(friday1800, window, 'America/New_York').toISOString()).toBe(
      '2026-12-14T14:00:00.000Z',
    );
    expect(nextWindowOpen(monday0930ny, window, 'America/New_York')).toBe(monday0930ny);
  });

  it('resolves the recipient time zone by mode (CAM-06 AC1)', () => {
    const base = {
      campaignTimezone: null,
      contactTimezone: 'Europe/Paris',
      workspaceTimezone: 'UTC',
    };
    expect(recipientTimezone({ ...base, mode: 'RECIPIENT' })).toBe('Europe/Paris');
    expect(recipientTimezone({ ...base, mode: 'RECIPIENT', contactTimezone: null })).toBe('UTC');
    expect(recipientTimezone({ ...base, mode: 'FIXED', campaignTimezone: 'America/Chicago' })).toBe(
      'America/Chicago',
    );
  });

  it('falls back to the default window and lists schedule problems', () => {
    expect(sendWindowOf({})).toEqual(window);
    expect(sendWindowOf({ days: [6], start: '10:00', end: '12:00' })).toEqual({
      days: [6],
      start: '10:00',
      end: '12:00',
    });
    const now = new Date('2026-12-07T12:00:00Z');
    expect(
      scheduleProblems(
        { timezoneMode: 'FIXED', timezone: null, startAt: new Date('2026-12-01T00:00:00Z') },
        now,
      ),
    ).toEqual(['FIXED_WITHOUT_TIMEZONE', 'START_IN_PAST']);
    expect(
      scheduleProblems({ timezoneMode: 'RECIPIENT', timezone: null, startAt: null }, now),
    ).toEqual([]);
  });
});

describe('rotation (CAM-07)', () => {
  const leads = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `l${i}`, mailboxId: null }));
  const count = (m: Map<string, string>) => {
    const out: Record<string, number> = {};
    for (const v of m.values()) out[v] = (out[v] ?? 0) + 1;
    return out;
  };

  it('shares new leads by weight × available capacity', () => {
    const result = distributeByCapacity(leads(40), [
      { id: 'a', weight: 1, available: 30 },
      { id: 'b', weight: 1, available: 10 },
    ]);
    expect(count(result)).toEqual({ a: 30, b: 10 });
    const weighted = distributeByCapacity(leads(30), [
      { id: 'a', weight: 2, available: 10 },
      { id: 'b', weight: 1, available: 10 },
    ]);
    expect(count(weighted)).toEqual({ a: 20, b: 10 });
  });

  it('keeps an assigned sender and skips mailboxes without capacity', () => {
    const result = distributeByCapacity(
      [{ id: 'x', mailboxId: 'b' }, ...leads(4)],
      [
        { id: 'a', weight: 1, available: 5 },
        { id: 'b', weight: 1, available: 0 },
      ],
    );
    expect(result.get('x')).toBe('b');
    expect(count(result)).toEqual({ a: 4, b: 1 });
  });

  it('falls back to weights when nobody has capacity left, and is deterministic', () => {
    const boxes = [
      { id: 'a', weight: 1, available: 0 },
      { id: 'b', weight: 3, available: 0 },
    ];
    const first = distributeByCapacity(leads(8), boxes);
    expect(count(first)).toEqual({ a: 2, b: 6 });
    expect([...distributeByCapacity(leads(8), boxes)]).toEqual([...first]);
    expect(distributeByCapacity(leads(2), []).size).toBe(0);
  });

  it('caps the combined capacity by the campaign daily cap (CAM-06 AC2)', () => {
    expect(combinedDailyCapacity([30, 20], null)).toBe(50);
    expect(combinedDailyCapacity([30, 20], 25)).toBe(25);
    expect(combinedDailyCapacity([], 10)).toBe(0);
  });
});
