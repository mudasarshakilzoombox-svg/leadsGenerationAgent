import { Injectable } from '@nestjs/common';
import type { TenantTx } from '../../../tenancy/tenant-client.js';

/**
 * Verification owns contacts' email status (ADR-0050). A hard bounce is proof the address is
 * undeliverable (SND-06 AC1, ADR-0062): the contact is marked INVALID, applied only while the
 * address is the one that bounced (an edit since then keeps the new address's status).
 */
@Injectable()
export class EmailStatusWriter {
  async markBounced(
    tx: Pick<TenantTx, 'contact'>,
    workspaceId: string,
    contactId: string,
    emailNormalized: string,
    now: Date,
  ): Promise<boolean> {
    const { count } = await tx.contact.updateMany({
      where: { id: contactId, workspaceId, emailNormalized },
      data: { emailStatus: 'INVALID', emailVerifiedAt: now, verificationRequestedAt: null },
    });
    return count > 0;
  }
}
