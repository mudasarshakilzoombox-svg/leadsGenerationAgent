import { dnsFix, suggestedSpf } from '@lga/contracts';
import { describe, expect, it } from 'vitest';
import {
  addressDomain,
  bounceRate,
  checkSettings,
  consumerDomainProvider,
  dkimSelectorsToCheck,
  effectiveDailyLimit,
  evaluateDkim,
  evaluateDmarc,
  evaluateMx,
  evaluateSpf,
  isAuthError,
  mailboxStatusAfter,
  type MailboxState,
  mailErrorCode,
  mailFailure,
  newRampUp,
  normalizeMailPassword,
  parseRampUp,
  parseSpf,
  presetForHosts,
  spfLookups,
  standingDailyCap,
} from './index.js';

const day = (n: number) => new Date(Date.UTC(2026, 11, 1 + n, 12));

describe('ramp-up and effective daily limit (MBX-05 AC2)', () => {
  const ramp = newRampUp(day(0));

  it('starts at 5 and adds 3 per UTC day up to the limit', () => {
    expect(effectiveDailyLimit(30, ramp, day(0))).toEqual({ limit: 5, rampingUp: true });
    expect(effectiveDailyLimit(30, ramp, day(1))).toEqual({ limit: 8, rampingUp: true });
    expect(effectiveDailyLimit(30, ramp, day(8))).toEqual({ limit: 29, rampingUp: true });
    expect(effectiveDailyLimit(30, ramp, day(9))).toEqual({ limit: 30, rampingUp: false });
    expect(effectiveDailyLimit(30, ramp, day(60))).toEqual({ limit: 30, rampingUp: false });
  });

  it('never exceeds a lower daily limit, and a missing ramp-up uses the limit', () => {
    expect(effectiveDailyLimit(3, ramp, day(0))).toEqual({ limit: 3, rampingUp: false });
    expect(effectiveDailyLimit(40, null, day(0))).toEqual({ limit: 40, rampingUp: false });
  });

  it('parses stored ramp-ups and rejects junk', () => {
    expect(parseRampUp(JSON.parse(JSON.stringify(ramp)))).toEqual(ramp);
    expect(parseRampUp({})).toBeNull();
    expect(parseRampUp({ startedAt: 'nope' })).toBeNull();
    expect(parseRampUp(null)).toBeNull();
  });
});

describe('settings check (MBX-05 AC3)', () => {
  it('needs the acknowledgement for a new limit above 50', () => {
    expect(checkSettings(30, { dailyLimit: 60 })).toEqual({
      ok: false,
      code: 'HIGH_LIMIT_NOT_ACKNOWLEDGED',
    });
    expect(checkSettings(30, { dailyLimit: 60, acknowledgeHighLimit: true })).toEqual({
      ok: true,
      highLimitAcknowledged: true,
    });
    expect(checkSettings(30, { dailyLimit: 50 })).toEqual({
      ok: true,
      highLimitAcknowledged: false,
    });
  });

  it('accepts an unchanged high limit and refuses more than 100', () => {
    expect(checkSettings(70, { dailyLimit: 70 }).ok).toBe(true);
    expect(checkSettings(70, {}).ok).toBe(true);
    expect(checkSettings(30, { dailyLimit: 101, acknowledgeHighLimit: true })).toEqual({
      ok: false,
      code: 'LIMIT_TOO_HIGH',
    });
  });
});

