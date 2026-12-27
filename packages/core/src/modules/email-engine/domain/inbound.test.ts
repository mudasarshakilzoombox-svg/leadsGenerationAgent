import { describe, expect, it } from 'vitest';
import {
  classifyInbound,
  type InboundFacts,
  matchThread,
  messageIdsIn,
  normalizeSubject,
  oooPausedUntil,
  ourMessageIdsIn,
  parseDeliveryStatus,
  parseDsnHeuristic,
  parseOooReturnDate,
  snippetOf,
  stripQuoted,
  syncRetryDelayMs,
} from './index.js';

const RECEIVED = new Date('2026-12-14T09:00:00Z');
const DAY = 86_400_000;

const facts = (over: Partial<InboundFacts> = {}): InboundFacts => ({
  from: 'pat@acme.example',
  subject: 'Re: Quick question',
  headers: {},
  deliveryReport: false,
  text: 'Sounds good, call me on Tuesday.',
  ...over,
});

describe('classifyInbound (07 §7, ADR-0063)', () => {
  it('a person answering is a REPLY', () => {
    expect(classifyInbound(facts())).toBe('REPLY');
  });

  it('a delivery report or a daemon sender is a BOUNCE', () => {
    expect(classifyInbound(facts({ deliveryReport: true }))).toBe('BOUNCE');
    expect(classifyInbound(facts({ from: 'mailer-daemon@mx.example' }))).toBe('BOUNCE');
    expect(classifyInbound(facts({ from: 'POSTMASTER@mx.example' }))).toBe('BOUNCE');
  });

  it('a forged bounce text from a person stays a REPLY (TM-07)', () => {
    const text = 'Delivery Status Notification (Failure)\nStatus: 5.1.1 user unknown';
    expect(classifyInbound(facts({ subject: 'Undeliverable: Quick question', text }))).toBe(
      'REPLY',
    );
  });

  it('the List-Unsubscribe mailto subject is UNSUBSCRIBE', () => {
    expect(classifyInbound(facts({ subject: 'unsubscribe', text: '' }))).toBe('UNSUBSCRIBE');
    expect(classifyInbound(facts({ subject: ' Unsubscribe ', text: '' }))).toBe('UNSUBSCRIBE');
    expect(classifyInbound(facts({ subject: 'Re: unsubscribe' }))).toBe('UNSUBSCRIBE');
    // Asking in words is a reply for the Phase 4 classifier, not a deterministic opt-out.
    expect(classifyInbound(facts({ subject: 'Re: Quick question', text: 'unsubscribe me' }))).toBe(
      'REPLY',
    );
  });

  it.each([
    ['en', 'Automatic reply: Quick question', 'I am out of the office until 4 January.'],
    ['de', 'Abwesenheitsnotiz: Quick question', 'Ich bin bis zum 5. Januar nicht im Büro.'],
    ['fr', 'Réponse automatique : Quick question', "Je suis absent du bureau jusqu'au 5 janvier."],
    [
      'es',
      'Respuesta automática: Quick question',
      'Estoy fuera de la oficina hasta el 5 de enero.',
    ],
    ['nl', 'Automatisch antwoord: Quick question', 'Ik ben afwezig tot en met 5 januari.'],
  ])('an out-of-office notice (%s) is OUT_OF_OFFICE', (_lang, subject, text) => {
    expect(
      classifyInbound(facts({ subject, text, headers: { 'auto-submitted': 'auto-replied' } })),
    ).toBe('OUT_OF_OFFICE');
  });

  it('an OOO phrase alone in the subject is enough, even without headers', () => {
    expect(classifyInbound(facts({ subject: 'Out of Office: Quick question', text: '' }))).toBe(
      'OUT_OF_OFFICE',
    );
  });

  it('other auto-replies are AUTO_REPLY (they neither stop nor pause)', () => {
    const text = 'Thank you for contacting us. We received your message.';
    expect(classifyInbound(facts({ text, headers: { 'auto-submitted': 'auto-replied' } }))).toBe(
      'AUTO_REPLY',
    );
    expect(classifyInbound(facts({ text, headers: { 'x-autoreply': 'yes' } }))).toBe('AUTO_REPLY');
    expect(classifyInbound(facts({ text, headers: { precedence: 'auto_reply' } }))).toBe(
      'AUTO_REPLY',
    );
  });

  it('Auto-Submitted: no is a person', () => {
    expect(classifyInbound(facts({ headers: { 'auto-submitted': 'no' } }))).toBe('REPLY');
  });

  it('bulk and list mail is AUTO_REPLY', () => {
    expect(classifyInbound(facts({ headers: { precedence: 'bulk' } }))).toBe('AUTO_REPLY');
    expect(classifyInbound(facts({ headers: { 'list-id': '<news.acme.example>' } }))).toBe(
      'AUTO_REPLY',
    );
  });
});

