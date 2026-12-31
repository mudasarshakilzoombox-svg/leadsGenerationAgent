// What a bulk action did (PRD DISC-05): updated rows and the skipped ones with their reason.
import { z } from 'zod';
import { id } from './fields.js';

export const BULK_ACTIONS = ['exclude', 'include', 'delete', 'restore'] as const;
export type BulkAction = (typeof BULK_ACTIONS)[number];

export const BULK_SKIP_REASONS = {
  NOT_FOUND: 'Not found',
  ALREADY: 'Already in that state',
  EMAIL_TAKEN: 'Another contact now has this email',
  DOMAIN_TAKEN: 'Another company now has this domain',
  RESTORE_EXPIRED: 'Deleted more than 30 days ago',
  SUPPRESSED: 'On the suppression list',
  CONTACT_LIMIT: 'Over the contact limit of your plan',
} as const;
export type BulkSkipReason = keyof typeof BULK_SKIP_REASONS;

export const BulkResultSchema = z.object({
  action: z.enum(BULK_ACTIONS),
  updated: z.number().int(),
  skipped: z.array(
    z.object({
      id,
      reason: z.enum(Object.keys(BULK_SKIP_REASONS) as [BulkSkipReason, ...BulkSkipReason[]]),
    }),
  ),
  /** Contacts of restored companies that stay deleted because the plan's contact limit is reached. */
  contactsNotRestored: z.number().int(),
});
export type BulkResult = z.infer<typeof BulkResultSchema>;
