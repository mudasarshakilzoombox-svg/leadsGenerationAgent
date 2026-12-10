import { Inject, Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import { MailboxCredentials, ProviderError } from '../../integrations/index.js';
import { isOAuthMailProvider, type MailSendFailure } from '../domain/index.js';
import {
  MAILBOX_PROVIDER,
  type MailboxContext,
  type MailboxProvider,
  type RawMessage,
} from '../infrastructure/mailbox-provider.js';
import { OAuthMailboxClient } from '../infrastructure/oauth-mailbox.client.js';
import { MailboxTokens } from './mailbox-tokens.js';

// The one way out for outreach mail (AGENTS.md rule 11, ADR-0060). Exported from
// `mailboxes/sending.ts`, not from the module index, and dependency-cruiser lets only the
// email-engine's OutboundSender import it, so every send has passed SendPolicy first.

type Db = Pick<TenantTx, 'providerConnection'>;

export interface SendingMailbox {
  id: string;
  workspaceId: string;
  /** `SMTP_IMAP`, `MICROSOFT` or `GOOGLE`. */
  provider: string;
  providerConnectionId: string | null;
  /** Whether the SMTP server keeps a copy in Sent by itself (07 §3.1); null = unknown. */
  smtpSavesSent: boolean | null;
}

export interface OutgoingMessage extends RawMessage {
  /** Gmail thread of the conversation (follow-ups), when known. */
  threadId: string | null;
}

export type MailboxSendResult =
  | { ok: true; providerMessageId: string | null; providerThreadId: string | null }
  | { ok: false; failure: MailSendFailure };

/** `UNKNOWN`: the lookup itself failed; try again later. */
export type SentLookup = 'FOUND' | 'NOT_FOUND' | 'UNKNOWN';

@Injectable()
export class MailboxSender {
  constructor(
    @Inject(MAILBOX_PROVIDER) private readonly smtp: MailboxProvider,
    private readonly credentials: MailboxCredentials,
    private readonly tokens: MailboxTokens,
    private readonly oauth: OAuthMailboxClient,
    @InjectPinoLogger(MailboxSender.name) private readonly logger: PinoLogger,
  ) {}

  /**
   * Whether "not in Sent" proves "not sent" (ADR-0023 §5). Only SMTP servers known to keep their
   * own Sent copy; Microsoft and Gmail may not keep our Message-ID (owner decision 2026-12-09).
   */
  reliableSentCopies(mailbox: SendingMailbox): boolean {
    return !isOAuthMailProvider(mailbox.provider) && mailbox.smtpSavesSent === true;
  }

  /** Sends once. Never throws: anything unexpected is `UNKNOWN` ("maybe sent"). */
  async send(
    db: Db,
    mailbox: SendingMailbox,
    message: OutgoingMessage,
  ): Promise<MailboxSendResult> {
    try {
      if (isOAuthMailProvider(mailbox.provider)) return await this.sendOAuth(db, mailbox, message);
      const ctx = await this.smtpContext(db, mailbox);
      if (!ctx)
        return { ok: false, failure: { transport: 'MAILBOX', code: 'CREDENTIALS_MISSING' } };
      const sent = await this.smtp.sendRaw(ctx, message);
      return sent.ok
        ? { ok: true, providerMessageId: null, providerThreadId: null }
        : { ok: false, failure: sent.failure };
    } catch (error) {
      this.logger.warn(
        { workspaceId: mailbox.workspaceId, mailboxId: mailbox.id, err: errorName(error) },
        'mailbox.send_unexpected_error',
      );
      return { ok: false, failure: { transport: 'UNKNOWN' } };
    }
  }

  /** Looks for a sent Message-ID (the stuck-send reconciler). Never throws. */
  async findSent(db: Db, mailbox: SendingMailbox, rfcMessageId: string): Promise<SentLookup> {
    try {
      if (isOAuthMailProvider(mailbox.provider)) {
        const token = await this.tokens.accessToken(db, mailbox, {
          interactive: false,
          actorUserId: null,
        });
        if (!token.ok) return 'UNKNOWN';
        const found = await this.oauth.findSent(
          this.oauthContext(mailbox),
          mailbox.provider,
          token.accessToken,
          rfcMessageId,
        );
        return found ? 'FOUND' : 'NOT_FOUND';
      }
      const ctx = await this.smtpContext(db, mailbox);
      if (!ctx) return 'UNKNOWN';
      return (await this.smtp.findSent(ctx, rfcMessageId)) ? 'FOUND' : 'NOT_FOUND';
    } catch (error) {
      this.logger.warn(
        { workspaceId: mailbox.workspaceId, mailboxId: mailbox.id, err: errorName(error) },
        'mailbox.find_sent_failed',
      );
      return 'UNKNOWN';
    }
  }

  /**
   * Best effort after a send on SMTP servers that don't keep a Sent copy (07 §3.1): the user sees
   * the message in their mail client. Never throws; a failure is logged only.
   */
  async appendToSent(db: Db, mailbox: SendingMailbox, message: OutgoingMessage): Promise<boolean> {
    if (isOAuthMailProvider(mailbox.provider) || mailbox.smtpSavesSent === true) return false;
    try {
      const ctx = await this.smtpContext(db, mailbox);
      if (!ctx) return false;
      await this.smtp.appendToSent(ctx, message);
      return true;
    } catch (error) {
      this.logger.warn(
        { workspaceId: mailbox.workspaceId, mailboxId: mailbox.id, err: errorName(error) },
        'mailbox.append_sent_failed',
      );
      return false;
    }
  }

  private async sendOAuth(
    db: Db,
    mailbox: SendingMailbox,
    message: OutgoingMessage,
  ): Promise<MailboxSendResult> {
    const provider = mailbox.provider as 'MICROSOFT' | 'GOOGLE';
    let token = await this.tokens.accessToken(db, mailbox, {
      interactive: false,
      actorUserId: null,
    });
    for (let attempt = 0; ; attempt++) {
      if (!token.ok) return { ok: false, failure: { transport: 'MAILBOX', code: token.code } };
      try {
        const sent = await this.oauth.sendMime(
          this.oauthContext(mailbox),
          provider,
          token.accessToken,
          {
            raw: message.raw,
            threadId: message.threadId,
          },
        );
        return { ok: true, ...sent };
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        // A refused token never delivered anything: one forced refresh, then one more try.
        if (error.kind === 'AUTH' && attempt === 0 && !token.refreshed) {
          token = await this.tokens.accessToken(db, mailbox, {
            interactive: false,
            actorUserId: null,
            stale: token.accessToken,
          });
          continue;
        }
        return {
          ok: false,
          failure: {
            transport: 'HTTP',
            kind: error.kind,
            httpStatus: error.httpStatus ?? null,
            providerMessage: error.providerMessage ?? null,
          },
        };
      }
    }
  }

  private oauthContext(mailbox: SendingMailbox) {
    return {
      workspaceId: mailbox.workspaceId,
      connectionId: mailbox.providerConnectionId,
      actorUserId: null,
      entityId: mailbox.id,
      interactive: false,
    };
  }

  private async smtpContext(db: Db, mailbox: SendingMailbox): Promise<MailboxContext | null> {
    if (!mailbox.providerConnectionId) return null;
    const opened = await this.credentials.open(
      db,
      mailbox.workspaceId,
      mailbox.providerConnectionId,
    );
    if (!opened) return null;
    return {
      workspaceId: mailbox.workspaceId,
      mailboxId: mailbox.id,
      settings: {
        smtp: opened.config.smtp,
        imap: opened.config.imap,
        username: opened.config.username,
        password: opened.password,
      },
    };
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}
