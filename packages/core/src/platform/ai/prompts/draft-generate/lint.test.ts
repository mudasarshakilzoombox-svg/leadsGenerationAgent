import { describe, expect, it } from 'vitest';
import { hasBlocking, type LintContext, lintDraft, toPlainText, wordCount } from './lint.js';

const CTX: LintContext = {
  allowedDomains: ['brightdesk.test', 'cal.example.com'],
  allowedContacts: ['sam@brightdesk.test', '+44 20 7946 0958'],
  evidence: [
    'Brightdesk cuts ticket handling time by 40% for support teams.',
    'Used by Northwind and Contoso.',
    'Winner of the 2025 SupportOps award.',
  ],
  bannedPhrases: ['synergy', 'game-changer'],
  signature: 'Sam Lee\nHead of Growth, Brightdesk',
  senderName: 'Sam Lee',
  firstName: 'Priya',
  companyName: 'Acme Health',
  factsUsed: 0,
};

const BODY = [
  'Hi Priya,',
  '',
  'Support teams at Acme Health often juggle tickets across tools. Brightdesk cuts ticket handling time by 40%.',
  '',
  'Would a 15-minute call next week make sense?',
  '',
  'Sam Lee',
  'Head of Growth, Brightdesk',
].join('\n');

const codes = (subject: string, body: string, ctx: Partial<LintContext> = {}) =>
  lintDraft({ subject, body }, { ...CTX, ...ctx }).map((i) => `${i.severity}:${i.code}`);

