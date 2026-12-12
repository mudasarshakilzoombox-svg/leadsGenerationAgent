import { Inject, Injectable } from '@nestjs/common';
import type { MailboxErrorCode } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { TenantClient, TenantTx } from '../../../tenancy/tenant-client.js';
import { MailboxCredentials, ProviderError } from '../../integrations/index.js';
import {
  isAuthError,
  isOAuthMailProvider,
  mailErrorCode,
  type OAuthMailProvider,
  oauthErrorCode,
} from '../domain/index.js';
import {
  type ImapInboxCursor,
  MAILBOX_PROVIDER,
  type MailboxProvider,
  type RawInbound,
} from '../infrastructure/mailbox-provider.js';
import { OAuthMailboxClient } from '../infrastructure/oauth-mailbox.client.js';
import { errorShape } from '../infrastructure/smtp-imap.provider.js';
import { MailboxStatusWriter } from './mailbox-status.js';
import { MailboxTokens } from './mailbox-tokens.js';

// Reading a mailbox's inbox for sync (PRD SND-04, 07 §7.1, ADR-0063): IMAP by UID, Microsoft
// Graph by delta, Gmail by history. One batch per call, oldest first, with the cursor to store
// once the batch is processed. Read only: nothing here changes the mailbox. A refused login moves
// the mailbox to DISCONNECTED (the status machine, ADR-0053); any other failure is the caller's
// to back off from.

/** A mailbox to read; `syncCursor` as stored. */
export interface ReadingMailbox {
  id: string;
  workspaceId: string;
  provider: string;
  providerConnectionId: string | null;
  syncCursor: unknown;
}

export interface InboxBatch {
  items: RawInbound[];
  /** The whole `sync_cursor` to store once every item is processed. */
  cursor: Prisma.InputJsonValue;
  resynced: boolean;
  /** More waits: read again right away. */
  more: boolean;
}

/** A read failed; `code` says why (AUTH_FAILED has already disconnected the mailbox). */
export class InboxReadError extends Error {
  constructor(readonly code: MailboxErrorCode) {
    super(`Inbox read failed: ${code}`);
    this.name = 'InboxReadError';
  }
}

const statusRowSelect = {
  id: true,
  workspaceId: true,
  ownerUserId: true,
  status: true,
  statusReason: true,
  health: true,
} as const;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** The IMAP part of a stored cursor (`{inbox: {uidValidity, uidNext}, sentFolder}`). */
function imapCursor(stored: unknown): ImapInboxCursor | null {
  const inbox = record(record(stored)?.inbox);
  if (!inbox) return null;
  const uidValidity = inbox.uidValidity;
  const uidNext = inbox.uidNext;
  if (
    (typeof uidValidity !== 'string' && typeof uidValidity !== 'number') ||
    typeof uidNext !== 'number'
  ) {
    return null;
  }
  return { uidValidity: String(uidValidity), uidNext };
}

@Injectable()
export class MailboxReader {
  constructor(
    @Inject(MAILBOX_PROVIDER) private readonly smtp: MailboxProvider,
    private readonly credentials: MailboxCredentials,
    private readonly tokens: MailboxTokens,
    private readonly oauth: OAuthMailboxClient,
    private readonly status: MailboxStatusWriter,
    @InjectPinoLogger(MailboxReader.name) private readonly logger: PinoLogger,
  ) {}

  /** One batch of new inbox messages. Throws InboxReadError. */
  async read(
    db: TenantClient,
    mailbox: ReadingMailbox,
    opts: { limit: number; now: Date; resyncSince: Date },
  ): Promise<InboxBatch> {
    try {
      return isOAuthMailProvider(mailbox.provider)
        ? await this.readOAuth(db, mailbox, mailbox.provider, opts)
        : await this.readImap(db, mailbox, opts);
    } catch (error) {
      const code =
        error instanceof InboxReadError
          ? error.code
          : error instanceof ProviderError
            ? oauthErrorCode(error.kind)
            : mailErrorCode(errorShape(error));
      if (isAuthError(code)) await this.disconnect(db, mailbox);
      throw error instanceof InboxReadError ? error : new InboxReadError(code);
    }
  }

  private async readImap(
    db: TenantClient,
    mailbox: ReadingMailbox,
    opts: { limit: number; resyncSince: Date },
  ): Promise<InboxBatch> {
    // No readable stored login: back off without disconnecting, as the health check skips such
    // a mailbox. Only a login the server refuses disconnects.
    if (!mailbox.providerConnectionId) throw new InboxReadError('UNKNOWN');
    const opened = await this.credentials.open(
      db,
      mailbox.workspaceId,
      mailbox.providerConnectionId,
    );
    if (!opened) throw new InboxReadError('UNKNOWN');
    const batch = await this.smtp.fetchInbox(
      {
        workspaceId: mailbox.workspaceId,
        mailboxId: mailbox.id,
        settings: {
          smtp: opened.config.smtp,
          imap: opened.config.imap,
          username: opened.config.username,
          password: opened.password,
        },
      },
      imapCursor(mailbox.syncCursor),
      opts,
    );
    // Keep the rest of the stored cursor (the Sent folder name).
    const cursor = {
      ...(record(mailbox.syncCursor) ?? {}),
      inbox: { uidValidity: batch.cursor.uidValidity, uidNext: batch.cursor.uidNext },
    } as Prisma.InputJsonValue;
    return { items: batch.items, cursor, resynced: batch.resynced, more: batch.more };
  }

