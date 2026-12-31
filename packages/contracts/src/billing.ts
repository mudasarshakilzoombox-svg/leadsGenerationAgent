import { z } from 'zod';
import { CREDIT_PACKS, PLAN_KEYS } from './plans.js';

/**
 * Credit ledger read API (P2.2, PRD BIL-03, 10-billing §5.5, ADR-0046). Amounts are credits
 * (1 credit = 1,000 millicredits; 0.2 stays exact). Payments are at the end of this file.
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
  /** Why Support added (`ADJUSTMENT_ADDED`) or removed (`ADJUSTMENT_REMOVED`) credits. */
  note: z.string().nullable(),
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

// ---------------------------------------------------------------- payments (P5.2, ADR-0069)
// The client names a plan, a pack and quantities; prices always come from the server.

export const PAID_PLAN_KEYS = ['starter', 'growth', 'agency'] as const satisfies readonly Exclude<
  (typeof PLAN_KEYS)[number],
  'trial'
>[];
export type PaidPlanKey = (typeof PAID_PLAN_KEYS)[number];
export const BILLING_INTERVALS = ['MONTHLY', 'ANNUAL'] as const;
export type BillingIntervalKey = (typeof BILLING_INTERVALS)[number];
export const PACK_KEYS = Object.keys(CREDIT_PACKS) as [
  keyof typeof CREDIT_PACKS,
  ...(keyof typeof CREDIT_PACKS)[],
];
export type PackKey = keyof typeof CREDIT_PACKS;
/** Most extra seats or mailboxes one plan can add online. */
export const MAX_ADD_ONS = 100;

const addOns = z.number().int().min(0).max(MAX_ADD_ONS);
/** A plan with its add-ons, as chosen or as active. */
export const PlanChoiceSchema = z.strictObject({
  planKey: z.enum(PAID_PLAN_KEYS),
  interval: z.enum(BILLING_INTERVALS),
  extraSeats: addOns.default(0),
  extraMailboxes: addOns.default(0),
});
export type PlanChoice = z.infer<typeof PlanChoiceSchema>;

export const StartCheckoutSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('SUBSCRIPTION'), ...PlanChoiceSchema.shape }),
  z.strictObject({ kind: z.literal('PACK'), packKey: z.enum(PACK_KEYS) }),
]);
export type StartCheckout = z.infer<typeof StartCheckoutSchema>;
export type StartCheckoutInput = z.input<typeof StartCheckoutSchema>;

/** A page on the payment provider (or its fake) to send the browser to. */
export const HostedPageSchema = z.object({ url: z.url() });
export type HostedPage = z.infer<typeof HostedPageSchema>;

export const CHECKOUT_STATUSES = ['OPEN', 'PROCESSING', 'COMPLETED', 'EXPIRED', 'FAILED'] as const;
export const CheckoutStateSchema = z.object({
  id: z.uuid(),
  kind: z.enum(['SUBSCRIPTION', 'PACK']),
  status: z.enum(CHECKOUT_STATUSES),
  planKey: z.string().nullable(),
  packKey: z.string().nullable(),
  /** Credits the payment added (a pack, or the first month of a plan); null until confirmed. */
  credits: z.number().nullable(),
});
export type CheckoutState = z.infer<typeof CheckoutStateSchema>;

/** Limits a plan change must respect (BIL-02 AC2). */
export const PLAN_LIMIT_KEYS = [
  'seats',
  'mailboxes',
  'businessProfiles',
  'contactsStored',
  'activeCampaigns',
] as const;
export type PlanLimitKey = (typeof PLAN_LIMIT_KEYS)[number];
export const OverLimitSchema = z.object({
  key: z.enum(PLAN_LIMIT_KEYS),
  used: z.number().int(),
  limit: z.number().int(),
});
export type OverLimit = z.infer<typeof OverLimitSchema>;

/** What a QUOTA_EXCEEDED error and a failed limit check carry (PRD §9.1). */
export const LimitInfoSchema = OverLimitSchema;
export type LimitInfo = OverLimit;

