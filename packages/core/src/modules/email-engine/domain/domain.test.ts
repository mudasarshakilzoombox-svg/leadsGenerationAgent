import { describe, expect, it } from 'vitest';
import {
  classifyDsnStatus,
  classifySendFailure,
  decideStuckSend,
  evaluateReplyPolicy,
  evaluateSendPolicy,
  lgaRef,
  outboundMessageId,
  REPLY_CHECKS,
  type ReplySnapshot,
  SEND_CHECKS,
  type SendSnapshot,
  senderDomain,
  STUCK_SEND_GIVE_UP_MS,
} from './index.js';

const NOW = new Date('2026-12-10T10:00:00Z');
const DAY = 86_400_000;

function snapshot(over: Partial<SendSnapshot> = {}): SendSnapshot {
  return {
    now: NOW,
    workspace: { status: 'ACTIVE', standing: 'GOOD', trialEndsAt: null, pastDueGraceOver: false },
    killSwitches: { global: false, workspace: false, mailbox: false },
    campaignActive: true,
    enrollmentActive: true,
    replied: false,
    suppressed: false,
    email: {
      status: 'VALID',
      verifiedAt: new Date(NOW.getTime() - 5 * DAY),
      allowCatchAll: false,
      catchAllCapReached: false,
      freshDays: 60,
    },
    countryPolicy: 'ALLOWED',
    draft: { approved: true, contentUnchanged: true, factsPresent: true },
    footer: { physicalAddress: true, privacyNoticeUrl: true },
    mailbox: { connected: true, sentToday: 3, dailyCap: 30, inWindow: true },
    allowance: { ok: true },
    trialing: false,
    approval: { required: false, satisfied: true },
    ...over,
  };
}

function blocked(over: Partial<SendSnapshot>) {
  const r = evaluateSendPolicy(snapshot(over));
  if (r.ok) throw new Error('expected a block');
  return r.block;
}

