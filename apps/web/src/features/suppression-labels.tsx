'use client';

import { type SuppressionReason } from '@lga/contracts';

// ------------------------------------------------------------------ labels

export const SUPPRESSION_REASON_LABEL: Record<SuppressionReason, string> = {
  UNSUBSCRIBED: 'Unsubscribed',
  HARD_BOUNCE: 'Hard bounce',
  COMPLAINT: 'Spam complaint',
  MANUAL: 'Added by hand',
  EXISTING_CUSTOMER: 'Existing customer',
  COMPETITOR: 'Competitor',
  ERASURE_REQUEST: 'Erasure request',
  OBJECTION: 'Objection',
  INVALID_ADDRESS: 'Invalid address',
};
