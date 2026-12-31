import { z } from 'zod';

// In-app notifications and email preferences (PRD NOT-01, NOT-02; ADR-0067).

/**
 * Every kind of notification. `email`: `always` is critical and cannot be turned off (NOT-02 AC1),
 * `optional` is on until a member turns it off (AC2), `none` shows in the app only. The types with
 * an email share their name with its template.
 */
export const NOTIFICATION_CATALOG = {
  'reply.needs_response': {
    email: 'optional',
    label: 'New replies to answer',
    description: 'Someone is interested, asks for a meeting or has a question.',
  },
  'campaign.launch_requested': {
    email: 'always',
    label: 'Launch requests',
    description: 'A teammate asks you to approve a campaign.',
  },
  'campaign.launch_decided': {
    email: 'optional',
    label: 'Launch decisions',
    description: 'Your launch request was approved or sent back.',
  },
  'campaign.auto_paused': {
    email: 'always',
    label: 'Paused campaigns',
    description: 'A campaign stopped itself, for example after too many bounces.',
  },
  'campaign.drafts_out_of_credits': {
    email: 'optional',
    label: 'Drafts paused',
    description: 'Drafts stopped because the workspace is out of credits.',
  },
  'campaign.lead_run_done': {
    email: 'optional',
    label: 'Leads ready',
    description: 'Quick start or lead refill finished.',
  },
  'campaign.lead_run_failed': {
    email: 'optional',
    label: 'Lead runs that failed',
    description: 'Quick start or lead refill did not finish.',
  },
  'campaign.lead_refill_stopped': {
    email: 'optional',
    label: 'Lead refill turned off',
    description: 'Lead refill switched itself off.',
  },
  'mailbox.attention': {
    email: 'always',
    label: 'Mailbox problems',
    description: 'A mailbox was disconnected, paused or has an error.',
  },
  'workspace.standing_changed': {
    email: 'always',
    label: 'Sending standing',
    description: 'The sending standing of the workspace changed.',
  },
  'support.access_started': {
    email: 'always',
    label: 'Support access',
    description: 'Our support team opened your workspace.',
  },
  'billing.trial_ended': {
    email: 'always',
    label: 'Trial ended',
    description: 'The trial is over and the workspace is read-only.',
  },
  'billing.plan_ended': {
    email: 'always',
    label: 'Plan ended',
    description: 'The plan was cancelled and the workspace is read-only.',
  },
  'billing.payment_failed': {
    email: 'always',
    label: 'Failed payments',
    description: 'A payment for the plan did not go through.',
  },
  'billing.sending_paused': {
    email: 'always',
    label: 'Sending paused for payment',
    description: 'The plan was not paid in time, so sending stopped.',
  },
  'billing.payment_recovered': {
    email: 'none',
    label: 'Payment received',
    description: 'A late payment arrived and everything works again.',
  },
  'billing.plan_changed': {
    email: 'none',
    label: 'Plan changed',
    description: 'The plan or its add-ons changed.',
  },
  'billing.credits_added': {
    email: 'none',
    label: 'Credits added',
    description: 'A credit pack was paid and added.',
  },
  'credits.low': {
    email: 'optional',
    label: 'Credits running low',
    description: '80% of the credits are used.',
  },
  'usage.emails_low': {
    email: 'optional',
    label: 'Emails running low',
    description: '80% of the emails in the plan are sent.',
  },
  'usage.emails_reached': {
    email: 'always',
    label: 'Email limit reached',
    description: 'All emails in the plan are sent, so campaigns stopped.',
  },
  'usage.contacts_high': {
    email: 'optional',
    label: 'Contacts nearly full',
    description: '90% of the contacts the plan can store are used.',
  },
  'credits.empty': {
    email: 'none',
    label: 'Out of credits',
    description: 'No credits are left.',
  },
  'analysis.finished': {
    email: 'none',
    label: 'Website analysis finished',
    description: 'An analysis you started finished.',
  },
  'discovery.finished': {
    email: 'none',
    label: 'Lead search finished',
    description: 'A search you started finished.',
  },
  'import.finished': {
    email: 'none',
    label: 'Import finished',
    description: 'A CSV import you started finished.',
  },
} as const satisfies Record<
  string,
  { email: 'always' | 'optional' | 'none'; label: string; description: string }
>;

