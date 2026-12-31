import {
  NOTIFICATION_CATALOG,
  NOTIFICATION_TYPES,
  type NotificationRefs,
  parseNotificationPreferences,
  wantsEmail,
} from '@lga/contracts';
import { describe, expect, it } from 'vitest';
import { renderEmail } from '../templates.js';
import { type NotificationFacts, notificationText } from './notification-text.js';

const empty: NotificationFacts = {
  campaigns: new Map(),
  approvals: new Map(),
  leadRuns: new Map(),
  mailboxes: new Map(),
  tasks: new Map(),
  profiles: new Map(),
  discoveryRuns: new Map(),
  imports: new Map(),
  supportSessions: new Map(),
};
const facts: NotificationFacts = {
  campaigns: new Map([['c', { name: 'Spring' }]]),
  approvals: new Map([['a', { status: 'REJECTED', requestedBy: 'Mia', decidedBy: 'Ada' }]]),
  leadRuns: new Map([['r', { kind: 'REFILL', enrolled: 1, draftsQueued: 4 }]]),
  mailboxes: new Map([['m', { address: 'sam@acme.test' }]]),
  tasks: new Map([
    ['t', { conversationId: 'conv', contactName: 'Lee Park', category: 'QUESTION' as const }],
  ]),
  profiles: new Map([['p', { name: 'Acme' }]]),
  discoveryRuns: new Map([['d', { status: 'COMPLETED', found: 12 }]]),
  imports: new Map([['i', { status: 'COMPLETED', imported: 3, updated: 2 }]]),
  supportSessions: new Map([['s', { reason: 'You asked us to check your ICP.' }]]),
};
const refs: NotificationRefs = {
  campaignId: 'c',
  approvalId: 'a',
  leadRunId: 'r',
  mailboxId: 'm',
  taskId: 't',
  businessProfileId: 'p',
  discoveryRunId: 'd',
  importBatchId: 'i',
  supportSessionId: 's',
};

describe('notification text (NOT-01)', () => {
  it.each(NOTIFICATION_TYPES)('%s has a title and a link', (type) => {
    const text = notificationText(type, refs, facts);
    expect(text.title).not.toMatch(/undefined|null/);
    expect(text.body ?? '').not.toMatch(/undefined|null/);
    expect(text.path).toMatch(/^[a-z]/);
  });

  it.each(NOTIFICATION_TYPES)(
    '%s stays readable without a link when its subject is gone',
    (type) => {
      const text = notificationText(type, refs, empty);
      expect(text.title).not.toMatch(/undefined|null/);
      // These have no subject: they lead to Billing or the workspace.
      if (
        !/^(credits|billing|usage)\./.test(type) &&
        type !== 'workspace.standing_changed' &&
        type !== 'support.access_started'
      )
        expect(text.path).toBeNull();
    },
  );

  it('usage notices carry the numbers, and tell a trial from a month (ADR-0070)', () => {
    const at = (
      type: 'usage.emails_low' | 'usage.contacts_high' | 'usage.emails_reached',
      period: string,
    ) => notificationText(type, { used: 2400, limit: 3000, period }, empty);
    expect(at('usage.emails_low', '2026-12').body).toBe('2,400 of 3,000 emails sent.');
    expect(at('usage.contacts_high', '2026-12').body).toBe('2,400 of 3,000 contacts stored.');
    expect(at('usage.emails_reached', '2026-12').body).toContain('resume next month');
    expect(at('usage.emails_reached', 'total').body).toContain('Choose a plan');
  });

  it('says who, what and why', () => {
    expect(notificationText('reply.needs_response', refs, facts)).toEqual({
      title: 'Lee Park replied',
      body: 'Question',
      path: 'inbox?c=conv',
    });
    expect(notificationText('campaign.launch_decided', refs, facts).title).toBe(
      'Changes requested: Spring',
    );
    expect(notificationText('campaign.lead_run_done', refs, facts)).toMatchObject({
      body: '1 lead added, 4 drafts to review.',
      path: 'campaigns/c/review',
    });
    // An unknown code (even an inherited key) never reaches the text.
    expect(
      notificationText('mailbox.attention', { ...refs, code: 'constructor' }, facts).body,
    ).toBe('No emails are sent from it.');
  });
});

describe('notification emails (NOT-02)', () => {
  it('critical ones cannot be turned off, app-only ones are never emailed', () => {
    const off = parseNotificationPreferences({
      emails: Object.fromEntries(NOTIFICATION_TYPES.map((t) => [t, false])),
    });
    for (const type of NOTIFICATION_TYPES) {
      const { email } = NOTIFICATION_CATALOG[type];
      expect(wantsEmail(type, off), type).toBe(email === 'always');
      expect(wantsEmail(type, parseNotificationPreferences(null)), type).toBe(email !== 'none');
    }
  });

  it('billing emails say what works and what to do, and threaten no deletion (owner decision)', () => {
    const link = 'https://app.test/acme/billing';
    for (const type of [
      'billing.trial_ended',
      'billing.plan_ended',
      'billing.payment_failed',
      'billing.sending_paused',
    ] as const) {
      for (const reminder of [false, true]) {
        const email = renderEmail(type, { name: 'Sam', workspaceName: 'Acme', link, reminder });
        expect(email.subject, type).toBeTruthy();
        expect(email.text, type).toContain(link);
        expect(email.text, type).not.toMatch(/delet|remov|undefined|null/i);
      }
    }
  });

  it('lists the open replies in the digest, escaped', () => {
    const email = renderEmail('reply.digest', {
      name: 'Sam',
      workspaceName: 'Acme',
      count: 2,
      items: [
        { label: 'Lee <b>, Beta: Question', link: 'https://app.test/acme/inbox?c=1' },
        { label: 'Ann: Needs review', link: 'https://app.test/acme/inbox?c=2' },
      ],
      summaryLines: ['And 1 more in the inbox.'],
      link: 'https://app.test/acme/inbox',
    });
    expect(email.subject).toBe('2 replies need your attention');
    expect(email.html).toContain('Lee &lt;b&gt;, Beta: Question');
    expect(email.text).toContain('- Ann: Needs review\n  https://app.test/acme/inbox?c=2');
    expect(email.text).toContain('And 1 more in the inbox.');
  });
});
