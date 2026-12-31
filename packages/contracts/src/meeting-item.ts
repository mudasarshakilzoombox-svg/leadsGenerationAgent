// Read-only dashboard contracts (ADR-0035). The API returns these and the web parses them.
import { z } from 'zod';
import { id, iso, ContactRefSchema } from './fields.js';

export const MeetingQuerySchema = z.object({
  when: z.enum(['upcoming', 'past']).default('upcoming'),
});
export const MeetingItemSchema = z.object({
  id,
  status: z.string(),
  source: z.string(),
  provider: z.string(),
  startsAt: iso,
  endsAt: iso,
  timezone: z.string().nullable(),
  meetingUrl: z.string().nullable(),
  contact: ContactRefSchema.nullable(),
  campaign: z.object({ id, name: z.string() }).nullable(),
  hostName: z.string().nullable(),
  hostUserId: id.nullable(),
  conversationId: id.nullable(),
  notes: z.string().nullable(),
  /** For If-Match on edit and cancel (ADR-0067). */
  rowVersion: z.number().int(),
});
export type MeetingItem = z.infer<typeof MeetingItemSchema>;
