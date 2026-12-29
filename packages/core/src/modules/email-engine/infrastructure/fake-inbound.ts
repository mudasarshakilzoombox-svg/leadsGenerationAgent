import { randomUUID } from 'node:crypto';

// Test messages for the fake mailboxes (INTEGRATIONS_MODE=fake only, ADR-0063): what a prospect,
// an out-of-office responder or a mail server would send back to one of our outbound messages.
// Used by the dev CLI (`dev:inbound`), the Gate 3 chaos run and the integration tests.

export const FAKE_INBOUND_KINDS = [
  'reply',
  'ooo',
  'auto',
  'dsn-hard',
  'dsn-soft',
  'unsubscribe',
] as const;
export type FakeInboundKind = (typeof FAKE_INBOUND_KINDS)[number];

export interface FakeInboundOriginal {
  /** `<…>` Message-ID of our outbound message. */
  rfcMessageId: string;
  subject: string | null;
  /** The prospect's address (our outbound `To`). */
  recipientEmail: string;
  /** The sending mailbox's address. */
  mailboxEmail: string;
}

const CRLF = '\r\n';
const DAY = 86_400_000;
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const longDate = (d: Date): string =>
  `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;

function headers(lines: Record<string, string>): string {
  return Object.entries(lines)
    .map(([k, v]) => `${k}: ${v}`)
    .join(CRLF);
}

/** A raw RFC 5322 message answering `original` the way `kind` says. */
export function buildFakeInbound(
  kind: FakeInboundKind,
  original: FakeInboundOriginal,
  now: Date = new Date(),
  opts: { oooDays?: number } = {},
): Buffer {
  const subject = original.subject ?? '';
  const domain = original.mailboxEmail.split('@')[1] ?? 'localhost';
  const common = {
    'Message-ID': `<${randomUUID()}@inbound-dev.example>`,
    Date: now.toUTCString(),
    'MIME-Version': '1.0',
  };
  const threaded = {
    'In-Reply-To': original.rfcMessageId,
    References: original.rfcMessageId,
  };
  const plain = 'text/plain; charset=utf-8';

  if (kind === 'dsn-hard' || kind === 'dsn-soft') {
    const hard = kind === 'dsn-hard';
    const boundary = `dsn-${randomUUID()}`;
    const status = hard ? '5.1.1' : '4.2.2';
    const diagnostic = hard
      ? 'smtp; 550 5.1.1 The email account that you tried to reach does not exist'
      : 'smtp; 452 4.2.2 The email account that you tried to reach is over quota';
    return Buffer.from(
      [
        headers({
          ...common,
          From: `Mail Delivery Subsystem <mailer-daemon@${domain}>`,
          To: original.mailboxEmail,
          Subject: 'Delivery Status Notification (Failure)',
          'Auto-Submitted': 'auto-replied',
          'Content-Type': `multipart/report; report-type=delivery-status; boundary="${boundary}"`,
        }),
        '',
        `--${boundary}`,
        `Content-Type: ${plain}`,
        '',
        `Your message to ${original.recipientEmail} could not be delivered.`,
        '',
        `--${boundary}`,
        'Content-Type: message/delivery-status',
        '',
        `Reporting-MTA: dns; mx.${domain}`,
        '',
        `Final-Recipient: rfc822; ${original.recipientEmail}`,
        'Action: failed',
        `Status: ${status}`,
        `Diagnostic-Code: ${diagnostic}`,
        '',
        `--${boundary}`,
        'Content-Type: text/rfc822-headers',
        '',
        `Message-ID: ${original.rfcMessageId}`,
        `From: ${original.mailboxEmail}`,
        `To: ${original.recipientEmail}`,
        `Subject: ${subject}`,
        '',
        `--${boundary}--`,
        '',
      ].join(CRLF),
      'utf8',
    );
  }

  const from = original.recipientEmail;
  const to = original.mailboxEmail;
  const body = (h: Record<string, string>, text: string): Buffer =>
    Buffer.from(
      [headers({ ...common, From: from, To: to, 'Content-Type': plain, ...h }), '', text, ''].join(
        CRLF,
      ),
      'utf8',
    );

  switch (kind) {
    case 'reply': {
      // Text and HTML like a real mail app, with a remote image ("Show images", 01-frontend §10).
      const line = 'Thanks for reaching out. This sounds interesting, can we talk next week?';
      const boundary = `alt-${randomUUID()}`;
      return body(
        {
          Subject: `Re: ${subject}`,
          ...threaded,
          'Content-Type': `multipart/alternative; boundary="${boundary}"`,
        },
        [
          `--${boundary}`,
          `Content-Type: ${plain}`,
          '',
          line,
          '',
          `On ${now.toUTCString()}, ${to} wrote:`,
          '> (quoted outreach email)',
          '',
          `--${boundary}`,
          'Content-Type: text/html; charset=utf-8',
          '',
          `<p>${line}</p><p><img src="https://images.example/logo.gif" alt="Logo" width="40" height="40"></p>`,
          '',
          `--${boundary}--`,
        ].join(CRLF),
      );
    }
    case 'ooo': {
      const back = new Date(now.getTime() + (opts.oooDays ?? 5) * DAY);
      return body(
        { Subject: `Automatic reply: ${subject}`, 'Auto-Submitted': 'auto-replied', ...threaded },
        `I am out of the office until ${longDate(back)} with limited access to email.`,
      );
    }
    case 'auto':
      return body(
        { Subject: `Re: ${subject}`, 'Auto-Submitted': 'auto-replied', ...threaded },
        'Thank you for contacting us. This is an automated confirmation that we received your message.',
      );
    case 'unsubscribe':
      return body({ Subject: 'unsubscribe' }, '');
  }
}