describe('mailbox status machine (MBX-06 AC2, ADR-0053)', () => {
  const connected: MailboxState = { status: 'CONNECTED', statusReason: null, pausedUntil: null };
  const now = day(3);

  it('marks auth failures DISCONNECTED and notifies', () => {
    expect(mailboxStatusAfter(connected, { type: 'AUTH_FAILED' })).toEqual({
      status: 'DISCONNECTED',
      statusReason: 'AUTH_FAILED',
      pausedUntil: null,
      notify: true,
    });
    const disconnected = { ...connected, status: 'DISCONNECTED', statusReason: 'AUTH_FAILED' };
    expect(mailboxStatusAfter(disconnected as MailboxState, { type: 'AUTH_FAILED' })).toBeNull();
    // A good daily check does not clear a credential failure; new credentials do.
    expect(mailboxStatusAfter(disconnected as MailboxState, { type: 'CHECK_OK' })).toBeNull();
    expect(mailboxStatusAfter(disconnected as MailboxState, { type: 'RECONNECTED' })?.status).toBe(
      'CONNECTED',
    );
  });

  it('puts unreachable mailboxes in ERROR and clears it on a good check', () => {
    const error = mailboxStatusAfter(connected, { type: 'CONNECTION_FAILED' });
    expect(error).toMatchObject({
      status: 'ERROR',
      statusReason: 'CONNECTION_FAILED',
      notify: true,
    });
    expect(
      mailboxStatusAfter({ ...connected, ...error!, pausedUntil: null }, { type: 'CHECK_OK' }),
    ).toMatchObject({ status: 'CONNECTED', statusReason: null, notify: false });
    const paused: MailboxState = { status: 'PAUSED', statusReason: 'MANUAL', pausedUntil: null };
    expect(mailboxStatusAfter(paused, { type: 'CONNECTION_FAILED' })).toBeNull();
  });

  it('pauses on throttling for 24 h, then resumes on its own', () => {
    const t = mailboxStatusAfter(connected, { type: 'THROTTLED', now })!;
    expect(t).toMatchObject({ status: 'PAUSED', statusReason: 'THROTTLED', notify: true });
    expect(t.pausedUntil!.getTime() - now.getTime()).toBe(24 * 3600 * 1000);
    const state: MailboxState = {
      status: 'PAUSED',
      statusReason: 'THROTTLED',
      pausedUntil: t.pausedUntil,
    };
    expect(mailboxStatusAfter(state, { type: 'THROTTLE_EXPIRED', now })).toBeNull();
    expect(mailboxStatusAfter(state, { type: 'THROTTLE_EXPIRED', now: day(5) })).toMatchObject({
      status: 'CONNECTED',
      notify: false,
    });
  });

  it('never resumes a manual pause automatically, and throttling keeps it manual', () => {
    const manual: MailboxState = { status: 'PAUSED', statusReason: 'MANUAL', pausedUntil: null };
    expect(mailboxStatusAfter(manual, { type: 'THROTTLE_EXPIRED', now: day(9) })).toBeNull();
    expect(mailboxStatusAfter(manual, { type: 'THROTTLED', now })).toBeNull();
    expect(mailboxStatusAfter(manual, { type: 'RESUME' })?.status).toBe('CONNECTED');
  });

  it('pauses above 5% hard bounces over 7 days, only from 20 sends', () => {
    expect(
      mailboxStatusAfter(connected, { type: 'BOUNCES', sent: 19, hardBounces: 19 }),
    ).toBeNull();
    expect(
      mailboxStatusAfter(connected, { type: 'BOUNCES', sent: 100, hardBounces: 5 }),
    ).toBeNull();
    expect(
      mailboxStatusAfter(connected, { type: 'BOUNCES', sent: 100, hardBounces: 6 }),
    ).toMatchObject({ status: 'PAUSED', statusReason: 'BOUNCE_RATE', notify: true });
    expect(bounceRate(19, 3)).toBeNull();
    expect(bounceRate(40, 2)).toBe(0.05);
  });

  it('refuses to pause or resume a disconnected mailbox', () => {
    const d: MailboxState = {
      status: 'DISCONNECTED',
      statusReason: 'AUTH_FAILED',
      pausedUntil: null,
    };
    expect(mailboxStatusAfter(d, { type: 'PAUSE' })).toBeNull();
    expect(mailboxStatusAfter(d, { type: 'RESUME' })).toBeNull();
    expect(mailboxStatusAfter(connected, { type: 'PAUSE' })).toMatchObject({
      status: 'PAUSED',
      statusReason: 'MANUAL',
      notify: false,
    });
  });
});