describe('lintDraft (CAM-05)', () => {
  it('passes a clean, personal, sourced draft', () => {
    expect(codes('Faster ticket handling at Acme Health', BODY)).toEqual([]);
  });

  it('blocks empty and over-long subjects and bodies (OUT-04)', () => {
    expect(codes('', BODY)).toContain('BLOCK:SUBJECT_EMPTY');
    expect(codes('x'.repeat(61), BODY)).toContain('BLOCK:SUBJECT_TOO_LONG');
    expect(codes('Hi', '')).toContain('BLOCK:BODY_EMPTY');
    const long = `Hi Priya,\n${'word '.repeat(151)}\nSam Lee\nHead of Growth, Brightdesk`;
    expect(codes('Hi', long)).toContain('BLOCK:BODY_TOO_LONG');
    // The signature does not count towards the limit; a custom limit is capped at 250.
    const exactly150 = `${'word '.repeat(150)}\nSam Lee\nHead of Growth, Brightdesk`;
    expect(codes('Hi Priya', exactly150)).not.toContain('BLOCK:BODY_TOO_LONG');
    expect(codes('Hi', long, { maxBodyWords: 400 })).not.toContain('BLOCK:BODY_TOO_LONG');
  });

  it('blocks unresolved placeholders (OUT-05)', () => {
    for (const p of ['{{firstName}}', '[First name]', '<company>', 'INSERT', 'TODO', 'XXX'])
      expect(codes('Hello', BODY.replace('Priya', p)), p).toContain('BLOCK:PLACEHOLDER');
  });

  it('allows links to the profile domain and booking host, blocks others (OUT-06)', () => {
    const ok = BODY.replace(
      'Would',
      'See https://www.brightdesk.test/pricing or cal.example.com/sam. Would',
    );
    expect(codes('Hi Priya', ok)).toEqual([]);
    for (const link of ['https://evil.example/x', 'bit.ly/abc', 'http://10.0.0.1/a', 'other.io'])
      expect(codes('Hi Priya', BODY.replace('Would', `Look: ${link}. Would`)), link).toContain(
        'BLOCK:LINK_NOT_ALLOWED',
      );
    expect(codes('Hi Priya', BODY.replace('Would', 'javascript:alert(1) Would'))).toContain(
      'BLOCK:LINK_NOT_ALLOWED',
    );
  });

  it("blocks someone else's email or phone, allows the sender's (OUT-07)", () => {
    expect(
      codes(
        'Hi Priya',
        BODY.replace('Would', 'Email sam@brightdesk.test or +44 20 7946 0958. Would'),
      ),
    ).toEqual([]);
    expect(codes('Hi Priya', BODY.replace('Would', 'Email john@acme.com. Would'))).toContain(
      'BLOCK:CONTACT_DATA',
    );
    expect(codes('Hi Priya', BODY.replace('Would', 'Call +1 415 555 0199. Would'))).toContain(
      'BLOCK:CONTACT_DATA',
    );
  });

  it('blocks claims that are not in the evidence (OUT-08)', () => {
    const claim = (s: string) =>
      lintDraft({ subject: 'Hi Priya', body: BODY.replace('Would', `${s} Would`) }, CTX).filter(
        (i) => i.code === 'UNSUPPORTED_CLAIM',
      );
    expect(claim('We cut costs by 60%.')[0]?.excerpt).toBe('60%');
    expect(claim('It costs $499 a month.')).toHaveLength(1);
    expect(claim('We save teams 3x the time.')).toHaveLength(1);
    expect(claim('Customers like Globex rely on us.')).toHaveLength(1);
    expect(claim('We are an award-winning team.')).toHaveLength(0); // "award" is in the evidence
    expect(claim('Results are guaranteed.')).toHaveLength(1);
    // Supported: numbers and names that are in the evidence, years and meeting lengths.
    expect(claim('Teams like Northwind and Contoso use us.')).toHaveLength(0);
    expect(claim('Since 2019 we have helped teams.')).toHaveLength(0);
    expect(claim('A 30-minute demo?')).toHaveLength(0);
    // The lead's own company name is never a claim.
    expect(
      lintDraft(
        { subject: 'Hi', body: 'Hi Priya, 3M teams…\nSam Lee' },
        { ...CTX, companyName: '3M' },
      ).filter((i) => i.code === 'UNSUPPORTED_CLAIM'),
    ).toHaveLength(0);
  });

  it('blocks brand-voice phrases to avoid and warns on spam phrases (OUT-09)', () => {
    expect(codes('Hi Priya', BODY.replace('Would', 'A real game-changer. Would'))).toContain(
      'BLOCK:BANNED_PHRASE',
    );
    const spam = codes('URGENT!! Act now', BODY);
    expect(spam).toContain('WARN:SPAM_PHRASE');
    expect(hasBlocking(lintDraft({ subject: 'Act now', body: BODY }, CTX))).toBe(false);
  });

  it('warns on footer text, missing signature and missing personalisation', () => {
    expect(codes('Hi', `${BODY}\nUnsubscribe here`)).toContain('WARN:FOOTER_TEXT');
    expect(codes('Hi Priya', BODY.replace('Sam Lee\n', ''))).toContain('WARN:MISSING_SIGNATURE');
    const generic = 'Hello,\n\nWould a call make sense?\n\nSam Lee\nHead of Growth, Brightdesk';
    expect(codes('Quick question', generic)).toContain('WARN:NO_PERSONALISATION');
    expect(codes('Quick question', generic, { factsUsed: 1 })).not.toContain(
      'WARN:NO_PERSONALISATION',
    );
    expect(codes('Hi Priya', BODY, { htmlRemoved: true })).toContain('WARN:HTML_REMOVED');
  });
});

describe('toPlainText (OUT-10)', () => {
  it('strips tags and entities and reports it', () => {
    expect(toPlainText('<p>Hi &amp; welcome</p><p>Bye<br>now</p>')).toEqual({
      text: 'Hi & welcome\n\nBye\nnow',
      htmlRemoved: true,
    });
    expect(toPlainText('Plain\r\n\r\n\r\ntext')).toEqual({
      text: 'Plain\n\ntext',
      htmlRemoved: false,
    });
  });

  it('counts words', () => {
    expect(wordCount(' one  two\nthree ')).toBe(3);
  });
});