  private async readOAuth(
    db: TenantClient,
    mailbox: ReadingMailbox,
    provider: OAuthMailProvider,
    opts: { limit: number; now: Date; resyncSince: Date },
  ): Promise<InboxBatch> {
    const ctx = {
      workspaceId: mailbox.workspaceId,
      connectionId: mailbox.providerConnectionId,
      actorUserId: null,
      entityId: mailbox.id,
      interactive: false,
    };
    let token = await this.tokens.accessToken(db, mailbox, {
      interactive: false,
      actorUserId: null,
    });
    for (let attempt = 0; ; attempt++) {
      if (!token.ok) throw new InboxReadError(token.code);
      try {
        const changes = await this.oauth.inboxChanges(
          ctx,
          provider,
          token.accessToken,
          record(mailbox.syncCursor),
          opts,
        );
        const items: RawInbound[] = [];
        for (const m of changes.messages.slice(0, opts.limit)) {
          const { raw } = await this.oauth.rawMessage(ctx, provider, token.accessToken, m.id);
          items.push({
            providerMessageId: m.id,
            providerThreadId: m.threadId,
            raw,
            receivedAt: m.receivedAt,
          });
        }
        return {
          items,
          cursor: changes.cursor as Prisma.InputJsonValue,
          resynced: changes.resynced,
          more: changes.more,
        };
      } catch (error) {
        // A refused access token: one forced refresh, then one more try.
        if (
          error instanceof ProviderError &&
          error.kind === 'AUTH' &&
          attempt === 0 &&
          !token.refreshed
        ) {
          token = await this.tokens.accessToken(db, mailbox, {
            interactive: false,
            actorUserId: null,
            stale: token.accessToken,
          });
          continue;
        }
        throw error;
      }
    }
  }

  /** A batch was processed: store its cursor and clear the backoff (one write). */
  async commit(
    db: TenantClient,
    mailbox: Pick<ReadingMailbox, 'id' | 'workspaceId'>,
    cursor: Prisma.InputJsonValue,
    syncedAt: Date,
  ): Promise<void> {
    await db.inboxConnection.updateMany({
      where: { id: mailbox.id, workspaceId: mailbox.workspaceId },
      data: {
        syncCursor: cursor,
        lastSyncedAt: syncedAt,
        syncFailures: 0,
        syncRetryAt: null,
        syncErrorCode: null,
      },
    });
  }

  /**
   * A sync failed: count it and set when to try again (`retryAt`). The cursor is left alone, so
   * nothing is skipped; the next run reads the same messages again.
   */
  async recordFailure(
    db: TenantClient,
    mailbox: Pick<ReadingMailbox, 'id' | 'workspaceId'>,
    code: string,
    retryAt: (failures: number) => Date,
  ): Promise<number> {
    const row = await db.inboxConnection.findFirst({
      where: { id: mailbox.id, workspaceId: mailbox.workspaceId },
      select: { syncFailures: true },
    });
    const failures = (row?.syncFailures ?? 0) + 1;
    await db.inboxConnection.updateMany({
      where: { id: mailbox.id, workspaceId: mailbox.workspaceId },
      data: { syncFailures: failures, syncRetryAt: retryAt(failures), syncErrorCode: code },
    });
    return failures;
  }

  /** The saved login was refused: DISCONNECTED, and the owners are emailed (ADR-0053). */
  private async disconnect(db: TenantClient, mailbox: ReadingMailbox): Promise<void> {
    const notify = await db.$transaction(async (tx: TenantTx) => {
      const row = await tx.inboxConnection.findFirst({
        where: { id: mailbox.id, workspaceId: mailbox.workspaceId, deletedAt: null },
        select: statusRowSelect,
      });
      if (!row) return [];
      const applied = await this.status.apply(
        tx,
        row,
        { type: 'AUTH_FAILED' },
        { actorUserId: null, health: { lastErrorCode: 'AUTH_FAILED' } },
      );
      return applied.notify;
    });
    await this.status.notify(mailbox.workspaceId, mailbox.id, notify);
    this.logger.warn(
      { workspaceId: mailbox.workspaceId, mailboxId: mailbox.id },
      'mailbox.sync_login_refused',
    );
  }
}