describe('mail error mapping (MBX-02 AC2)', () => {
  it.each([
    [
      {
        code: 'EAUTH',
        responseCode: 535,
        response: '535 5.7.8 Username and Password not accepted',
      },
      'AUTH_FAILED',
    ],
    [
      {
        code: 'EAUTH',
        responseCode: 534,
        response: '534-5.7.9 Application-specific password required.',
      },
      'APP_PASSWORD_REQUIRED',
    ],
    [{ authenticationFailed: true, serverResponseCode: 'AUTHENTICATIONFAILED' }, 'AUTH_FAILED'],
    [
      { response: '[ALERT] Application-specific password required: https://support.google.com' },
      'APP_PASSWORD_REQUIRED',
    ],
    [{ code: 'DEPTH_ZERO_SELF_SIGNED_CERT', message: 'self-signed certificate' }, 'TLS_ERROR'],
    [{ code: 'ERR_TLS_CERT_ALTNAME_INVALID' }, 'TLS_ERROR'],
    [{ code: 'ESOCKET', message: 'wrong version number' }, 'TLS_ERROR'],
    [{ code: 'ETLS', message: 'Server does not support STARTTLS' }, 'TLS_ERROR'],
    [{ code: 'ECONNREFUSED' }, 'HOST_UNREACHABLE'],
    [{ code: 'ESOCKET', message: 'connect ECONNREFUSED 127.0.0.1:1' }, 'HOST_UNREACHABLE'],
    [{ code: 'HOST_UNREACHABLE' }, 'HOST_UNREACHABLE'],
    [{ code: 'ENOTFOUND' }, 'HOST_UNREACHABLE'],
    [{ code: 'ETIMEDOUT' }, 'TIMEOUT'],
    [{ code: 'TIMEOUT' }, 'TIMEOUT'],
    [{ code: 'HOST_NOT_ALLOWED' }, 'HOST_NOT_ALLOWED'],
    [{ message: 'something odd' }, 'UNKNOWN'],
  ] as const)('%o → %s', (shape, code) => {
    expect(mailErrorCode(shape)).toBe(code);
  });

  it('points the failure at the field to fix', () => {
    expect(mailFailure('smtp', 'AUTH_FAILED').field).toBe('password');
    expect(mailFailure('imap', 'TLS_ERROR').field).toBe('imap.port');
    expect(mailFailure('smtp', 'HOST_UNREACHABLE').field).toBe('smtp.host');
    expect(isAuthError('APP_PASSWORD_REQUIRED')).toBe(true);
    expect(isAuthError('TIMEOUT')).toBe(false);
  });
});

