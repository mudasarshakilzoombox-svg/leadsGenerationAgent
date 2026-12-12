import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../../../../config/config.module.js';
import type { BaseServerEnv } from '../../../../config/env.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { FILE_STORAGE, type FileStorage } from '../../../../platform/files/index.js';
import { FileInboxStore } from '../../../mailboxes/index.js';
import { buildFakeInbound, type FakeInboundKind } from '../../infrastructure/fake-inbound.js';

export interface InjectedInbound {
  workspaceId: string;
  mailboxId: string;
  uid: number;
  kind: FakeInboundKind;
  /** False until the mailbox's first sync: messages delivered before it are not read. */
  mailboxSynced: boolean;
}

/**
 * Delivers a test answer to one of our outbound messages into its fake mailbox (dev CLI
 * `dev:inbound`, the Gate 3 chaos run; ADR-0063). Fake mode only, SMTP/IMAP mailboxes only (the
 * Graph and Gmail fakes serve fixed fixtures). The next `inbox.sync` of the mailbox reads it.
 */
@Injectable()
export class FakeInboundInjector {
  private readonly store: FileInboxStore;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly env: BaseServerEnv,
    @Inject(FILE_STORAGE) files: FileStorage,
  ) {
    this.store = new FileInboxStore(files);
  }

  async inject(
    outboundMessageId: string,
    kind: FakeInboundKind,
    now: Date = new Date(),
  ): Promise<InjectedInbound> {
    if (this.env.INTEGRATIONS_MODE !== 'fake') {
      throw new Error('dev:inbound only runs with INTEGRATIONS_MODE=fake');
    }
    // A system read by id (dev tooling): the result is scoped to the message's own workspace.
    const message = await this.prisma.message.findFirst({
      where: { id: outboundMessageId, direction: 'OUTBOUND', status: { in: ['SENT', 'SENDING'] } },
      select: {
        workspaceId: true,
        rfcMessageId: true,
        subject: true,
        toEmails: true,
        inboxConnection: {
          select: { id: true, provider: true, emailNormalized: true, syncCursor: true },
        },
      },
    });
    if (!message) throw new Error('No sent outbound message with that id');
    const mailbox = message.inboxConnection;
    if (mailbox.provider !== 'SMTP_IMAP') {
      throw new Error(
        'dev:inbound supports SMTP/IMAP mailboxes only (the OAuth fakes are fixtures)',
      );
    }
    const recipientEmail = message.toEmails[0];
    if (!recipientEmail) throw new Error('The message has no recipient');
    const raw = buildFakeInbound(
      kind,
      {
        rfcMessageId: message.rfcMessageId,
        subject: message.subject,
        recipientEmail,
        mailboxEmail: mailbox.emailNormalized,
      },
      now,
    );
    const uid = await this.store.deliver(mailbox.id, raw, now);
    const cursor = mailbox.syncCursor as { inbox?: unknown } | null;
    return {
      workspaceId: message.workspaceId,
      mailboxId: mailbox.id,
      uid,
      kind,
      mailboxSynced: Boolean(cursor && typeof cursor === 'object' && cursor.inbox),
    };
  }
}
