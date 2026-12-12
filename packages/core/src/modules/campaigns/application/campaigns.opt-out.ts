import { Injectable } from '@nestjs/common';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import type { ErasureCounts, OptOutParticipant, OptOutSubject } from '../../compliance/index.js';
import { endEnrollments } from './campaign-guards.js';

/**
 * Campaigns' part of an unsubscribe (SND-05 AC2, ADR-0062): every live enrollment of the contact,
 * in any campaign, becomes UNSUBSCRIBED; its drafts are superseded and queued sends released.
 * Unlike an objection, the campaign stays as it is (no return to Draft).
 */
@Injectable()
export class CampaignsOptOut implements OptOutParticipant {
  readonly key = 'campaigns';

  async onOptOut(tx: TenantTx, s: OptOutSubject): Promise<ErasureCounts> {
    const ended = await endEnrollments(
      tx,
      s.workspaceId,
      { contactId: s.contactId },
      'UNSUBSCRIBE',
      'unsubscribed',
      s.occurredAt,
    );
    return { enrollmentsUnsubscribed: ended.length };
  }
}