describe('SPF (MBX-04, 07 §9)', () => {
  const reached = (...d: string[]) => new Set(d);

  it('parses terms and counts lookups', () => {
    const record = 'v=spf1 ip4:1.2.3.4 a mx include:_spf.google.com redirect=x.test -all';
    expect(parseSpf(record).map((t) => t.name)).toEqual([
      'ip4',
      'a',
      'mx',
      'include',
      'redirect',
      'all',
    ]);
    expect(spfLookups(record)).toEqual({ follow: ['_spf.google.com', 'x.test'], cost: 4 });
  });

  it('passes one record that includes the provider', () => {
    const r = evaluateSpf({
      txt: ['google-site-verification=x', 'v=spf1 include:_spf.google.com ~all'],
      lookups: 4,
      reached: reached('_spf.google.com', '_netblocks.google.com'),
      expectedInclude: '_spf.google.com',
    });
    expect(r.status).toBe('PASS');
    expect(r.found).toEqual(['v=spf1 include:_spf.google.com ~all']);
  });

  it('fails several records, +all, too many lookups or a missing provider', () => {
    const base = {
      lookups: 1,
      reached: reached('_spf.google.com'),
      expectedInclude: '_spf.google.com',
    };
    expect(evaluateSpf({ ...base, txt: [] }).status).toBe('MISSING');
    expect(evaluateSpf({ ...base, txt: ['v=spf1 -all', 'v=spf1 ~all'] }).problems[0]!.code).toBe(
      'SPF_MULTIPLE',
    );
    expect(
      evaluateSpf({ ...base, txt: ['v=spf1 include:_spf.google.com +all'] }).problems[0]!.code,
    ).toBe('SPF_PLUS_ALL');
    expect(
      evaluateSpf({ ...base, lookups: 11, txt: ['v=spf1 include:_spf.google.com ~all'] })
        .problems[0]!.code,
    ).toBe('SPF_TOO_MANY_LOOKUPS');
    expect(
      evaluateSpf({ ...base, reached: reached(), txt: ['v=spf1 include:other.test ~all'] })
        .problems[0]!.code,
    ).toBe('SPF_PROVIDER_MISSING');
    expect(evaluateSpf({ ...base, txt: null }).status).toBe('UNKNOWN');
  });

  it('passes a generic host with an advisory to check the include', () => {
    const r = evaluateSpf({
      txt: ['v=spf1 mx ?all'],
      lookups: 1,
      reached: reached(),
      expectedInclude: null,
    });
    expect(r.status).toBe('PASS');
    expect(r.advisories.map((a) => a.code)).toEqual(['SPF_PROVIDER_UNKNOWN', 'SPF_NEUTRAL']);
  });

  it('suggests a merged record, never a second one', () => {
    expect(suggestedSpf(null, '_spf.google.com')).toBe('v=spf1 include:_spf.google.com ~all');
    expect(suggestedSpf('v=spf1 include:a.test -all', '_spf.google.com')).toBe(
      'v=spf1 include:a.test include:_spf.google.com -all',
    );
    expect(suggestedSpf('v=spf1 mx +all', null)).toBe('v=spf1 mx ~all');
    expect(suggestedSpf('v=spf1 include:_spf.google.com ~all', '_spf.google.com')).toBe(
      'v=spf1 include:_spf.google.com ~all',
    );
  });
});

describe('DKIM, DMARC and MX (07 §9)', () => {
  it('passes one valid key and reports which selector', () => {
    const r = evaluateDkim([
      { selector: 'google', txt: [] },
      { selector: 'selector1', txt: ['v=DKIM1; k=rsa; p=MIIBIjANBg'] },
    ]);
    expect(r).toMatchObject({ status: 'PASS', selector: 'selector1' });
  });

  it('fails an empty (revoked) key, misses no key, and is unknown when DNS failed', () => {
    expect(evaluateDkim([{ selector: 's1', txt: ['v=DKIM1; p='] }]).status).toBe('FAIL');
    expect(evaluateDkim([{ selector: 's1', txt: ['unrelated'] }]).status).toBe('MISSING');
    expect(evaluateDkim([{ selector: 's1', txt: null }]).status).toBe('UNKNOWN');
  });

  it('passes a live key beside empty rotation slots, and is unknown (not revoked) when the live one did not resolve', () => {
    // Hostinger: hostingermail-a holds the key, -b and -c are published as `v=DKIM1;p=`.
    const slots = [
      { selector: 'hostingermail-b', txt: ['v=DKIM1;p='] },
      { selector: 'hostingermail-c', txt: ['v=DKIM1;p='] },
    ];
    expect(
      evaluateDkim([
        { selector: 'hostingermail-a', txt: ['v=DKIM1;k=rsa;p=MIIBIjANBgkq'] },
        ...slots,
      ]),
    ).toMatchObject({ status: 'PASS', selector: 'hostingermail-a' });
    const timedOut = evaluateDkim([{ selector: 'hostingermail-a', txt: null }, ...slots]);
    expect(timedOut.status).toBe('UNKNOWN');
    expect(timedOut.problems[0]?.text).toContain('hostingermail-a');
  });

  it('passes DMARC with a policy and advises on p=none', () => {
    const none = evaluateDmarc(['v=DMARC1; p=none; rua=mailto:x@y.test']);
    expect(none).toMatchObject({ status: 'PASS', policy: 'none' });
    expect(none.advisories[0]!.code).toBe('DMARC_POLICY_NONE');
    expect(evaluateDmarc(['v=DMARC1; p=reject']).advisories).toEqual([]);
    expect(evaluateDmarc([]).status).toBe('MISSING');
    expect(evaluateDmarc(['v=DMARC1; rua=mailto:x@y.test']).status).toBe('FAIL');
    expect(evaluateDmarc(['v=DMARC1; p=none', 'v=DMARC1; p=reject']).status).toBe('FAIL');
  });

  it('needs MX records for replies', () => {
    expect(evaluateMx(['mx1.test']).status).toBe('PASS');
    expect(evaluateMx([]).status).toBe('MISSING');
    expect(evaluateMx(['.']).status).toBe('FAIL');
    expect(evaluateMx(null).status).toBe('UNKNOWN');
  });
});

