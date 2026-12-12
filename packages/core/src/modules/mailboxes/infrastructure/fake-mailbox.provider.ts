import type { MailboxErrorCode } from '@lga/contracts';
import type { MailSendFailure } from '../domain/index.js';
import { FAKE_INBOX_FIRST_UID, type FakeInboxStore, MemoryInboxStore } from './fake-inbox-store.js';
import type {
  ConnectionHealth,
  ImapInboxBatch,
  ImapInboxCursor,
  MailboxContext,
  MailboxProvider,
  RawMessage,
  SmtpSendResult,
} from './mailbox-provider.js';

// Offline mailbox provider for INTEGRATIONS_MODE=fake (dev, CI, e2e; never production, env.ts).
// The password chooses the outcome, so every error path can be exercised from the UI:
//   fake_ok…           connects (INBOX UIDNEXT 101, Sent folder "Sent")
//   fake_invalid…      wrong password
//   fake_apppassword…  app password required
//   fake_tls…          TLS failure on SMTP
//   fake_unreachable…  IMAP host unreachable
//   fake_timeout…      SMTP timeout
// Anything else is a wrong password. A host ending in `.invalid` is unreachable.
//
// Sending (P3.4, ADR-0060): a `fake_ok…` mailbox accepts every message and keeps its Message-ID in
// a "Sent folder" (the SentStore: in memory for tests, a file in dev so a crashed worker still
// finds it, like a real server). Tests can script the next send outcomes per mailbox.
//
// Inbox sync (P3.6, ADR-0063): the inbox is a FakeInboxStore (in memory for tests, a file in dev),
// filled by tests, the dev CLI and the Gate 3 chaos run. UIDVALIDITY is 1 unless a test changes
// it, to exercise the resync.

const OUTCOMES: [string, { server: 'smtp' | 'imap'; code: MailboxErrorCode }][] = [
  ['fake_invalid', { server: 'smtp', code: 'AUTH_FAILED' }],
  ['fake_apppassword', { server: 'smtp', code: 'APP_PASSWORD_REQUIRED' }],
  ['fake_tls', { server: 'smtp', code: 'TLS_ERROR' }],
  ['fake_unreachable', { server: 'imap', code: 'HOST_UNREACHABLE' }],
  ['fake_timeout', { server: 'smtp', code: 'TIMEOUT' }],
];

/** Where the fake keeps the Message-IDs it "sent" (no addresses or bodies). */
export interface FakeSentStore {
  add(mailboxId: string, rfcMessageId: string): Promise<void>;
  has(mailboxId: string, rfcMessageId: string): Promise<boolean>;
}

export class MemorySentStore implements FakeSentStore {
  private readonly sent = new Map<string, Set<string>>();
  add(mailboxId: string, rfcMessageId: string): Promise<void> {
    const set = this.sent.get(mailboxId) ?? new Set<string>();
    set.add(rfcMessageId);
    this.sent.set(mailboxId, set);
    return Promise.resolve();
  }
  has(mailboxId: string, rfcMessageId: string): Promise<boolean> {
    return Promise.resolve(this.sent.get(mailboxId)?.has(rfcMessageId) ?? false);
  }
}

/**
 * A scripted send outcome (tests):
 * - `failure`: the submission fails like this, nothing is kept;
 * - `accept-then-throw`: the message is kept in Sent, then the call throws, like a process that
 *   dies after the server accepted the message (ADR-0023's crash window);
 * - `lost`: the call throws without keeping anything (a submission that never arrived).
 */
export type FakeSendScript =
  { kind: 'failure'; failure: MailSendFailure } | { kind: 'accept-then-throw' } | { kind: 'lost' };

export class FakeMailboxProvider implements MailboxProvider {
  readonly kind = 'SMTP_IMAP' as const;
  /** Every verify call, for tests (settings without the password). */
  readonly calls: { mailboxId: string | null; smtpHost: string; imapHost: string }[] = [];
  /** Every send attempt, for tests: the mailbox and Message-ID only. */
  readonly sends: { mailboxId: string | null; rfcMessageId: string }[] = [];
  /** Every Sent append, for tests. */
  readonly appended: { mailboxId: string | null; rfcMessageId: string }[] = [];
  private readonly overrides = new Map<string, ConnectionHealth>();
  private readonly scripts = new Map<string, FakeSendScript[]>();

  /** Every inbox fetch, for tests (mailbox and cursor only). */
  readonly fetches: { mailboxId: string | null; cursor: ImapInboxCursor | null }[] = [];
  private readonly uidValidity = new Map<string, string>();

  constructor(
    private readonly store: FakeSentStore = new MemorySentStore(),
    /** Submission time, half before and half after the message is kept (Gate 3 chaos). */
    private readonly latencyMs = 0,
    readonly inbox: FakeInboxStore = new MemoryInboxStore(),
  ) {}

