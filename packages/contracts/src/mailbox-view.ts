import { z } from 'zod';
import { id, iso } from './fields.js';
import { UsageMeterSchema } from './plan-usage.js';

// Mailboxes and sending domains (PRD MBX-01 to MBX-06, ADR-0053, ADR-0054). Passwords and OAuth
// tokens are write-only: requests carry passwords, responses never carry either, not even a hint
// (MBX-02 AC3).

export const MAIL_SECURITY = ['TLS', 'STARTTLS'] as const;
export const MailSecuritySchema = z.enum(MAIL_SECURITY);
/** TLS = implicit TLS (465, 993). STARTTLS = upgrade on connect (587, 143). Plaintext never. */
export type MailSecurity = z.infer<typeof MailSecuritySchema>;

export const MAILBOX_PRESET_KEYS = [
  'gmail',
  'outlook_com',
  'zoho',
  'hostinger',
  'fastmail',
  'generic',
] as const;
export const MailboxPresetKeySchema = z.enum(MAILBOX_PRESET_KEYS);
export type MailboxPresetKey = z.infer<typeof MailboxPresetKeySchema>;

/** A DNS hostname (not an IP literal); lower-cased. */
export const MailHostSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1, 'Enter the server name.')
  .max(253, 'That server name is too long.')
  .regex(
    /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
    'Enter a server name such as smtp.example.com.',
  );

export const MailPortSchema = z.int('Enter a port number.').min(1).max(65535);

export const MailServerSchema = z.strictObject({
  host: MailHostSchema,
  port: MailPortSchema,
  security: MailSecuritySchema,
});

/** Mapped connection-test failures (MBX-02 AC2). */
export const MAILBOX_ERROR_CODES = [
  'AUTH_FAILED',
  'APP_PASSWORD_REQUIRED',
  'TLS_ERROR',
  'HOST_UNREACHABLE',
  'HOST_NOT_ALLOWED',
  'TIMEOUT',
  /** Microsoft or Google answered 429 (OAuth mailboxes): no status change, try later. */
  'PROVIDER_BUSY',
  'UNKNOWN',
] as const;
export const MailboxErrorCodeSchema = z.enum(MAILBOX_ERROR_CODES);
export type MailboxErrorCode = z.infer<typeof MailboxErrorCodeSchema>;

export const MAILBOX_ERROR_MESSAGES: Record<MailboxErrorCode, string> = {
  AUTH_FAILED: 'The username or password was not accepted.',
  APP_PASSWORD_REQUIRED:
    'This account needs an app password instead of your normal password. Create one and try again.',
  TLS_ERROR: 'A secure connection could not be set up. Check the port and security setting.',
  HOST_UNREACHABLE: 'The server could not be reached. Check the server name and port.',
  HOST_NOT_ALLOWED: 'That server address is not allowed. Use your provider’s public server name.',
  TIMEOUT: 'The server took too long to answer. Try again, or check the server name and port.',
  PROVIDER_BUSY: 'The provider is limiting requests right now. Try again in a few minutes.',
  UNKNOWN: 'The connection test failed. Check the settings and try again.',
};

export const MailboxTestFailureSchema = z.object({
  code: MailboxErrorCodeSchema,
  /** Which server failed: SMTP or IMAP, or for OAuth mailboxes the sign-in or the mail API. */
  server: z.enum(['smtp', 'imap', 'oauth', 'api']),
  message: z.string(),
  /** The form field to show the error on (`account`: reconnect through the provider). */
  field: z.enum(['password', 'smtp.host', 'smtp.port', 'imap.host', 'imap.port', 'account']),
});
export type MailboxTestFailure = z.infer<typeof MailboxTestFailureSchema>;

export const INBOX_STATUSES = ['CONNECTED', 'PAUSED', 'ERROR', 'DISCONNECTED'] as const;
export const InboxStatusSchema = z.enum(INBOX_STATUSES);
export type InboxStatusValue = z.infer<typeof InboxStatusSchema>;