describe('addresses, consumer domains and presets', () => {
  it('detects consumer domains with country variants', () => {
    expect(consumerDomainProvider('gmail.com')).toBe('Google');
    expect(consumerDomainProvider('hotmail.co.uk')).toBe('Microsoft');
    expect(consumerDomainProvider('yahoo.fr')).toBe('Yahoo');
    expect(consumerDomainProvider('ICLOUD.com')).toBe('Apple');
    expect(consumerDomainProvider('acme.com')).toBeNull();
    expect(consumerDomainProvider('notgmail.com')).toBeNull();
  });

  it('finds presets, selectors and normalizes addresses and Gmail app passwords', () => {
    expect(addressDomain('Ann@Acme.COM')).toBe('acme.com');
    expect(presetForHosts('smtp.gmail.com')).toBe('gmail');
    expect(presetForHosts('smtp.office365.com')).toBe('outlook_com');
    expect(presetForHosts('mail.acme.com')).toBeNull();
    expect(dkimSelectorsToCheck('outlook_com', ['custom']).slice(0, 4)).toEqual([
      'selector1',
      'selector2',
      'custom',
      'google',
    ]);
    // Hostinger's DKIM keys live at hostingermail-a/-b/-c (CNAMEs to its DKIM hosts).
    expect(dkimSelectorsToCheck('hostinger', []).slice(0, 3)).toEqual([
      'hostingermail-a',
      'hostingermail-b',
      'hostingermail-c',
    ]);
    expect(normalizeMailPassword('gmail', 'abcd efgh ijkl mnop')).toBe('abcdefghijklmnop');
    expect(normalizeMailPassword('generic', 'pass word')).toBe('pass word');
  });

  it('builds fix steps per DNS host', () => {
    const fix = dnsFix('DMARC', 'cloudflare', {
      domain: 'acme.com',
      spfInclude: null,
      existingSpf: null,
      dkimSelector: null,
      providerLabel: null,
    });
    expect(fix.record).toEqual({
      type: 'TXT',
      name: '_dmarc',
      value: 'v=DMARC1; p=none; adkim=r; aspf=r',
    });
    expect(fix.steps[0]).toContain('Cloudflare');
    const spf = dnsFix('SPF', 'other', {
      domain: 'acme.com',
      spfInclude: '_spf.google.com',
      existingSpf: 'v=spf1 mx -all',
      dkimSelector: 'google',
      providerLabel: 'Google',
    });
    expect(spf.record?.value).toBe('v=spf1 mx include:_spf.google.com -all');
    expect(spf.summary).toContain('exactly one');
  });
});

describe('standingDailyCap (SA-02, owner decision 2026-12-11)', () => {
  it('halves the cap while RESTRICTED, at least 1', () => {
    expect(standingDailyCap(50, 'RESTRICTED')).toBe(25);
    expect(standingDailyCap(5, 'RESTRICTED')).toBe(2);
    expect(standingDailyCap(1, 'RESTRICTED')).toBe(1);
  });
  it('keeps the cap otherwise', () => {
    expect(standingDailyCap(50, 'GOOD')).toBe(50);
    expect(standingDailyCap(50, 'WARNING')).toBe(50);
  });
});