  /** Tests: renumber a mailbox's inbox (UIDVALIDITY changes, sync must resync). */
  setUidValidity(mailboxId: string, value: string): void {
    this.uidValidity.set(mailboxId, value);
  }

  async fetchInbox(
    ctx: MailboxContext,
    cursor: ImapInboxCursor | null,
    opts: { limit: number; resyncSince: Date },
  ): Promise<ImapInboxBatch> {
    this.fetches.push({ mailboxId: ctx.mailboxId, cursor });
    const health = this.evaluate(ctx);
    if (!health.ok) {
      const error = new Error('fake: IMAP login failed') as Error & {
        authenticationFailed?: boolean;
      };
      if (health.code === 'AUTH_FAILED' || health.code === 'APP_PASSWORD_REQUIRED') {
        error.authenticationFailed = true;
      }
      throw error;
    }
    const id = ctx.mailboxId ?? 'unknown';
    const uidValidity = this.uidValidity.get(id) ?? '1';
    const uidNext = await this.inbox.uidNext(id);
    if (!cursor)
      return { items: [], cursor: { uidValidity, uidNext }, resynced: false, more: false };
    const resynced = cursor.uidValidity !== uidValidity;
    const all = resynced
      ? (await this.inbox.list(id, FAKE_INBOX_FIRST_UID)).filter(
          (m) => m.receivedAt.getTime() >= opts.resyncSince.getTime(),
        )
      : await this.inbox.list(id, cursor.uidNext);
    const take = all.slice(0, opts.limit);
    const more = all.length > take.length;
    const last = take.at(-1)?.uid;
    return {
      items: take.map((m) => ({
        providerMessageId: String(m.uid),
        providerThreadId: null,
        raw: m.raw,
        receivedAt: m.receivedAt,
      })),
      cursor: {
        uidValidity,
        uidNext: more && last !== undefined ? last + 1 : Math.max(uidNext, (last ?? 0) + 1),
      },
      resynced,
      more,
    };
  }

  private pause(): Promise<void> {
    return this.latencyMs > 0
      ? new Promise((resolve) => setTimeout(resolve, this.latencyMs / 2))
      : Promise.resolve();
  }

  /** Tests: the next sends of this mailbox follow these outcomes, in order. */
  scriptSends(mailboxId: string, ...outcomes: FakeSendScript[]): void {
    this.scripts.set(mailboxId, [...(this.scripts.get(mailboxId) ?? []), ...outcomes]);
  }

  async sendRaw(ctx: MailboxContext, message: RawMessage): Promise<SmtpSendResult> {
    const id = ctx.mailboxId ?? 'unknown';
    this.sends.push({ mailboxId: ctx.mailboxId, rfcMessageId: message.rfcMessageId });
    const script = this.scripts.get(id)?.shift();
    if (script?.kind === 'failure') return { ok: false, failure: script.failure };
    if (script?.kind === 'lost') throw new Error('fake: connection lost during submission');
    const health = this.evaluate(ctx);
    if (!health.ok) {
      const stage = health.code === 'AUTH_FAILED' || health.code === 'APP_PASSWORD_REQUIRED';
      return {
        ok: false,
        failure: {
          transport: 'SMTP',
          stage: stage ? 'AUTH' : 'CONNECT',
          responseCode: stage ? 535 : null,
          enhancedStatus: stage ? '5.7.8' : null,
          code: stage ? 'EAUTH' : 'ECONNECTION',
          noReply: !stage,
        },
      };
    }
    await this.pause();
    await this.store.add(id, message.rfcMessageId);
    await this.pause();
    if (script?.kind === 'accept-then-throw') throw new Error('fake: crashed after accept');
    return { ok: true };
  }

  async findSent(ctx: MailboxContext, rfcMessageId: string): Promise<boolean> {
    return this.store.has(ctx.mailboxId ?? 'unknown', rfcMessageId);
  }

  async appendToSent(ctx: MailboxContext, message: RawMessage): Promise<void> {
    this.appended.push({ mailboxId: ctx.mailboxId, rfcMessageId: message.rfcMessageId });
    await this.store.add(ctx.mailboxId ?? 'unknown', message.rfcMessageId);
  }

  /** Tests: the next checks of this mailbox return this outcome (null clears it). */
  setOutcome(mailboxId: string, outcome: ConnectionHealth | null): void {
    if (outcome) this.overrides.set(mailboxId, outcome);
    else this.overrides.delete(mailboxId);
  }

  verifyConnection(ctx: MailboxContext): Promise<ConnectionHealth> {
    return Promise.resolve(this.outcome(ctx));
  }

  private outcome(ctx: MailboxContext): ConnectionHealth {
    const { smtp, imap } = ctx.settings;
    this.calls.push({ mailboxId: ctx.mailboxId, smtpHost: smtp.host, imapHost: imap.host });
    return this.evaluate(ctx);
  }

  private evaluate(ctx: MailboxContext): ConnectionHealth {
    const { smtp, imap, password } = ctx.settings;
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
