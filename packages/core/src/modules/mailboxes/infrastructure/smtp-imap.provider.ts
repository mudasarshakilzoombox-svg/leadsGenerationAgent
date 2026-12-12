import type { ConnectionOptions } from 'node:tls';
import type { MailboxErrorCode, MailServer } from '@lga/contracts';
// eslint-disable-next-line no-restricted-imports -- the SMTP/IMAP mailbox adapter (ADR-0053)
import { ImapFlow } from 'imapflow';
// eslint-disable-next-line no-restricted-imports -- the SMTP/IMAP mailbox adapter (ADR-0053)
import { createTransport } from 'nodemailer';
import {
  enhancedStatusOf,
  type MailSendFailure,
  mailErrorCode,
  type MailErrorShape,
  smtpStage,
} from '../domain/index.js';
import {
  type ConnectionHealth,
  type ImapInboxBatch,
  type ImapInboxCursor,
  type ImapProbe,
  type RawInbound,
  type MailboxContext,
  type MailboxProvider,
  MailHostError,
  type MailHostPolicy,
  type RawMessage,
  type SmtpSendResult,
} from './mailbox-provider.js';

// SMTP/IMAP mailboxes (PRD MBX-02, 07 §3.1, ADR-0053): the connection test, and since P3.4 the
// raw send, the Sent lookup and the Sent append (ADR-0060). Connects to the pinned public address
// with the server name for SNI and the certificate check; TLS is always required (implicit TLS or
// STARTTLS), certificates are always verified, plaintext never.

export interface SmtpImapProviderOptions {
  hostPolicy: MailHostPolicy;
  /** Whole test, both servers in parallel (07 §3.1: 15 s). */
  timeoutMs?: number;
  /**
   * TESTS ONLY: lets integration tests accept the self-signed certificates of local test servers.
   * The module factory never sets it.
   */
  unsafeTestTls?: Pick<ConnectionOptions, 'rejectUnauthorized' | 'ca'>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
/** One submission: connect, authenticate, envelope, data (07 §4.3). */
const SEND_TIMEOUT_MS = 60_000;
/** Larger inbox messages are read up to here; the parser then keeps their headers only. */
const MAX_INBOUND_BYTES = 2 * 1024 * 1024;
/** Folder names tried when the server reports no `\Sent` special-use folder. */
const SENT_FALLBACKS = ['Sent', 'Sent Items', 'Sent Mail', 'Sent Messages', 'INBOX.Sent'];

class DeadlineError extends Error {
  readonly code = 'TIMEOUT';
}

export function errorShape(error: unknown): MailErrorShape {
  if (error instanceof MailHostError) return { code: error.code };
  if (error instanceof DeadlineError) return { code: 'TIMEOUT' };
  if (!error || typeof error !== 'object') return {};
  const e = error as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  return {
    code: str(e.code),
    responseCode: typeof e.responseCode === 'number' ? e.responseCode : undefined,
    response: str(e.response) ?? str(e.responseText),
    message: str(e.message),
    authenticationFailed: e.authenticationFailed === true,
    serverResponseCode: str(e.serverResponseCode),
  };
}

export class SmtpImapProvider implements MailboxProvider {
  readonly kind = 'SMTP_IMAP' as const;
  private readonly timeoutMs: number;

  constructor(private readonly options: SmtpImapProviderOptions) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async verifyConnection(ctx: MailboxContext): Promise<ConnectionHealth> {
    const { smtp, imap, username, password } = ctx.settings;
    const deadline = Date.now() + this.timeoutMs;
    const [smtpResult, imapResult] = await Promise.all([
      this.settle(() => this.checkSmtp(smtp, username, password, deadline)),
      this.settle(() => this.checkImap(imap, username, password, deadline)),
    ]);
    if (!smtpResult.ok) return { ok: false, server: 'smtp', code: smtpResult.code };
    if (!imapResult.ok) return { ok: false, server: 'imap', code: imapResult.code };
    return { ok: true, imap: imapResult.value };
  }

