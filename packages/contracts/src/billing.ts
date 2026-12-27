import { z } from 'zod';

/**
 * Credit ledger read API (P2.2, PRD BIL-03, 10-billing §5.5, ADR-0046). Amounts are credits
 * (1 credit = 1,000 millicredits; 0.2 stays exact). Payments and checkout arrive in Phase 5.
 */

export const CREDIT_LEVELS = ['ok', 'low', 'empty'] as const;
export const CreditLevelSchema = z.enum(CREDIT_LEVELS);
export type CreditLevel = z.infer<typeof CreditLevelSchema>;

export const CreditGrantSourceSchema = z.enum(['TRIAL', 'PLAN', 'PACK', 'ADJUSTMENT']);

export const CreditGrantSchema = z.object({
  id: z.uuid(),
  source: CreditGrantSourceSchema,
  granted: z.number().nonnegative(),
  remaining: z.number().nonnegative(),
  expiresAt: z.iso.datetime(),
});
export type CreditGrant = z.infer<typeof CreditGrantSchema>;

export const CreditBalanceSchema = z.object({
  /** Spendable now: unexpired grant remainder minus open reservations. */
  available: z.number().nonnegative(),
  /** Held by work in progress. */
  reserved: z.number().nonnegative(),
  /** Granted in the unexpired grants. */
  granted: z.number().nonnegative(),
  usedPercent: z.number().min(0).max(100),
  /** `low`: 80% used (in-app warning); `empty`: credit actions stop (BIL-03 AC4). */
  level: CreditLevelSchema,
  /** Unexpired grants in spend order. */
  grants: z.array(CreditGrantSchema),
});
export type CreditBalance = z.infer<typeof CreditBalanceSchema>;

export const CreditHistoryItemSchema = z.object({
  id: z.uuid(),
  action: z.string().nullable(),
  credits: z.number().nonnegative(),
  status: z.enum(['RESERVED', 'SETTLED', 'RELEASED']),
  releaseReason: z.string().nullable(),
  reference: z.object({ type: z.string(), id: z.string() }).nullable(),
  createdAt: z.iso.datetime(),
});
export type CreditHistoryItem = z.infer<typeof CreditHistoryItemSchema>;

export const CreditHistoryPageSchema = z.object({
  data: z.array(CreditHistoryItemSchema),
  nextCursor: z.string().nullable(),
});
export type CreditHistoryPage = z.infer<typeof CreditHistoryPageSchema>;

export const CreditHistoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().min(1).max(512).optional(),
});
export type CreditHistoryQuery = z.infer<typeof CreditHistoryQuerySchema>;
