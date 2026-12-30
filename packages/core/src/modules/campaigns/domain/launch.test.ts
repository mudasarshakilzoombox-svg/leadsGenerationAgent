import { DRAFT_STATUSES, type DraftStatus } from '@lga/contracts';
import { describe, expect, it } from 'vitest';
import {
  bounceThresholdExceeded,
  campaignConfigHash,
  canStopEnrollment,
  type ConfigHashInput,
  draftTransition,
  type DraftEvent,
  evaluateLaunchChecks,
  evaluateResumeChecks,
  firstDayVolume,
  isLiveDraft,
  type LaunchCheckInput,
  renderTemplate,
  unknownMergeTags,
} from './index.js';

const ready = (patch: Partial<LaunchCheckInput> = {}): LaunchCheckInput => ({
  footer: { physicalAddress: true, privacyNotice: true },
  workspace: { status: 'ACTIVE', sendingStanding: 'GOOD', pastDueGraceOver: false },
  pendingLeads: 40,
  steps: 4,
  sequenceProblems: 0,
  autonomy: 'L1',
  stepsMissingTemplate: 0,
  senders: [
    {
      status: 'CONNECTED',
      dailyLimit: 20,
      domain: { spf: 'PASS', dkim: 'PASS', dmarc: 'PASS', dmarcPolicy: 'quarantine' },
    },
  ],
  campaignDailyCap: null,
  step1Approved: 20,
  credits: { available: 200_000, perDraft: 1000 },
  activeCampaigns: { used: 0, limit: 1 },
  ...patch,
});

const statusOf = (input: LaunchCheckInput, id: string) =>
  evaluateLaunchChecks(input).checks.find((c) => c.id === id);

describe('launch checks (APR-03, ADR-0058)', () => {
  it('passes when everything is in place', () => {
    const result = evaluateLaunchChecks(ready());
    expect(result.ready).toBe(true);
    expect(result.firstDayVolume).toBe(20);
    expect(result.checks.every((c) => c.status === 'PASS')).toBe(true);
    expect(result.checks.map((c) => c.id)).not.toContain('TEMPLATES');
  });

  it.each([
    [
      'PHYSICAL_ADDRESS',
      { footer: { physicalAddress: false, privacyNotice: true } },
      'workspace-settings',
    ],
    [
      'PRIVACY_NOTICE',
      { footer: { physicalAddress: true, privacyNotice: false } },
      'workspace-settings',
    ],
    [
      'WORKSPACE_STANDING',
      { workspace: { status: 'ACTIVE', sendingStanding: 'SUSPENDED', pastDueGraceOver: false } },
      'billing',
    ],
    [
      'WORKSPACE_STANDING',
      { workspace: { status: 'READ_ONLY', sendingStanding: 'GOOD', pastDueGraceOver: false } },
      'billing',
    ],
    [
      'WORKSPACE_STANDING',
      { workspace: { status: 'PAST_DUE', sendingStanding: 'GOOD', pastDueGraceOver: true } },
      'billing',
    ],
    ['LEADS', { pendingLeads: 0 }, 'campaign-leads'],
    ['SEQUENCE', { sequenceProblems: 1 }, 'campaign-sequence'],
    ['TEMPLATES', { autonomy: 'L0', stepsMissingTemplate: 2 }, 'campaign-sequence'],
    ['SENDERS', { senders: [] }, 'campaign-senders'],
    [
      'HEALTHY_MAILBOX',
      { senders: [{ status: 'PAUSED', dailyLimit: 20, domain: null }] },
      'channels',
    ],
    [
      'DNS_AUTH',
      {
        senders: [
          {
            status: 'CONNECTED',
            dailyLimit: 20,
            domain: { spf: 'PASS', dkim: 'FAIL', dmarc: 'PASS', dmarcPolicy: 'reject' },
          },
        ],
      },
      'channels',
    ],
    ['STEP1_DRAFTS', { step1Approved: 19 }, 'campaign-review'],
    ['CREDITS', { credits: { available: 19_000, perDraft: 1000 } }, 'billing'],
    ['ACTIVE_CAMPAIGN_LIMIT', { activeCampaigns: { used: 1, limit: 1 } }, 'campaigns'],
  ] as const)('%s fails with a fix link', (id, patch, fix) => {
    const result = evaluateLaunchChecks(ready(patch));
    expect(result.ready).toBe(false);
    expect(result.checks.find((c) => c.id === id)).toMatchObject({ status: 'FAIL', fix });
  });

  it('the campaign limit carries its numbers for the panel; no limit always passes (ADR-0070)', () => {
    const full = statusOf(
      ready({ activeCampaigns: { used: 5, limit: 5 } }),
      'ACTIVE_CAMPAIGN_LIMIT',
    );
    expect(full!.limit).toEqual({ key: 'activeCampaigns', used: 5, limit: 5 });
    for (const activeCampaigns of [
      { used: 4, limit: 5 },
      { used: 900, limit: null },
    ]) {
      const check = statusOf(ready({ activeCampaigns }), 'ACTIVE_CAMPAIGN_LIMIT')!;
      expect(check.status).toBe('PASS');
      expect(check.limit).toBeUndefined();
    }
  });

  it('warns without blocking: DMARC p=none, past due in grace, credits short of every draft', () => {
    const dmarcNone = ready({
      senders: [
        {
          status: 'CONNECTED',
          dailyLimit: 20,
          domain: { spf: 'PASS', dkim: 'PASS', dmarc: 'PASS', dmarcPolicy: 'none' },
        },
      ],
    });
    expect(statusOf(dmarcNone, 'DNS_AUTH')!.status).toBe('WARN');
    expect(evaluateLaunchChecks(dmarcNone).ready).toBe(true);
    const grace = ready({
      workspace: { status: 'PAST_DUE', sendingStanding: 'GOOD', pastDueGraceOver: false },
    });
    expect(statusOf(grace, 'WORKSPACE_STANDING')!.status).toBe('WARN');
    // 20 first-day follow-ups fit; 40 leads × 3 follow-ups do not.
    const short = ready({ credits: { available: 50_000, perDraft: 1000 } });
    expect(statusOf(short, 'CREDITS')!.status).toBe('WARN');
    expect(evaluateLaunchChecks(short).ready).toBe(true);
  });

  it('consumer-domain senders pass DNS; L0 templates and one-step sequences need no credits', () => {
    expect(
      statusOf(
        ready({ senders: [{ status: 'CONNECTED', dailyLimit: 5, domain: null }] }),
        'DNS_AUTH',
      )!.status,
    ).toBe('PASS');
    const l0 = ready({ autonomy: 'L0', credits: { available: 0, perDraft: 0 } });
    expect(statusOf(l0, 'CREDITS')!.status).toBe('PASS');
    expect(statusOf(l0, 'TEMPLATES')!.status).toBe('PASS');
    expect(
      statusOf(ready({ steps: 1, credits: { available: 0, perDraft: 1000 } }), 'CREDITS')!.status,
    ).toBe('PASS');
  });

  it('first-day volume is min(pending leads, connected capacity capped by the campaign)', () => {
    const senders = [
      { status: 'CONNECTED', dailyLimit: 20 },
      { status: 'CONNECTED', dailyLimit: 15 },
      { status: 'PAUSED', dailyLimit: 50 },
    ];
    expect(firstDayVolume({ pendingLeads: 100, senders, campaignDailyCap: null })).toBe(35);
    expect(firstDayVolume({ pendingLeads: 100, senders, campaignDailyCap: 10 })).toBe(10);
    expect(firstDayVolume({ pendingLeads: 3, senders, campaignDailyCap: null })).toBe(3);
    // With no capacity, at least one approved first email is still required.
    const none = ready({
      senders: [{ status: 'PAUSED', dailyLimit: 20, domain: null }],
      step1Approved: 0,
    });
    expect(statusOf(none, 'STEP1_DRAFTS')!.status).toBe('FAIL');
  });
});