  async sendRaw(ctx: MailboxContext, message: RawMessage): Promise<SmtpSendResult> {
    const { smtp, username, password } = ctx.settings;
    let target;
    try {
      target = await this.options.hostPolicy(smtp.host);
    } catch (error) {
      const code = error instanceof MailHostError ? error.code : 'HOST_UNREACHABLE';
      return { ok: false, failure: smtpFailure('CONNECT', null, null, code, true) };
    }
    const transport = createTransport({
      host: target.address,
      port: smtp.port,
      secure: smtp.security === 'TLS',
      requireTLS: smtp.security === 'STARTTLS',
      ignoreTLS: false,
      auth: { user: username, pass: password },
      tls: this.tls(target.servername),
      connectionTimeout: DEFAULT_TIMEOUT_MS,
      greetingTimeout: DEFAULT_TIMEOUT_MS,
      socketTimeout: SEND_TIMEOUT_MS,
      logger: false,
      debug: false,
    });
    try {
      await transport.sendMail({
        envelope: { from: message.envelope.from, to: [message.envelope.to] },
        raw: message.raw,
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, failure: sendFailureOf(error) };
    } finally {
      transport.close();
    }
  }

  async findSent(ctx: MailboxContext, rfcMessageId: string): Promise<boolean> {
    return this.withImap(ctx, async (client) => {
      const folder = await this.sentFolder(client);
      if (!folder) return false;
      const lock = await client.getMailboxLock(folder, { readOnly: true });
      try {
        const uids = await client.search({ header: { 'message-id': rfcMessageId } }, { uid: true });
        return Array.isArray(uids) && uids.length > 0;
      } finally {
        lock.release();
      }
    });
  }

  async appendToSent(ctx: MailboxContext, message: RawMessage): Promise<void> {
    await this.withImap(ctx, async (client) => {
      const folder = await this.sentFolder(client);
      if (!folder) throw new Error('No Sent folder');
      await client.append(folder, message.raw, ['\\Seen']);
    });
  }

  async fetchInbox(
    ctx: MailboxContext,
    cursor: ImapInboxCursor | null,
    opts: { limit: number; resyncSince: Date },
  ): Promise<ImapInboxBatch> {
    return this.withImap(ctx, async (client) => {
      const lock = await client.getMailboxLock('INBOX', { readOnly: true });
      try {
        const box = client.mailbox;
        if (!box || typeof box !== 'object') throw new Error('INBOX is not open');
        const uidValidity = String(box.uidValidity);
        const uidNext = Number(box.uidNext);
        // No position yet: start at UIDNEXT, never import old mail (07 §3.1).
        if (!cursor)
          return { items: [], cursor: { uidValidity, uidNext }, resynced: false, more: false };
        const resynced = cursor.uidValidity !== uidValidity;
        let uids: number[];
        if (resynced) {
          // The UIDs were renumbered: read the recent window again; dedupe skips what we have.
          const found = await client.search({ since: opts.resyncSince }, { uid: true });
          uids = Array.isArray(found) ? found : [];
        } else if (uidNext <= cursor.uidNext) {
          uids = [];
        } else {
          const found = await client.search({ uid: `${cursor.uidNext}:*` }, { uid: true });
          // `n:*` always includes the last message, even when its UID is below n.
          uids = (Array.isArray(found) ? found : []).filter((u) => u >= cursor.uidNext);
        }
        uids.sort((a, b) => a - b);
        const take = uids.slice(0, opts.limit);
        const more = uids.length > take.length;
        const items: RawInbound[] = [];
        if (take.length) {
          for await (const msg of client.fetch(
            take.join(','),
            {
              uid: true,
              internalDate: true,
              source: { start: 0, maxLength: MAX_INBOUND_BYTES + 1 },
            },
            { uid: true },
          )) {
            if (!msg.source) continue;
            const date = msg.internalDate ? new Date(msg.internalDate) : null;
            items.push({
              providerMessageId: String(msg.uid),
              providerThreadId: null,
              raw: msg.source,
              receivedAt: date && !Number.isNaN(date.getTime()) ? date : null,
            });
          }
          items.sort((a, b) => Number(a.providerMessageId) - Number(b.providerMessageId));
        }
        const last = take.at(-1);
        const next = more && last !== undefined ? last + 1 : Math.max(uidNext, (last ?? 0) + 1);
        return { items, cursor: { uidValidity, uidNext: next }, resynced, more };
      } finally {
        lock.release();
      }
    });
  }

  /** The `\Sent` special-use folder, else a usual name, else null. */
  private async sentFolder(client: ImapFlow): Promise<string | null> {
    const folders = await client.list();
    const special = folders.find((f) => f.specialUse === '\\Sent');
    if (special) return special.path;
    for (const name of SENT_FALLBACKS) {
      const match = folders.find((f) => f.path.toLowerCase() === name.toLowerCase());
      if (match) return match.path;
    }
    return null;
  }

  /** One IMAP session on the pinned address, closed afterwards, within the send deadline. */
  private async withImap<T>(
    ctx: MailboxContext,
    work: (client: ImapFlow) => Promise<T>,
  ): Promise<T> {
    const { imap, username, password } = ctx.settings;
    const deadline = Date.now() + SEND_TIMEOUT_MS;
    const target = await this.withDeadline(
      deadline,
      this.options.hostPolicy(imap.host),
      () => undefined,
    );
    const secure = imap.security === 'TLS';
    const client = new ImapFlow({
      host: target.address,
      port: imap.port,
      secure,
      servername: target.servername,
      ...(secure ? {} : { doSTARTTLS: true }),
      auth: { user: username, pass: password },
      tls: this.tls(target.servername),
      logger: false,
      disableAutoIdle: true,
      connectionTimeout: DEFAULT_TIMEOUT_MS,
      greetingTimeout: DEFAULT_TIMEOUT_MS,
      socketTimeout: SEND_TIMEOUT_MS,
    });
    client.on('error', () => undefined);
    const close = () => {
      try {
        client.close();
      } catch {
        // already closed
      }
    };
    try {
      return await this.withDeadline(
        deadline,
        (async () => {
          await client.connect();
          const result = await work(client);
          await client.logout();
          return result;
        })(),
        close,
      );
    } finally {
      close();
    }
  }

  private async settle<T>(
    run: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; code: MailboxErrorCode }> {
    try {
      return { ok: true, value: await run() };
    } catch (error) {
      return { ok: false, code: mailErrorCode(errorShape(error)) };
    }
  }

  private tls(servername: string): ConnectionOptions {
    return {
      servername,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      ...this.options.unsafeTestTls,
    };
  }

  private remaining(deadline: number): number {
    const left = deadline - Date.now();
    if (left <= 0) throw new DeadlineError('deadline');
    return left;
  }

  /** Rejects with DeadlineError at the deadline and runs `onTimeout` to close sockets. */
  private async withDeadline<T>(
    deadline: number,
    work: Promise<T>,
    onTimeout: () => void,
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        onTimeout();
        reject(new DeadlineError('deadline'));
      }, this.remaining(deadline));
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
      work.catch(() => undefined);
    }
  }

  private async checkSmtp(
    server: MailServer,
    user: string,
    pass: string,
    deadline: number,
  ): Promise<void> {
    const target = await this.withDeadline(
      deadline,
      this.options.hostPolicy(server.host),
      () => undefined,
    );
    const left = this.remaining(deadline);
    const transport = createTransport({
      host: target.address,
      port: server.port,
      secure: server.security === 'TLS',
      requireTLS: server.security === 'STARTTLS',
      ignoreTLS: false,
      auth: { user, pass },
      tls: this.tls(target.servername),
      connectionTimeout: left,
      greetingTimeout: left,
      socketTimeout: left,
      logger: false,
      debug: false,
    });
    try {
      await this.withDeadline(deadline, transport.verify(), () => transport.close());
    } finally {
      transport.close();
    }
  }

  private async checkImap(
    server: MailServer,
    user: string,
    pass: string,
    deadline: number,
  ): Promise<ImapProbe> {
    const target = await this.withDeadline(
      deadline,
      this.options.hostPolicy(server.host),
      () => undefined,
    );
    const left = this.remaining(deadline);
    const secure = server.security === 'TLS';
    const client = new ImapFlow({
      host: target.address,
      port: server.port,
      secure,
      servername: target.servername,
      // STARTTLS is mandatory: never continue in cleartext (TM-06, SECURITY §6).
      ...(secure ? {} : { doSTARTTLS: true }),
      auth: { user, pass },
      tls: this.tls(target.servername),
      logger: false,
      disableAutoIdle: true,
      connectionTimeout: left,
      greetingTimeout: left,
      socketTimeout: left,
    });
    // An unhandled 'error' event would crash the process; failures surface through the promises.
    client.on('error', () => undefined);
    const close = () => {
      try {
        client.close();
      } catch {
        // already closed
      }
    };
    try {
      return await this.withDeadline(
        deadline,
        (async () => {
          await client.connect();
          const status = await client.status('INBOX', { uidNext: true, uidValidity: true });
          if (!status) throw new Error('INBOX status unavailable');
          const folders = await client.list();
          const sent = folders.find((f) => f.specialUse === '\\Sent');
          await client.logout();
          return {
            uidValidity: String(status.uidValidity ?? ''),
            uidNext: Number(status.uidNext ?? 0),
            sentFolder: sent?.path ?? null,
          };
        })(),
        close,
      );
    } finally {
      close();
    }
  }
}