export type NotificationType = keyof typeof NOTIFICATION_CATALOG;
export const NOTIFICATION_TYPES = Object.keys(NOTIFICATION_CATALOG) as [
  NotificationType,
  ...NotificationType[],
];
export const NotificationTypeSchema = z.enum(NOTIFICATION_TYPES);

type ByEmail<E> = {
  [K in NotificationType]: (typeof NOTIFICATION_CATALOG)[K]['email'] extends E ? K : never;
}[NotificationType];
export type EmailedNotificationType = ByEmail<'always' | 'optional'>;
export type OptionalEmailType = ByEmail<'optional'>;

export const OPTIONAL_EMAIL_TYPES = NOTIFICATION_TYPES.filter(
  (t) => NOTIFICATION_CATALOG[t].email === 'optional',
) as [OptionalEmailType, ...OptionalEmailType[]];
export const ALWAYS_EMAIL_TYPES = NOTIFICATION_TYPES.filter(
  (t) => NOTIFICATION_CATALOG[t].email === 'always',
);

/** What a notification is about: ids and codes only, never a name, address or text. */
export const NotificationRefsSchema = z.object({
  campaignId: z.uuid().optional(),
  approvalId: z.uuid().optional(),
  leadRunId: z.uuid().optional(),
  mailboxId: z.uuid().optional(),
  taskId: z.uuid().optional(),
  businessProfileId: z.uuid().optional(),
  discoveryRunId: z.uuid().optional(),
  importBatchId: z.uuid().optional(),
  supportSessionId: z.uuid().optional(),
  /** The reason, status or standing at that moment. */
  code: z
    .string()
    .regex(/^[A-Z0-9_]{1,64}$/)
    .optional(),
  /** `usage.*`: the numbers at that moment. `period` is `YYYY-MM`, or `total` for a trial. */
  used: z.int().nonnegative().optional(),
  limit: z.int().nonnegative().optional(),
  period: z
    .string()
    .regex(/^(\d{4}-\d{2}|total)$/)
    .optional(),
});
export type NotificationRefs = z.infer<typeof NotificationRefsSchema>;

export const NotificationItemSchema = z.object({
  id: z.uuid(),
  type: NotificationTypeSchema,
  title: z.string(),
  body: z.string().nullable(),
  /** Path inside the workspace, e.g. `inbox?c=…`; null when there is nothing left to open. */
  path: z.string().nullable(),
  createdAt: z.iso.datetime(),
  readAt: z.iso.datetime().nullable(),
});
export type NotificationItem = z.infer<typeof NotificationItemSchema>;

export const NotificationPageSchema = z.object({
  data: z.array(NotificationItemSchema),
  nextCursor: z.string().nullable(),
});
export type NotificationPage = z.infer<typeof NotificationPageSchema>;

export const NotificationQuerySchema = z.object({
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type NotificationQuery = z.infer<typeof NotificationQuerySchema>;

const emailChoices = z.partialRecord(z.enum(OPTIONAL_EMAIL_TYPES), z.boolean());

/** The member's choices in this workspace. */
export const NotificationPreferencesSchema = z.object({
  dailyDigest: z.boolean(),
  emails: z.record(z.enum(OPTIONAL_EMAIL_TYPES), z.boolean()),
});
export type NotificationPreferences = z.infer<typeof NotificationPreferencesSchema>;

export const UpdateNotificationPreferencesSchema = z
  .strictObject({ dailyDigest: z.boolean().optional(), emails: emailChoices.optional() })
  .refine((v) => v.dailyDigest !== undefined || v.emails !== undefined, 'Nothing to change.');
export type UpdateNotificationPreferences = z.infer<typeof UpdateNotificationPreferencesSchema>;

/** Reads the stored JSON: anything missing or unknown counts as on. */
export function parseNotificationPreferences(stored: unknown): NotificationPreferences {
  const raw = (stored && typeof stored === 'object' ? stored : {}) as {
    dailyDigest?: unknown;
    emails?: Record<string, unknown> | null;
  };
  return {
    dailyDigest: raw.dailyDigest !== false,
    emails: Object.fromEntries(
      OPTIONAL_EMAIL_TYPES.map((t) => [t, raw.emails?.[t] !== false]),
    ) as NotificationPreferences['emails'],
  };
}

/** Whether this kind of notification is emailed to a member with these choices. */
export function wantsEmail(type: NotificationType, prefs: NotificationPreferences): boolean {
  const { email } = NOTIFICATION_CATALOG[type];
  return email === 'always' || (email === 'optional' && prefs.emails[type as OptionalEmailType]);
}
