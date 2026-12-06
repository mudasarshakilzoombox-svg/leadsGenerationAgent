import type { MailboxErrorCode } from '@lga/contracts';
import type { ConnectionHealth, MailboxContext, MailboxProvider } from './mailbox-provider.js';

// Offline mailbox provider for INTEGRATIONS_MODE=fake (dev, CI, e2e; never production, env.ts).
// The password chooses the outcome, so every error path can be exercised from the UI:
//   fake_ok…           connects (INBOX UIDNEXT 101, Sent folder "Sent")
//   fake_invalid…      wrong password
//   fake_apppassword…  app password required
//   fake_tls…          TLS failure on SMTP
//   fake_unreachable…  IMAP host unreachable
//   fake_timeout…      SMTP timeout
// Anything else is a wrong password. A host ending in `.invalid` is unreachable.

const OUTCOMES: [string, { server: 'smtp' | 'imap'; code: MailboxErrorCode }][] = [
  ['fake_invalid', { server: 'smtp', code: 'AUTH_FAILED' }],
  ['fake_apppassword', { server: 'smtp', code: 'APP_PASSWORD_REQUIRED' }],
  ['fake_tls', { server: 'smtp', code: 'TLS_ERROR' }],
  ['fake_unreachable', { server: 'imap', code: 'HOST_UNREACHABLE' }],
  ['fake_timeout', { server: 'smtp', code: 'TIMEOUT' }],
];

export class FakeMailboxProvider implements MailboxProvider {
  readonly kind = 'SMTP_IMAP' as const;
  /** Every verify call, for tests (settings without the password). */
  readonly calls: { mailboxId: string | null; smtpHost: string; imapHost: string }[] = [];
  private readonly overrides = new Map<string, ConnectionHealth>();

  /** Tests: the next checks of this mailbox return this outcome (null clears it). */
  setOutcome(mailboxId: string, outcome: ConnectionHealth | null): void {
    if (outcome) this.overrides.set(mailboxId, outcome);
    else this.overrides.delete(mailboxId);
  }

  verifyConnection(ctx: MailboxContext): Promise<ConnectionHealth> {
    return Promise.resolve(this.outcome(ctx));
  }

  private outcome(ctx: MailboxContext): ConnectionHealth {
    const { smtp, imap, password } = ctx.settings;
    this.calls.push({ mailboxId: ctx.mailboxId, smtpHost: smtp.host, imapHost: imap.host });
    const override = ctx.mailboxId ? this.overrides.get(ctx.mailboxId) : undefined;
    if (override) return override;
    if (smtp.host.endsWith('.invalid'))
      return { ok: false, server: 'smtp', code: 'HOST_UNREACHABLE' };
    if (imap.host.endsWith('.invalid'))
      return { ok: false, server: 'imap', code: 'HOST_UNREACHABLE' };
    for (const [prefix, failure] of OUTCOMES) {
      if (password.startsWith(prefix)) return { ok: false, ...failure };
    }
    if (!password.startsWith('fake_ok')) return { ok: false, server: 'smtp', code: 'AUTH_FAILED' };
    return { ok: true, imap: { uidValidity: '1', uidNext: 101, sentFolder: 'Sent' } };
  }
}
