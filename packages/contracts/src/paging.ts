// Read-only dashboard contracts (ADR-0035). The API returns these and the web parses them.
import { z } from 'zod';

/** `{ data, nextCursor }` collections (03-api.md §3). */
export const Page = <T extends z.ZodType>(item: T) =>
  z.object({ data: z.array(item), nextCursor: z.string().nullable() });

/** Common list query (03-api.md §5): limit 1-100, signed cursor, search up to 100 chars. */
export const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().min(1).max(512).optional(),
  q: z
    .string()
    .trim()
    .max(100)
    .optional()
    .transform((v) => (v ? v : undefined)),
});
export type ListQuery = z.infer<typeof ListQuerySchema>;

export const EMAIL_STATUSES = [
  'UNVERIFIED',
  'NOT_FOUND',
  'VALID',
  'CATCH_ALL',
  'UNKNOWN',
  'INVALID',
  'DISPOSABLE',
  'ROLE',
] as const;
export const CAMPAIGN_STATUSES = [
  'DRAFT',
  'PENDING_APPROVAL',
  'SCHEDULED',
  'ACTIVE',
  'PAUSED',
  'COMPLETED',
  'ARCHIVED',
] as const;