describe('SendPolicy (07 §4.1)', () => {
  it('runs the thirteen checks in table order', () => {
    expect(SEND_CHECKS.map(([id]) => id)).toEqual([
      'SP-01',
      'SP-02',
      'SP-03',
      'SP-04',
      'SP-05',
      'SP-06',
      'SP-07',
      'SP-08',
      'SP-09',
      'SP-10',
      'SP-11',
      'SP-12',
      'SP-13',
    ]);
  });

  it('allows a clean send with a branded result', () => {
    const r = evaluateSendPolicy(snapshot());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.allowed.evaluatedAt).toBe(NOW);
  });

  it('SP-01 blocks suspended, read-only, past-due after grace and an expired trial', () => {
    const ws = snapshot().workspace;
    expect(blocked({ workspace: { ...ws, standing: 'SUSPENDED' } }).reason).toBe(
      'WORKSPACE_BLOCKED',
    );
    expect(blocked({ workspace: { ...ws, status: 'READ_ONLY' } }).check).toBe('SP-01');
    expect(
      blocked({ workspace: { ...ws, status: 'PAST_DUE', pastDueGraceOver: true } }).check,
    ).toBe('SP-01');
    expect(evaluateSendPolicy(snapshot({ workspace: { ...ws, status: 'PAST_DUE' } })).ok).toBe(
      true,
    );
    expect(
      blocked({
        workspace: { ...ws, status: 'TRIALING', trialEndsAt: new Date(NOW.getTime() - 1) },
      }).check,
    ).toBe('SP-01');
    expect(
      evaluateSendPolicy(
        snapshot({
          workspace: { ...ws, status: 'TRIALING', trialEndsAt: new Date(NOW.getTime() + DAY) },
        }),
      ).ok,
    ).toBe(true);
    // WARNING and RESTRICTED standing still send.
    expect(evaluateSendPolicy(snapshot({ workspace: { ...ws, standing: 'RESTRICTED' } })).ok).toBe(
      true,
    );
  });

  it('SP-02 blocks on any kill switch and says which (SA-03)', () => {
    for (const k of ['global', 'workspace', 'mailbox'] as const) {
      const killSwitches = { global: false, workspace: false, mailbox: false, [k]: true };
      expect(blocked({ killSwitches })).toMatchObject({
        check: 'SP-02',
        reason: 'KILL_SWITCH',
        detail: k.toUpperCase(),
      });
    }
  });

  it('SP-01 marks a suspension so the campaign pauses (SA-02)', () => {
    const ws = snapshot().workspace;
    expect(blocked({ workspace: { ...ws, standing: 'SUSPENDED' } }).detail).toBe('SUSPENDED');
    expect(blocked({ workspace: { ...ws, status: 'READ_ONLY' } }).detail).not.toBe('SUSPENDED');
  });

  it('SP-03 needs an active campaign and enrollment', () => {
    expect(blocked({ campaignActive: false }).reason).toBe('NOT_ACTIVE');
    expect(blocked({ enrollmentActive: false }).reason).toBe('NOT_ACTIVE');
  });

  it('SP-04 blocks after a reply, SP-05 when suppressed', () => {
    expect(blocked({ replied: true })).toMatchObject({ check: 'SP-04', reason: 'REPLIED' });
    expect(blocked({ suppressed: true })).toMatchObject({ check: 'SP-05', reason: 'SUPPRESSED' });
  });

  describe('SP-06', () => {
    const email = snapshot().email;
    it('blocks a VALID address checked more than 60 days ago as STALE, at the boundary too', () => {
      expect(
        evaluateSendPolicy(
          snapshot({ email: { ...email, verifiedAt: new Date(NOW.getTime() - 60 * DAY) } }),
        ).ok,
      ).toBe(true);
      expect(
        blocked({ email: { ...email, verifiedAt: new Date(NOW.getTime() - 60 * DAY - 1) } }),
      ).toMatchObject({ check: 'SP-06', reason: 'EMAIL_NOT_SENDABLE', detail: 'STALE' });
    });
    it('re-checks UNVERIFIED and UNKNOWN, refuses INVALID, DISPOSABLE, ROLE, NOT_FOUND', () => {
      expect(blocked({ email: { ...email, status: 'UNVERIFIED' } }).detail).toBe('STALE');
      expect(blocked({ email: { ...email, status: 'UNKNOWN' } }).detail).toBe('STALE');
      for (const status of ['INVALID', 'DISPOSABLE', 'ROLE', 'NOT_FOUND'] as const) {
        expect(blocked({ email: { ...email, status } }).detail).toBe('NOT_SENDABLE');
      }
    });
    it('allows CATCH_ALL only with the campaign opt-in and under the 10% cap', () => {
      const catchAll = { ...email, status: 'CATCH_ALL' as const };
      expect(blocked({ email: catchAll }).detail).toBe('NOT_SENDABLE');
      expect(evaluateSendPolicy(snapshot({ email: { ...catchAll, allowCatchAll: true } })).ok).toBe(
        true,
      );
      expect(
        blocked({ email: { ...catchAll, allowCatchAll: true, catchAllCapReached: true } }).detail,
      ).toBe('CATCH_ALL_CAP');
    });
  });

  it('SP-07 blocks a country policy that is not ALLOWED', () => {
    expect(blocked({ countryPolicy: 'BLOCKED' }).reason).toBe('COUNTRY_POLICY');
    expect(blocked({ countryPolicy: 'NEEDS_ATTESTATION' }).check).toBe('SP-07');
  });

  it('SP-08 needs an approved, unchanged draft whose facts still exist', () => {
    const draft = snapshot().draft;
    for (const k of ['approved', 'contentUnchanged', 'factsPresent'] as const) {
      expect(blocked({ draft: { ...draft, [k]: false } }).reason).toBe('DRAFT_NOT_APPROVED');
    }
  });

  it('SP-09 needs the footer address and privacy notice', () => {
    expect(blocked({ footer: { physicalAddress: false, privacyNoticeUrl: true } }).check).toBe(
      'SP-09',
    );
    expect(blocked({ footer: { physicalAddress: true, privacyNoticeUrl: false } }).reason).toBe(
      'FOOTER_INCOMPLETE',
    );
  });

  it('SP-10 reports the mailbox cause', () => {
    const mailbox = snapshot().mailbox;
    expect(blocked({ mailbox: { ...mailbox, connected: false } }).detail).toBe('NOT_CONNECTED');
    expect(blocked({ mailbox: { ...mailbox, sentToday: 30 } }).detail).toBe('DAILY_CAP');
    expect(blocked({ mailbox: { ...mailbox, inWindow: false } }).detail).toBe('OUTSIDE_WINDOW');
  });

  it('SP-11 is the monthly allowance, SP-12 the trial limits', () => {
    expect(blocked({ allowance: { ok: false, limit: 'MONTH' } })).toMatchObject({
      check: 'SP-11',
      reason: 'EMAIL_LIMIT_REACHED',
    });
    expect(blocked({ allowance: { ok: false, limit: 'TOTAL' } })).toMatchObject({
      check: 'SP-12',
      reason: 'TRIAL_LIMIT',
      detail: 'TOTAL',
    });
    expect(blocked({ allowance: { ok: false, limit: 'DAY' } }).detail).toBe('DAY');
  });

  it('SP-13 holds a Member campaign without approval when approval applies', () => {
    expect(blocked({ approval: { required: true, satisfied: false } })).toMatchObject({
      check: 'SP-13',
      reason: 'APPROVAL_MISSING',
    });
    expect(evaluateSendPolicy(snapshot({ approval: { required: true, satisfied: true } })).ok).toBe(
      true,
    );
    expect(
      evaluateSendPolicy(snapshot({ approval: { required: false, satisfied: false } })).ok,
    ).toBe(true);
  });

  it('reports the first failing check only', () => {
    expect(blocked({ suppressed: true, replied: true, countryPolicy: 'BLOCKED' }).check).toBe(
      'SP-04',
    );
  });
});

