import type { ConnectionOptions } from 'node:tls';
import type { MailboxErrorCode, MailServer } from '@lga/contracts';
// eslint-disable-next-line no-restricted-imports -- the SMTP/IMAP mailbox adapter (ADR-0053)
import { ImapFlow } from 'imapflow';
// eslint-disable-next-line no-restricted-imports -- the SMTP/IMAP mailbox adapter (ADR-0053)
import { createTransport } from 'nodemailer';
import { mailErrorCode, type MailErrorShape } from '../domain/index.js';
import {
  type ConnectionHealth,
  type ImapProbe,
  type MailboxContext,
  type MailboxProvider,
  MailHostError,
  type MailHostPolicy,
} from './mailbox-provider.js';

// SMTP/IMAP connection test (PRD MBX-02, 07 §3.1, ADR-0053). Connects to the pinned public
// address with the server name for SNI and the certificate check; TLS is always required
// (implicit TLS or STARTTLS), certificates are always verified, plaintext never.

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

class DeadlineError extends Error {
  readonly code = 'TIMEOUT';
}

function errorShape(error: unknown): MailErrorShape {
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
