import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import type { ErasureCounts, ErasureParticipant, ErasureSubject } from '../../compliance/index.js';

/**
 * Verification's part of an erasure (DATABASE_DESIGN §8.3, ADR-0059): every verification result
 * for the person, linked to one of their contacts or kept only by address (the 60-day freshness
 * cache can outlive the contact).
 */
@Injectable()
export class VerificationErasure implements ErasureParticipant {
  readonly key = 'verification';
  readonly order = 30;
  readonly models: readonly Prisma.ModelName[] = ['EmailVerification'];

  async erase(tx: TenantTx, s: ErasureSubject): Promise<ErasureCounts> {
    const or: Prisma.EmailVerificationWhereInput[] = [
      ...(s.contactIds.length ? [{ contactId: { in: [...s.contactIds] } }] : []),
      ...(s.emails.length ? [{ emailNormalized: { in: [...s.emails] } }] : []),
    ];
    if (!or.length) return {};
    const { count } = await tx.emailVerification.deleteMany({
      where: { workspaceId: s.workspaceId, OR: or },
    });
    return { emailVerificationsDeleted: count };
  }
}
