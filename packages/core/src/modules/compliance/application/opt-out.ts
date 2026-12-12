import type { UnsubscribeMethod } from '../../../generated/prisma/client.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import type { ErasureCounts } from './erasure.js';

/** A person who asked to stop getting email (SND-05, ADR-0062). Ids only. */
export interface OptOutSubject {
  workspaceId: string;
  contactId: string;
  /** The campaign whose email carried the link, when it still exists. */
  campaignId: string | null;
  /** The latest outbound message of that campaign to the contact, if any. */
  messageId: string | null;
  method: UnsubscribeMethod;
  occurredAt: Date;
}

/**
 * One owning module's part of an unsubscribe (ADR-0062). Compliance owns the port; campaigns
 * (stop every live enrollment) and email-engine (the UNSUBSCRIBED message event) implement it,
 * because they import compliance and compliance cannot import them. All run in the unsubscribe
 * transaction; a failure rolls the whole unsubscribe back and the person sees an error page.
 */
export interface OptOutParticipant {
  readonly key: string;
  onOptOut(tx: TenantTx, subject: OptOutSubject): Promise<ErasureCounts>;
}

export const OPT_OUT_PARTICIPANTS = Symbol('OPT_OUT_PARTICIPANTS');