describe('normalizeSubject', () => {
  it('strips reply and forward prefixes in several languages', () => {
    expect(normalizeSubject('Re: RE: Fwd: Quick question')).toBe('quick question');
    expect(normalizeSubject('AW: WG: Quick question')).toBe('quick question');
    expect(normalizeSubject('SV: TR: Antw: Quick  question')).toBe('quick question');
    expect(normalizeSubject('Re[2]: Quick question')).toBe('quick question');
    expect(normalizeSubject(null)).toBe('');
  });
});

describe('out-of-office return date (SND-04 AC2)', () => {
  const at = (s: string) => new Date(`${s}T00:00:00Z`).getTime();

  it('reads month names in five languages, the day after "until"', () => {
    expect(parseOooReturnDate('back on 4 January 2027', RECEIVED)?.getTime()).toBe(
      at('2027-01-04'),
    );
    expect(parseOooReturnDate('out until 4 January 2027', RECEIVED)?.getTime()).toBe(
      at('2027-01-05'),
    );
    expect(parseOooReturnDate('zurück am 5. Januar', RECEIVED)?.getTime()).toBe(at('2027-01-05'));
    expect(parseOooReturnDate('de retour le 5 janvier', RECEIVED)?.getTime()).toBe(
      at('2027-01-05'),
    );
    expect(parseOooReturnDate('regreso el 5 de enero de 2027', RECEIVED)?.getTime()).toBe(
      at('2027-01-05'),
    );
    expect(parseOooReturnDate('terug op 5 januari', RECEIVED)?.getTime()).toBe(at('2027-01-05'));
    expect(parseOooReturnDate('Back January 5th, 2027', RECEIVED)?.getTime()).toBe(
      at('2027-01-05'),
    );
  });

  it('reads numeric and ISO dates, day first', () => {
    expect(parseOooReturnDate('back on 05.01.2027', RECEIVED)?.getTime()).toBe(at('2027-01-05'));
    expect(parseOooReturnDate('back on 2027-01-05', RECEIVED)?.getTime()).toBe(at('2027-01-05'));
    expect(parseOooReturnDate('back on 18/12', RECEIVED)?.getTime()).toBe(at('2026-12-18'));
  });

  it('takes the latest date of a range and ignores dates in the past', () => {
    const text = 'Away from 1 December to 20 December 2026; back 21 December 2026.';
    expect(parseOooReturnDate(text, RECEIVED)?.getTime()).toBe(at('2026-12-21'));
    expect(parseOooReturnDate('I was away on 1 December 2026', RECEIVED)).toBeNull();
    expect(parseOooReturnDate('No date here', RECEIVED)).toBeNull();
  });

  it('a date without a year rolls to the next occurrence', () => {
    expect(parseOooReturnDate('back on 3 March', RECEIVED)?.getTime()).toBe(at('2027-03-03'));
  });

  it('is clamped to [tomorrow, +30 days] and defaults to +7 days (TM-07)', () => {
    const r = RECEIVED.getTime();
    expect(oooPausedUntil(null, RECEIVED).getTime()).toBe(r + 7 * DAY);
    expect(oooPausedUntil(new Date(r + 2 * 60_000), RECEIVED).getTime()).toBe(r + DAY);
    expect(oooPausedUntil(new Date('2099-01-01'), RECEIVED).getTime()).toBe(r + 30 * DAY);
    expect(oooPausedUntil(new Date(r + 10 * DAY), RECEIVED).getTime()).toBe(r + 10 * DAY);
    // "until 2099" parses to nothing within a year: the default applies.
    expect(
      oooPausedUntil(parseOooReturnDate('until 1 January 2099', RECEIVED), RECEIVED).getTime(),
    ).toBe(r + 7 * DAY);
  });
});

