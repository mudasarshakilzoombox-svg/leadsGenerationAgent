// Read-only dashboard contracts (ADR-0035). The API returns these and the web parses them.
import { z } from 'zod';
import { UsageMeterSchema } from './plan-usage.js';
import { iso } from './fields.js';

export const BillingSchema = z.object({
  plan: z.object({
    key: z.string(),
    name: z.string(),
    priceMonthlyCents: z.number().int().nullable(),
    status: z.string(),
    trialEndsAt: iso.nullable(),
  }),
  subscription: z
    .object({ status: z.string(), billingInterval: z.string(), currentPeriodEnd: iso.nullable() })
    .nullable(),
  usage: z.object({
    seats: UsageMeterSchema,
    mailboxes: UsageMeterSchema,
    businessProfiles: UsageMeterSchema,
    contacts: UsageMeterSchema,
    activeCampaigns: UsageMeterSchema,
    /** `period` is the calendar month (YYYY-MM), or `total` when the limit covers all sends (trial). */
    emails: UsageMeterSchema.extend({ period: z.string() }),
    credits: z.object({ remaining: z.number(), monthlyIncluded: z.number() }),
  }),
  catalog: z.array(
    z.object({
      key: z.string(),
      name: z.string(),
      priceMonthlyCents: z.number().int().nullable(),
      priceAnnualPerMonthCents: z.number().int().nullable(),
      seats: z.number().int(),
      mailboxes: z.number().int(),
      emailsPerMonth: z.number().int().nullable(),
      monthlyCredits: z.number().int(),
      contactsStored: z.number().int(),
      businessProfiles: z.number().int(),
      activeCampaigns: z.number().int().nullable(),
      /** Cents per month; null when the plan has no add-ons. */
      addOns: z.object({ seat: z.number().int(), mailbox: z.number().int() }).nullable(),
    }),
  ),
  packs: z.array(
    z.object({ key: z.string(), credits: z.number().int(), priceCents: z.number().int() }),
  ),
});
export type Billing = z.infer<typeof BillingSchema>;
