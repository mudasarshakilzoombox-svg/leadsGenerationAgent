import { REPLY_REVIEW_THRESHOLD, type ReplyCategory } from '@lga/contracts';
import { foldText, stripQuoted } from '../../email-engine/domain/index.js';

// What a classified reply may cause (15-ai-security-controls §6 AIC-ACT-CLS, ADR-0065). Pure: the
// model only proposes a category; these rules decide the effects, and nothing here can send,
// create a contact, act on a bounce or restart a stopped lead.

export type ReplyActionEffect =
  | { type: 'contact.suppress' }
  | { type: 'enrollments.pause' }
  | { type: 'lead.stage'; to: 'INTERESTED' | 'NOT_INTERESTED' }
  | { type: 'reply.positive' }
  | { type: 'task.respond'; notify: boolean }
  | { type: 'task.review' };

export const REPLY_EFFECT_TYPES: readonly ReplyActionEffect['type'][] = [
  'contact.suppress',
  'enrollments.pause',
  'lead.stage',
  'reply.positive',
  'task.respond',
  'task.review',
];

/** A wrong suppression is better than a wrong email: a lower bar than every other effect. */
export const UNSUBSCRIBE_THRESHOLD = 0.6;
/** Pausing and "Not interested". */
export const AUTO_ACTION_THRESHOLD = 0.8;

export interface ReplyVerdict {
  category: ReplyCategory;
  confidence: number;
  injectionSuspected: boolean;
}

export function decideReplyActions(v: ReplyVerdict): ReplyActionEffect[] {
  if (v.category === 'UNSUBSCRIBE' && v.confidence >= UNSUBSCRIBE_THRESHOLD) {
    return [{ type: 'contact.suppress' }];
  }
  // A text that tries to steer the model: a person decides everything else.
  if (v.injectionSuspected) return [{ type: 'task.review' }];

  const effects: ReplyActionEffect[] = [];
  const sure = v.confidence >= REPLY_REVIEW_THRESHOLD;
  if (!sure) effects.push({ type: 'task.review' });
  switch (v.category) {
    case 'INTERESTED':
    case 'MEETING_REQUEST':
      effects.push({ type: 'task.respond', notify: true });
      if (sure) effects.push({ type: 'lead.stage', to: 'INTERESTED' }, { type: 'reply.positive' });
      break;
    case 'QUESTION':
      effects.push({ type: 'task.respond', notify: true });
      break;
    case 'REFERRAL':
    case 'WRONG_PERSON':
      effects.push({ type: 'task.respond', notify: false });
      break;
    case 'NOT_INTERESTED':
      if (v.confidence >= AUTO_ACTION_THRESHOLD)
        effects.push({ type: 'lead.stage', to: 'NOT_INTERESTED' });
      break;
    case 'OUT_OF_OFFICE':
      if (v.confidence >= AUTO_ACTION_THRESHOLD) effects.push({ type: 'enrollments.pause' });
      break;
    // Bounces are applied only from delivery reports (TM-07); the rest are labels.
    case 'UNSUBSCRIBE':
    case 'BOUNCE':
    case 'NOT_NOW':
    case 'AUTO_REPLY':
    case 'OTHER':
      break;
  }
  return effects;
}

const UNSUBSCRIBE_LINK = /https?:\/\/\S+\/u\/\S+/i;
/** Shorter lines are kept even when our email holds the same words ("Unsubscribe"). */
const QUOTED_LINE_MIN = 20;

/**
 * The person's own words: quoted history removed (07 §7.4), then every line that is ours, for mail
 * clients that quote without a marker. Our footer says "Unsubscribe", so it must never count.
 */
export function ownWords(reply: string, ourMessage: string | null): string {
  const ours = ourMessage ? foldText(ourMessage) : '';
  return stripQuoted(reply)
    .split('\n')
    .filter((line) => {
      if (UNSUBSCRIBE_LINK.test(line)) return false;
      const folded = foldText(line);
      return !(folded.length >= QUOTED_LINE_MIN && ours.includes(folded));
    })
    .join('\n')
    .trim();
}

const REMOVAL = [/\bunsubscribe\b/, /\bremove me\b/, /\bstop e-?mailing\b/];

/**
 * The deterministic opt-out (AIC-ACT-CLS): give it `ownWords`. It works without AI, so an opt-out
 * is honoured even when every provider is down.
 */
export function unsubscribeRequested(words: string): boolean {
  const text = foldText(words);
  return REMOVAL.some((re) => re.test(text));
}
