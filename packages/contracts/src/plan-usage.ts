import { z } from 'zod';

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

export const CONTACTS_WARN_PERCENT = 90;
