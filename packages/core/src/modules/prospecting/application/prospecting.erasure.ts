import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import type { ErasureCounts, ErasureParticipant, ErasureSubject } from '../../compliance/index.js';

/**
 * Prospecting's part of an erasure (DATABASE_DESIGN §8.3 steps 2-3, ADR-0059): the person's
 * contacts are hard-deleted, live or in "Recently deleted". Their leads, lead scores and
 * activities, list memberships and field provenance go with them (cascade). The company and the
 * `data_sources` rows stay: they hold no personal data. It runs last among the deleting
 * participants, once the rows that point at the contacts were removed or detached.
 */
@Injectable()
export class ProspectingErasure implements ErasureParticipant {
  readonly key = 'prospecting';
  readonly order = 40;
  readonly models: readonly Prisma.ModelName[] = [
    'Contact',
    'Lead',
    'LeadScore',
    'LeadActivity',
    'LeadListMember',
    'FieldProvenance',
  ];

  async erase(tx: TenantTx, s: ErasureSubject): Promise<ErasureCounts> {
    if (!s.contactIds.length) return {};
    const contactIds = [...s.contactIds];
    const leads = await tx.lead.count({
      where: { workspaceId: s.workspaceId, contactId: { in: contactIds } },
    });
    const { count } = await tx.contact.deleteMany({
      where: { workspaceId: s.workspaceId, id: { in: contactIds } },
    });
    return { contactsDeleted: count, leadsDeleted: leads };
  }
}