describe('L0 templates (APR-02)', () => {
  it('renders merge fields with fallbacks and leaves unknown or empty tags for lint', () => {
    expect(
      renderTemplate('Hi {{firstName}}, {{ companyName }} and {{industry|your field}}', {
        firstName: 'Priya',
        companyName: 'Acme',
        industry: '',
      }),
    ).toBe('Hi Priya, Acme and your field');
    expect(renderTemplate('Hi {{firstName}}', {})).toBe('Hi {{firstName}}');
    expect(renderTemplate('Hi {{nickname|there}}', { firstName: 'P' })).toBe(
      'Hi {{nickname|there}}',
    );
    expect(unknownMergeTags('{{firstName}} {{nickname}} {{nickname}} {{phone|x}}')).toEqual([
      'nickname',
      'phone',
    ]);
  });
});

describe('approval config hash (ADR-0017)', () => {
  const base: ConfigHashInput = {
    enrollmentIds: ['b', 'a'],
    steps: [
      {
        stepOrder: 2,
        intent: 'FOLLOW_UP',
        delayDays: 3,
        threadMode: 'REPLY_IN_THREAD',
        instructions: null,
        subjectTemplate: null,
        bodyTemplate: null,
      },
      {
        stepOrder: 1,
        intent: 'INTRO',
        delayDays: 0,
        threadMode: 'NEW_THREAD',
        instructions: 'Short',
        subjectTemplate: null,
        bodyTemplate: null,
      },
    ],
    senders: [
      { mailboxId: 'm2', weight: 1 },
      { mailboxId: 'm1', weight: 3 },
    ],
  };

  it('is stable under reordering', () => {
    expect(
      campaignConfigHash({
        enrollmentIds: ['a', 'b'],
        steps: [...base.steps].reverse(),
        senders: [...base.senders].reverse(),
      }),
    ).toBe(campaignConfigHash(base));
  });

  it('changes with leads, step content or sender weights', () => {
    const h = campaignConfigHash(base);
    expect(campaignConfigHash({ ...base, enrollmentIds: ['a'] })).not.toBe(h);
    expect(
      campaignConfigHash({
        ...base,
        steps: base.steps.map((s) => (s.stepOrder === 1 ? { ...s, instructions: 'Longer' } : s)),
      }),
    ).not.toBe(h);
    expect(
      campaignConfigHash({
        ...base,
        senders: [
          { mailboxId: 'm1', weight: 3 },
          { mailboxId: 'm2', weight: 2 },
        ],
      }),
    ).not.toBe(h);
  });
});