describe('classifySendFailure (07 §4.3)', () => {
  const smtp = (
    stage: 'CONNECT' | 'AUTH' | 'ENVELOPE' | 'DATA' | 'UNKNOWN',
    responseCode: number | null,
    enhancedStatus: string | null = null,
    code: string | null = null,
  ) =>
    classifySendFailure({
      transport: 'SMTP',
      stage,
      responseCode,
      enhancedStatus,
      code,
      noReply: responseCode === null,
    });

  it('maps SMTP replies', () => {
    expect(smtp('ENVELOPE', 421).class).toBe('TRANSIENT');
    expect(smtp('ENVELOPE', 450).class).toBe('TRANSIENT');
    expect(smtp('ENVELOPE', 451).class).toBe('TRANSIENT');
    expect(smtp('ENVELOPE', 452).class).toBe('TRANSIENT');
    expect(smtp('AUTH', 535).class).toBe('AUTH');
    expect(smtp('ENVELOPE', 550, '5.1.1').class).toBe('HARD_BOUNCE');
    expect(smtp('ENVELOPE', 550).class).toBe('HARD_BOUNCE');
    expect(smtp('DATA', 550, '5.7.1').class).toBe('THROTTLE');
    expect(smtp('DATA', 554).class).toBe('PERMANENT');
    expect(smtp('DATA', 550, '5.1.1').code).toBe('SMTP_550_5.1.1');
  });

  it('treats a lost connection from DATA on as UNCERTAIN, before it as TRANSIENT', () => {
    expect(smtp('DATA', null).class).toBe('UNCERTAIN');
    expect(smtp('UNKNOWN', null).class).toBe('UNCERTAIN');
    expect(smtp('CONNECT', null, null, 'ECONNECTION').class).toBe('TRANSIENT');
    expect(smtp('ENVELOPE', null).class).toBe('TRANSIENT');
  });

  it('maps Graph and Gmail HTTP outcomes', () => {
    const http = (kind: string, httpStatus: number | null, providerMessage: string | null = null) =>
      classifySendFailure({ transport: 'HTTP', kind, httpStatus, providerMessage });
    expect(http('TIMEOUT', null).class).toBe('UNCERTAIN');
    expect(http('UNAVAILABLE', null).class).toBe('UNCERTAIN');
    expect(http('INVALID_RESPONSE', 200).class).toBe('UNCERTAIN');
    expect(http('UNAVAILABLE', 503).class).toBe('TRANSIENT');
    expect(http('RATE_LIMITED', 429).class).toBe('TRANSIENT');
    expect(http('AUTH', 401).class).toBe('AUTH');
    expect(http('QUOTA_EXHAUSTED', 429).class).toBe('THROTTLE');
    expect(http('INVALID_REQUEST', 403, 'User-rate limit exceeded: sending limit').class).toBe(
      'THROTTLE',
    );
    expect(http('INVALID_REQUEST', 400).class).toBe('PERMANENT');
  });

  it('maps mailbox and unknown failures', () => {
    expect(classifySendFailure({ transport: 'MAILBOX', code: 'AUTH_FAILED' }).class).toBe('AUTH');
    expect(classifySendFailure({ transport: 'MAILBOX', code: 'CREDENTIALS_MISSING' }).class).toBe(
      'AUTH',
    );
    expect(classifySendFailure({ transport: 'MAILBOX', code: 'HOST_UNREACHABLE' }).class).toBe(
      'TRANSIENT',
    );
    expect(classifySendFailure({ transport: 'UNKNOWN' }).class).toBe('UNCERTAIN');
  });
});

describe('decideStuckSend (ADR-0023 §5)', () => {
  it('follows the decision table and never resends an uncertain send', () => {
    expect(decideStuckSend({ lookup: 'FOUND', reliableSentCopies: false, ageMs: 0 })).toBe('SENT');
    expect(decideStuckSend({ lookup: 'NOT_FOUND', reliableSentCopies: true, ageMs: 0 })).toBe(
      'FAILED',
    );
    expect(decideStuckSend({ lookup: 'NOT_FOUND', reliableSentCopies: false, ageMs: 0 })).toBe(
      'UNCONFIRMED',
    );
    expect(decideStuckSend({ lookup: 'UNKNOWN', reliableSentCopies: true, ageMs: 1000 })).toBe(
      'RETRY_LATER',
    );
    expect(
      decideStuckSend({
        lookup: 'UNKNOWN',
        reliableSentCopies: true,
        ageMs: STUCK_SEND_GIVE_UP_MS,
      }),
    ).toBe('UNCONFIRMED');
  });
});

