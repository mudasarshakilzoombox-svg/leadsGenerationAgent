import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import type { ErasureCounts, ErasureParticipant, ErasureSubject } from './erasure.js';
import { SuppressionWriter } from './suppression-writer.js';

/**
 * Compliance's own part of an erasure or objection (ADR-0059):
 * - erasure: unsubscribe events are detached from the contact (they keep only the hash) and the
 *   address goes on the suppression list as a hash-only `ERASURE_REQUEST`, so the person is never
 *   re-added (DATABASE_DESIGN §8.3 step 4);
 * - objection: the address goes on the list as `OBJECTION` (CMP-04 AC2).
 */
@Injectable()
export class ComplianceErasure implements ErasureParticipant {
  readonly key = 'compliance';
  readonly order = 15;
  readonly models: readonly Prisma.ModelName[] = ['Unsubscribe', 'Suppression'];

  constructor(private readonly writer: SuppressionWriter) {}

  async erase(tx: TenantTx, s: ErasureSubject): Promise<ErasureCounts> {
    const { count: unsubscribes } = s.contactIds.length
      ? await tx.unsubscribe.updateMany({
          where: { workspaceId: s.workspaceId, contactId: { in: [...s.contactIds] } },
          data: { contactId: null },
        })
      : { count: 0 };
    const suppression = await this.writer.protect(
      tx,
      s.workspaceId,
      { emailHash: s.emailHash, email: null },
      {
        reason: 'ERASURE_REQUEST',
        sourceType: 'dsar',
        sourceId: s.requestId,
        createdByUserId: s.actorUserId,
      },
    );
    return {
      unsubscribesDetached: unsubscribes,
      suppressionAdded: suppression.created ? 1 : 0,
      suppressionUpgraded: suppression.upgraded ? 1 : 0,
    };
  }

  async onObjection(tx: TenantTx, s: ErasureSubject): Promise<ErasureCounts> {
    const suppression = await this.writer.protect(
      tx,
      s.workspaceId,
      { emailHash: s.emailHash, email: s.emails[0] ?? null },
      {
        reason: 'OBJECTION',
        sourceType: 'dsar',
        sourceId: s.requestId,
        createdByUserId: s.actorUserId,
      },
    );
    return {
      suppressionAdded: suppression.created ? 1 : 0,
      suppressionUpgraded: suppression.upgraded ? 1 : 0,
    };
  }
}