describe('draft state machine (CAM-04, APR-01)', () => {
  const events: DraftEvent[] = [
    { type: 'GENERATED' },
    { type: 'FAIL' },
    { type: 'RETRY' },
    { type: 'EDIT', approve: false },
    { type: 'EDIT', approve: true },
    { type: 'APPROVE' },
    { type: 'REJECT' },
    { type: 'SUPERSEDE' },
    { type: 'SEND' },
  ];
  const key = (e: DraftEvent) => (e.type === 'EDIT' ? `EDIT:${e.approve}` : e.type);
  const allowed: Record<DraftStatus, Record<string, DraftStatus>> = {
    PENDING_GENERATION: {
      GENERATED: 'NEEDS_REVIEW',
      FAIL: 'GENERATION_FAILED',
      SUPERSEDE: 'SUPERSEDED',
    },
    GENERATION_FAILED: { RETRY: 'PENDING_GENERATION', SUPERSEDE: 'SUPERSEDED' },
    NEEDS_REVIEW: {
      'EDIT:false': 'NEEDS_REVIEW',
      'EDIT:true': 'APPROVED',
      APPROVE: 'APPROVED',
      REJECT: 'REJECTED',
      SUPERSEDE: 'SUPERSEDED',
    },
    APPROVED: {
      'EDIT:false': 'NEEDS_REVIEW',
      'EDIT:true': 'APPROVED',
      REJECT: 'REJECTED',
      SUPERSEDE: 'SUPERSEDED',
      SEND: 'SENT',
    },
    REJECTED: {},
    SUPERSEDED: {},
    SENT: {},
  };

  it('allows exactly the listed transitions', () => {
    for (const status of DRAFT_STATUSES) {
      for (const event of events) {
        expect(draftTransition(status, event), `${status} + ${key(event)}`).toBe(
          allowed[status][key(event)] ?? null,
        );
      }
    }
  });

  it('only pending, needs-review and approved drafts hold the live slot', () => {
    expect(DRAFT_STATUSES.filter(isLiveDraft)).toEqual([
      'PENDING_GENERATION',
      'NEEDS_REVIEW',
      'APPROVED',
    ]);
  });
});

describe('bounceThresholdExceeded (SND-06 AC2, owner decision 2026-12-11)', () => {
  it('judges the rate from 20 sends: above 3% pauses', () => {
    expect(bounceThresholdExceeded({ sends: 19, hardBounces: 3 })).toBe(false);
    expect(bounceThresholdExceeded({ sends: 20, hardBounces: 1 })).toBe(true);
    expect(bounceThresholdExceeded({ sends: 100, hardBounces: 3 })).toBe(false);
    expect(bounceThresholdExceeded({ sends: 97, hardBounces: 3 })).toBe(true);
  });
  it('pauses at 4 hard bounces at any volume', () => {
    expect(bounceThresholdExceeded({ sends: 4, hardBounces: 4 })).toBe(true);
    expect(bounceThresholdExceeded({ sends: 10, hardBounces: 3 })).toBe(false);
  });
  it('looks at the last 100 sends only', () => {
    expect(bounceThresholdExceeded({ sends: 500, hardBounces: 3 })).toBe(false);
    expect(bounceThresholdExceeded({ sends: 0, hardBounces: 0 })).toBe(false);
  });
});

describe('evaluateResumeChecks (SND-07)', () => {
  const ids = (input: LaunchCheckInput) => evaluateResumeChecks(input).checks.map((c) => c.id);
  it('checks standing, footer and senders but not leads, drafts or credits', () => {
    const list = ids(
      ready({ pendingLeads: 0, step1Approved: 0, credits: { available: 0, perDraft: 1000 } }),
    );
    expect(list).toContain('WORKSPACE_STANDING');
    expect(list).toContain('PHYSICAL_ADDRESS');
    expect(list).toContain('HEALTHY_MAILBOX');
    expect(list).not.toContain('CREDITS');
    expect(evaluateResumeChecks(ready({ pendingLeads: 0, step1Approved: 0 })).ready).toBe(true);
  });
  it('blocks a resume while the workspace is restricted or suspended', () => {
    for (const sendingStanding of ['RESTRICTED', 'SUSPENDED'] as const) {
      expect(
        evaluateResumeChecks(
          ready({ workspace: { status: 'ACTIVE', sendingStanding, pastDueGraceOver: false } }),
        ).ready,
      ).toBe(false);
    }
  });
});

describe('canStopEnrollment (SND-07)', () => {
  it('stops live leads only', () => {
    expect(canStopEnrollment('PENDING')).toBe(true);
    expect(canStopEnrollment('ACTIVE')).toBe(true);
    expect(canStopEnrollment('PAUSED')).toBe(true);
    expect(canStopEnrollment('REPLIED')).toBe(false);
    expect(canStopEnrollment('STOPPED')).toBe(false);
  });
});
