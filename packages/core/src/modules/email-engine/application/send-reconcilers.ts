import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { STUCK_SEND_AFTER_MS } from '../domain/index.js';
import { OutboundSender } from './outbound-sender.js';

const BATCH = 100;

/**
 * `email-send-stuck` (ADR-0023 §5, 06 §9, ADR-0060): outbound messages left in SENDING for more
 * than 10 minutes (a crash between the provider call and the finish transaction, or an uncertain
 * answer) are looked up in the mailbox's sent mail by their Message-ID. Found → SENT; not found
 * where Sent copies are reliable → FAILED (scheduled again); otherwise SENT with
 * `delivery_unconfirmed`. Never resent while delivery is uncertain.
 */
@Injectable()
export class EmailSendStuckReconciler implements Reconciler {
  readonly key = 'email-send-stuck';
  readonly description = 'Settle outbound messages stuck in SENDING by looking them up';

  constructor(
    private readonly prisma: PrismaService,
    private readonly sender: OutboundSender,
  ) {}

  async run(): Promise<ReconcileResult> {
    const now = new Date();
    // System sweep across workspaces (ids only); each message is settled in its own tenant.
    const rows = await this.prisma.message.findMany({
      where: {
        status: 'SENDING',
        direction: 'OUTBOUND',
        updatedAt: { lt: new Date(now.getTime() - STUCK_SEND_AFTER_MS) },
      },
      orderBy: { updatedAt: 'asc' },
      take: BATCH,
      select: { id: true, workspaceId: true, createdAt: true, rfcMessageId: true },
    });
    let acted = 0;
    for (const row of rows) {
      const decision = await this.sender.resolveStuck(row, now);
      if (decision !== 'RETRY_LATER' && decision !== 'GONE') acted++;
    }
    return { examined: rows.length, acted };
  }
}