function smtpFailure(
  stage: ReturnType<typeof smtpStage>,
  responseCode: number | null,
  enhancedStatus: string | null,
  code: string | null,
  noReply: boolean,
): MailSendFailure {
  return { transport: 'SMTP', stage, responseCode, enhancedStatus, code, noReply };
}

/** nodemailer's error → the send failure shape (stage, reply code; never the reply text). */
function sendFailureOf(error: unknown): MailSendFailure {
  if (!error || typeof error !== 'object') return { transport: 'UNKNOWN' };
  const e = error as Record<string, unknown>;
  const responseCode = typeof e.responseCode === 'number' ? e.responseCode : null;
  const response = typeof e.response === 'string' ? e.response : null;
  const code = typeof e.code === 'string' ? e.code : null;
  const command = typeof e.command === 'string' ? e.command : null;
  let stage = smtpStage(command);
  // An authentication rejection carries EAUTH even when nodemailer omits the command.
  if (stage === 'UNKNOWN' && code === 'EAUTH') stage = 'AUTH';
  // Connection-level failures before any command: nothing was submitted.
  if (stage === 'UNKNOWN' && code === 'ECONNECTION' && responseCode === null) stage = 'CONNECT';
  if (stage === 'UNKNOWN' && code === 'EENVELOPE') stage = 'ENVELOPE';
  return smtpFailure(stage, responseCode, enhancedStatusOf(response), code, responseCode === null);
}