/** Use of one limit; `limit` null = unlimited. */
export const UsageMeterSchema = z.object({
  used: z.number().int(),
  limit: z.number().int().nullable(),
});
export type UsageMeter = z.infer<typeof UsageMeterSchema>;

/** When a limit counts as nearly used up, in percent (PRD §8.3; ADR-0070). */
export const USAGE_WARN_PERCENT = 80;
export const CONTACTS_WARN_PERCENT = 90;

export type UsageLevel = 'ok' | 'high' | 'full';

/** `full` at the limit or above, `high` from the warning percentage. */
export function usageLevel(
  { used, limit }: UsageMeter,
  warnPercent: number = USAGE_WARN_PERCENT,
): UsageLevel {
  if (limit === null) return 'ok';
  if (used >= limit) return 'full';
  return used * 100 >= limit * warnPercent ? 'high' : 'ok';
}

export const ChangePreviewSchema = z.object({
  /** NOW: paid and applied right away. PERIOD_END: applies when the paid period ends. */
  when: z.enum(['NOW', 'PERIOD_END']),
  effectiveAt: z.iso.datetime(),
  /** Charged today, tax included; 0 for PERIOD_END. */
  dueNowMinor: z.number().int(),
  currency: z.string().length(3),
  /** Credits added right away. */
  creditsNow: z.number(),
  /** Must be reduced before the change is possible. */
  overLimits: z.array(OverLimitSchema),
  /** Send it back with the change, so the price is the one shown. */
  pricedAt: z.number().int(),
});
export type ChangePreview = z.infer<typeof ChangePreviewSchema>;

export const ChangePlanSchema = PlanChoiceSchema.extend({
  /** `pricedAt` of the preview that was confirmed. */
  pricedAt: z.number().int(),
});
export type ChangePlan = z.infer<typeof ChangePlanSchema>;

export const SUBSCRIPTION_STATUSES = [
  'ACTIVE',
  'PAST_DUE',
  'CANCELED',
  'INCOMPLETE',
  'UNPAID',
] as const;

export const SubscriptionStateSchema = z.object({
  workspaceStatus: z.string(),
  planKey: z.string(),
  trialEndsAt: z.iso.datetime().nullable(),
  /** Since when and why the workspace is read-only. */
  readOnly: z
    .object({ since: z.iso.datetime(), reason: z.enum(['TRIAL_ENDED', 'CANCELED']) })
    .nullable(),
  /** False: payments are not set up on this server; the buttons explain it. */
  paymentsAvailable: z.boolean(),
  subscription: z
    .object({
      status: z.enum(SUBSCRIPTION_STATUSES),
      /** False for plans arranged with us directly: they cannot be changed online. */
      selfService: z.boolean(),
      planKey: z.string(),
      interval: z.enum(BILLING_INTERVALS),
      extraSeats: z.number().int(),
      extraMailboxes: z.number().int(),
      currentPeriodEnd: z.iso.datetime().nullable(),
      /** The plan ends then and does not renew. */
      cancelAt: z.iso.datetime().nullable(),
      /** Past due: sending and credits stop then. */
      gracePeriodEndsAt: z.iso.datetime().nullable(),
      graceOver: z.boolean(),
      pendingChange: z
        .object({
          planKey: z.string(),
          interval: z.enum(BILLING_INTERVALS),
          extraSeats: z.number().int(),
          extraMailboxes: z.number().int(),
          at: z.iso.datetime(),
        })
        .nullable(),
    })
    .nullable(),
});
export type SubscriptionState = z.infer<typeof SubscriptionStateSchema>;

export const ChangeResultSchema = z.object({
  /** PAYMENT_NEEDED: the card was declined or needs a confirmation; nothing changed yet. */
  result: z.enum(['CHANGED', 'SCHEDULED', 'PAYMENT_NEEDED']),
  /** PAYMENT_NEEDED only: where to pay. */
  paymentUrl: z.url().nullable(),
  state: SubscriptionStateSchema,
});
export type ChangeResult = z.infer<typeof ChangeResultSchema>;