describe('delivery reports', () => {
  it('reads the per-recipient blocks of message/delivery-status', () => {
    const content = [
      'Reporting-MTA: dns; mx.example',
      '',
      'Final-Recipient: rfc822; <Pat@Acme.example>',
      'Action: failed',
      'Status: 5.1.1 (user unknown)',
      '',
      'Final-Recipient: rfc822; lee@acme.example',
      'Action: delayed',
      'Status: 4.4.1',
    ].join('\r\n');
    expect(parseDeliveryStatus(content)).toEqual([
      { recipient: 'pat@acme.example', action: 'failed', status: '5.1.1' },
      { recipient: 'lee@acme.example', action: 'delayed', status: '4.4.1' },
    ]);
  });

  it('a heuristic bounce is permanent only for 5.x.x without delay wording', () => {
    expect(parseDsnHeuristic('550 5.1.1 <pat@acme.example>: user unknown')).toEqual({
      status: '5.1.1',
      addresses: ['pat@acme.example'],
      permanent: true,
    });
    expect(
      parseDsnHeuristic('Delivery delayed, will retry. 5.4.7 pat@acme.example').permanent,
    ).toBe(false);
    expect(parseDsnHeuristic('452 4.2.2 mailbox full pat@acme.example').permanent).toBe(false);
  });

  it('finds Message-IDs in quoted headers and our own ids anywhere', () => {
    const ours = '<0193f1c2-7a1b-7c3d-8e4f-123456789abc.abcdefghijklmnop@mail.example>';
    expect(messageIdsIn(`Subject: x\r\nMessage-ID: ${ours}\r\n`)).toEqual([ours]);
    expect(ourMessageIdsIn(`forwarded ... ${ours.toUpperCase()} ...`)).toEqual([ours]);
    expect(ourMessageIdsIn('<abc@other.example>')).toEqual([]);
  });
});

describe('quoted history', () => {
  it('keeps only the new part of a reply', () => {
    const text = [
      'Yes, Tuesday works.',
      '',
      'On Mon, 14 Dec 2026 at 09:00, Sam <sam@seller.example> wrote:',
      '> Would Tuesday work?',
    ].join('\n');
    expect(stripQuoted(text)).toBe('Yes, Tuesday works.');
    expect(stripQuoted('Ja.\nAm 14.12.2026 schrieb Sam <s@x.example>:\n> Hallo')).toBe('Ja.');
    expect(stripQuoted('Oui.\n> cité')).toBe('Oui.');
    expect(snippetOf('a'.repeat(300), 10)).toBe(`${'a'.repeat(9)}…`);
  });
});

describe('matchThread (07 §7.3)', () => {
  const c = (id: string) => ({ conversationId: id, contactId: 'k', recipientId: 'r' });
  it('the first rule that finds a conversation wins', () => {
    expect(
      matchThread({
        byHeaders: null,
        byProviderThread: c('b'),
        byQuotedId: c('c'),
        bySenderAndSubject: c('d'),
      }),
    ).toEqual({ rule: 2, candidate: c('b') });
    expect(
      matchThread({
        byHeaders: c('a'),
        byProviderThread: c('b'),
        byQuotedId: null,
        bySenderAndSubject: null,
      }),
    ).toEqual({ rule: 1, candidate: c('a') });
    expect(
      matchThread({
        byHeaders: null,
        byProviderThread: null,
        byQuotedId: null,
        bySenderAndSubject: c('d'),
      }),
    ).toEqual({ rule: 4, candidate: c('d') });
    expect(
      matchThread({
        byHeaders: null,
        byProviderThread: null,
        byQuotedId: null,
        bySenderAndSubject: null,
      }),
    ).toEqual({ rule: 5, candidate: null });
  });
});

describe('syncRetryDelayMs', () => {
  it('starts at 3 minutes, doubles, and caps at 60', () => {
    expect([1, 2, 3, 4, 5, 6, 10].map((n) => syncRetryDelayMs(n) / 60_000)).toEqual([
      3, 6, 12, 24, 48, 60, 60,
    ]);
    expect(syncRetryDelayMs(0)).toBe(3 * 60_000);
  });
});
