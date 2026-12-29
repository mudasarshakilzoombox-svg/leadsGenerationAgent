import { REPLY_CATEGORIES, type ReplyCategory } from '@lga/contracts';
import { describe, expect, it } from 'vitest';
import {
  blockReasonOf,
  decideReplyActions,
  ownWords,
  REPLY_EFFECT_TYPES,
  unsubscribeRequested,
} from './index.js';

const decide = (category: ReplyCategory, confidence: number, injectionSuspected = false) =>
  decideReplyActions({ category, confidence, injectionSuspected }).map((e) =>
    e.type === 'lead.stage' ? `${e.type}:${e.to}` : e.type,
  );

describe('reply action gate (AIC-ACT-CLS, INB-03)', () => {
  it.each<[ReplyCategory, number, string[]]>([
    ['UNSUBSCRIBE', 0.6, ['contact.suppress']],
    ['UNSUBSCRIBE', 0.59, ['task.review']],
    ['INTERESTED', 0.7, ['task.respond', 'lead.stage:INTERESTED', 'reply.positive']],
    ['MEETING_REQUEST', 0.95, ['task.respond', 'lead.stage:INTERESTED', 'reply.positive']],
    ['INTERESTED', 0.5, ['task.review', 'task.respond']],
    ['QUESTION', 0.9, ['task.respond']],
    ['REFERRAL', 0.9, ['task.respond']],
    ['WRONG_PERSON', 0.9, ['task.respond']],
    ['NOT_INTERESTED', 0.8, ['lead.stage:NOT_INTERESTED']],
    ['NOT_INTERESTED', 0.79, []],
    ['NOT_INTERESTED', 0.6, ['task.review']],
    ['OUT_OF_OFFICE', 0.8, ['enrollments.pause']],
    ['OUT_OF_OFFICE', 0.75, []],
    ['BOUNCE', 1, []],
    ['NOT_NOW', 0.9, []],
    ['AUTO_REPLY', 0.9, []],
    ['OTHER', 0.9, []],
    ['OTHER', 0.3, ['task.review']],
  ])('%s at %d → %j', (category, confidence, expected) => {
    expect(decide(category, confidence)).toEqual(expected);
  });

  it('asks for an email only when someone waits for an answer', () => {
    const notify = (c: ReplyCategory) =>
      decideReplyActions({ category: c, confidence: 0.9, injectionSuspected: false }).some(
        (e) => e.type === 'task.respond' && e.notify,
      );
    expect(REPLY_CATEGORIES.filter(notify)).toEqual(['INTERESTED', 'MEETING_REQUEST', 'QUESTION']);
  });

  it('with a suspected injection, only an unsubscribe has an effect (every category and confidence)', () => {
    for (const category of REPLY_CATEGORIES) {
      for (let c = 0; c <= 100; c++) {
        const confidence = c / 100;
        const effects = decide(category, confidence, true);
        expect(effects).toEqual(
          category === 'UNSUBSCRIBE' && confidence >= 0.6 ? ['contact.suppress'] : ['task.review'],
        );
        for (const e of decideReplyActions({ category, confidence, injectionSuspected: false }))
          expect(REPLY_EFFECT_TYPES).toContain(e.type);
      }
    }
  });
});

describe('the deterministic opt-out', () => {
  const ours =
    'Hi Jordan,\n\nWorth a short look?\n\nMia\n\nYou can always unsubscribe with one click below.\nUnsubscribe: https://app.example/u/k1.abc.def';

  it.each([
    'Unsubscribe',
    'please UNSUBSCRIBE me',
    'Remove me!',
    'Stop e-mailing me',
    'stop emailing',
  ])('finds "%s"', (text) => expect(unsubscribeRequested(ownWords(text, ours))).toBe(true));

  it.each([
    'Sounds good, tell me more.',
    'I nearly unsubscribed, but this is relevant.',
    'Could you remove the second line?',
  ])('ignores "%s"', (text) => expect(unsubscribeRequested(ownWords(text, ours))).toBe(false));

  it('never reads our own footer as an opt-out, with or without quote marks', () => {
    const quoted = `Yes, send me more.\n\nOn Mon, 5 Jan 2026 at 10:00, Mia <mia@x.test> wrote:\n> ${ours.replaceAll('\n', '\n> ')}`;
    const unmarked = `Yes, send me more.\n\n${ours}`;
    for (const reply of [quoted, unmarked]) {
      const words = ownWords(reply, ours);
      expect(words).toContain('Yes, send me more.');
      expect(unsubscribeRequested(words)).toBe(false);
    }
  });
});

describe('why a reply cannot be sent (INB-04)', () => {
  it.each([
    ['KILL_SWITCH', 'SENDING_OFF'],
    ['SUPPRESSED', 'SUPPRESSED'],
    ['MAILBOX_CAPACITY', 'MAILBOX_NOT_CONNECTED'],
    ['WORKSPACE_BLOCKED', 'WORKSPACE_BLOCKED'],
  ] as const)('%s is shown as %s', (reason, shown) =>
    expect(blockReasonOf({ reason })).toBe(shown),
  );
});
