import { Injectable } from '@nestjs/common';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import type { ErasureCounts, OptOutParticipant, OptOutSubject } from '../../compliance/index.js';

/**
 * Email-engine's part of an unsubscribe (SND-05, ADR-0062): one UNSUBSCRIBED message event per
 * contact and campaign for analytics, tied to the latest message when there is one.
 */
@Injectable()
export class EmailEventsOptOut implements OptOutParticipant {
  readonly key = 'email-events';

  async onOptOut(tx: TenantTx, s: OptOutSubject): Promise<ErasureCounts> {
    const message = s.messageId
      ? await tx.message.findFirst({
          where: { id: s.messageId, workspaceId: s.workspaceId },
          select: { id: true, stepId: true, recipientId: true, inboxConnectionId: true },
        })
      : null;
    const { count } = await tx.messageEvent.createMany({
      data: [
        {
          workspaceId: s.workspaceId,
          messageId: message?.id ?? null,
          campaignId: s.campaignId,
          stepId: message?.stepId ?? null,
          recipientId: message?.recipientId ?? null,
          inboxConnectionId: message?.inboxConnectionId ?? null,
          contactId: s.contactId,
          type: 'UNSUBSCRIBED',
          dedupeKey: `unsub_${s.workspaceId}_${s.contactId}_${s.campaignId ?? 'none'}`,
          occurredAt: s.occurredAt,
          metadata: { method: s.method },
        },
      ],
      skipDuplicates: true,
    });
    return { unsubscribeEvents: count };
  }
}