/** MBX-06 AC1 labels. DISCONNECTED is "Reconnect needed". */
export const INBOX_STATUS_LABELS: Record<InboxStatusValue, string> = {
  CONNECTED: 'Connected',
  PAUSED: 'Paused',
  ERROR: 'Error',
  DISCONNECTED: 'Reconnect needed',
};

/** A mailbox pauses above this hard bounce rate over the window, once it has sent enough (07 §8). */
export const MAILBOX_BOUNCE_PAUSE = { minSends: 20, maxRate: 0.05, windowDays: 7 } as const;

/** Why a mailbox is not CONNECTED (`inbox_connections.status_reason`). */
export const MAILBOX_STATUS_REASONS = [
  'MANUAL',
  'THROTTLED',
  'BOUNCE_RATE',
  'AUTH_FAILED',
  'CONNECTION_FAILED',
  'OWNER_REMOVED',
] as const;
export type MailboxStatusReason = (typeof MAILBOX_STATUS_REASONS)[number];
export const MAILBOX_STATUS_REASON_TEXT: Record<MailboxStatusReason, string> = {
  MANUAL: 'Paused by a teammate.',
  THROTTLED: 'The provider is limiting sends. Sending resumes automatically after 24 hours.',
  BOUNCE_RATE: 'More than 5% of emails bounced in the last 7 days. Check the list, then resume.',
  AUTH_FAILED:
    'The provider no longer accepts the saved sign-in or password. Reconnect the mailbox.',
  CONNECTION_FAILED: 'The last check could not reach the server. It is checked again daily.',
  OWNER_REMOVED: 'Its owner left the workspace. An Admin can resume it.',
};

export const MailboxHealthSchema = z.object({
  checkedAt: iso.nullable(),
  lastErrorCode: MailboxErrorCodeSchema.nullable(),
  sent7d: z.int(),
  hardBounces7d: z.int(),
  /** 0–1, null below 20 sends in 7 days. */
  bounceRate7d: z.number().nullable(),
  pausedUntil: iso.nullable(),
});
export type MailboxHealth = z.infer<typeof MailboxHealthSchema>;

export const MailboxSchema = z.object({
  id,
  provider: z.enum(['SMTP_IMAP', 'MICROSOFT', 'GOOGLE']),
  preset: MailboxPresetKeySchema.nullable(),
  emailAddress: z.string(),
  displayName: z.string().nullable(),
  signatureText: z.string().nullable(),
  status: InboxStatusSchema,
  statusReason: z.enum(MAILBOX_STATUS_REASONS).nullable(),
  dailyLimit: z.int(),
  /** min(dailyLimit, ramp-up limit for today) (MBX-05 AC2). */
  effectiveDailyLimit: z.int(),
  rampingUp: z.boolean(),
  minIntervalSeconds: z.int(),
  /** Sends today (UTC). 0 until sending exists (P3.4). */
  sentToday: z.int(),
  health: MailboxHealthSchema,
  lastSyncedAt: iso.nullable(),
  /** Why the last inbox sync failed (a mailbox error code or PROCESSING_FAILED; ADR-0063). */
  syncErrorCode: z.string().nullable().optional(),
  smtp: MailServerSchema.nullable(),
  imap: MailServerSchema.nullable(),
  username: z.string().nullable(),
  owner: z.object({ id, name: z.string().nullable() }).nullable(),
  sendingDomainId: id.nullable(),
  domain: z.string(),
  /** The signed-in user may test, edit, pause or disconnect it. */
  canManage: z.boolean(),
  createdAt: iso,
});
export type Mailbox = z.infer<typeof MailboxSchema>;

export const MailboxListSchema = z.object({
  items: z.array(MailboxSchema),
  /** Plan usage: mailboxes not deleted and not DISCONNECTED (ADR-0053). */
  usage: UsageMeterSchema,
});
export type MailboxList = z.infer<typeof MailboxListSchema>;