describe('Message-ID and X-LGA-Ref', () => {
  const input = {
    messageId: '019b0000-0000-7000-8000-000000000001',
    recipientId: '019b0000-0000-7000-8000-000000000002',
    stepId: '019b0000-0000-7000-8000-000000000003',
    senderAddress: 'Ana@Example.COM',
  };
  it('is deterministic per row and carries no address local part', () => {
    const id = outboundMessageId(input);
    expect(id).toBe(outboundMessageId(input));
    expect(id).toMatch(/^<019b0000-0000-7000-8000-000000000001\.[a-z2-7]{16}@example\.com>$/);
    expect(id).not.toContain('ana');
    expect(outboundMessageId({ ...input, stepId: input.recipientId })).not.toBe(id);
  });
  it('rejects a malformed sender domain', () => {
    expect(() => senderDomain('a@-bad-.com')).toThrow();
    expect(() => senderDomain('a@localhost')).toThrow();
  });
  it('makes an opaque, keyed reference', () => {
    const ref = lgaRef('key-one', input.messageId);
    expect(ref).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(lgaRef('key-two', input.messageId)).not.toBe(ref);
  });
});

describe('classifyDsnStatus (SND-06)', () => {
  it('treats a failed 5.x.x as hard and a failed 4.x.x as soft', () => {
    expect(classifyDsnStatus('5.1.1', 'failed')).toBe('HARD');
    expect(classifyDsnStatus('5.7.1', 'Failed')).toBe('HARD');
    expect(classifyDsnStatus('4.2.2', 'failed')).toBe('SOFT');
    expect(classifyDsnStatus('4.4.7', null)).toBe('SOFT');
  });
  it('ignores delays and successful delivery reports', () => {
    expect(classifyDsnStatus('4.4.7', 'delayed')).toBe('IGNORE');
    expect(classifyDsnStatus('2.0.0', 'delivered')).toBe('IGNORE');
    expect(classifyDsnStatus('2.0.0', 'failed')).toBe('IGNORE');
    expect(classifyDsnStatus('5.1.1', 'relayed')).toBe('IGNORE');
  });
  it('never suppresses on an unparseable status', () => {
    expect(classifyDsnStatus(null, 'failed')).toBe('SOFT');
    expect(classifyDsnStatus('550 5.1.1 user unknown', 'failed')).toBe('SOFT');
  });
});

describe("the policy of a person's own reply (07 §4.2, INB-04, ADR-0066)", () => {
  const reply = (over: Partial<ReplySnapshot> = {}) =>
    evaluateReplyPolicy({
      now: NOW,
      workspace: snapshot().workspace,
      killSwitches: { global: false, workspace: false, mailbox: false },
      suppressed: false,
      mailboxConnected: true,
      ...over,
    });
  const off = { global: false, workspace: false, mailbox: false };
  const ws = snapshot().workspace;

  it('checks SP-01, SP-02, SP-05 and the connected part of SP-10, nothing of a campaign', () => {
    expect(REPLY_CHECKS).toEqual(['SP-01', 'SP-02', 'SP-05', 'SP-10']);
    const r = reply();
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.allowed.evaluatedAt).toBe(NOW);
  });

  it.each<[string, Partial<ReplySnapshot>, string, string]>([
    ['suspended', { workspace: { ...ws, standing: 'SUSPENDED' } }, 'SP-01', 'WORKSPACE_BLOCKED'],
    ['read-only', { workspace: { ...ws, status: 'READ_ONLY' } }, 'SP-01', 'WORKSPACE_BLOCKED'],
    ['switched off', { killSwitches: { ...off, global: true } }, 'SP-02', 'KILL_SWITCH'],
    ['workspace switch', { killSwitches: { ...off, workspace: true } }, 'SP-02', 'KILL_SWITCH'],
    ['mailbox switch', { killSwitches: { ...off, mailbox: true } }, 'SP-02', 'KILL_SWITCH'],
    ['suppressed', { suppressed: true }, 'SP-05', 'SUPPRESSED'],
    ['disconnected', { mailboxConnected: false }, 'SP-10', 'MAILBOX_CAPACITY'],
  ])('blocks: %s', (_name, over, check, reason) => {
    const r = reply(over);
    expect(r).toMatchObject({ ok: false, block: { check, reason } });
  });
});
