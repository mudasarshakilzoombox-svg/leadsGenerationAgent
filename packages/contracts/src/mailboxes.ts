import { z } from 'zod';
import { UsageMeterSchema } from './billing.js';

// Mailboxes and sending domains (PRD MBX-01 to MBX-06, ADR-0053, ADR-0054). Passwords and OAuth
// tokens are write-only: requests carry passwords, responses never carry either, not even a hint
// (MBX-02 AC3).

const id = z.uuid();
const iso = z.iso.datetime();

/** Per-mailbox daily send limits (PRD §8.3, MBX-05). Mirrors `MAILBOX_DAILY_LIMIT` in plans.ts. */
export const MAILBOX_LIMITS = {
  defaultDaily: 30,
  softMaxDaily: 50,
  hardMaxDaily: 100,
  defaultIntervalSeconds: 120,
  minIntervalSeconds: 60,
  maxIntervalSeconds: 3600,
  /** Ramp-up (MBX-05 AC2): 5 per day on the first day, then 3 more each day up to the limit. */
  rampStart: 5,
  rampIncrement: 3,
} as const;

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

export interface MailServerPreset {
  host: string;
  port: number;
  security: MailSecurity;
}

export interface MailboxPreset {
  key: MailboxPresetKey;
  label: string;
  description: string;
  smtp: MailServerPreset;
  imap: MailServerPreset;
  /** The provider stores a copy of SMTP-submitted mail in Sent itself (07 §3.1). null = unknown. */
  savesSent: boolean | null;
  appPasswordRequired: boolean;
  /** Where the user creates an app password or finds their settings. */
  helpUrl: string | null;
  helpSteps: string[];
  /** The SPF include this provider documents (MBX-04). null = check the record's shape only. */
  spfInclude: string | null;
  /** DKIM selectors this provider uses, checked before the common ones. */
  dkimSelectors: string[];
  notice?: string;
}

export const MAILBOX_PRESETS: Record<MailboxPresetKey, MailboxPreset> = {
  gmail: {
    key: 'gmail',
    label: 'Gmail or Google Workspace',
    description: 'Uses an app password. Needs 2-Step Verification on the Google account.',
    smtp: { host: 'smtp.gmail.com', port: 465, security: 'TLS' },
    imap: { host: 'imap.gmail.com', port: 993, security: 'TLS' },
    savesSent: true,
    appPasswordRequired: true,
    helpUrl: 'https://myaccount.google.com/apppasswords',
    helpSteps: [
      'Turn on 2-Step Verification for the Google account.',
      'Open Google Account → Security → App passwords.',
      'Create an app password named after this app and copy the 16 characters.',
      'Paste it below as the password. Spaces are fine.',
      'Google Workspace: your admin must allow app passwords and IMAP.',
    ],
    spfInclude: '_spf.google.com',
    dkimSelectors: ['google'],
  },
  outlook_com: {
    key: 'outlook_com',
    label: 'Outlook.com',
    description: 'Personal Outlook.com and Hotmail accounts with an app password.',
    smtp: { host: 'smtp-mail.outlook.com', port: 587, security: 'STARTTLS' },
    imap: { host: 'outlook.office365.com', port: 993, security: 'TLS' },
    savesSent: true,
    appPasswordRequired: true,
    helpUrl: 'https://account.live.com/proofs/AppPassword',
    helpSteps: [
      'Turn on two-step verification for the Microsoft account.',
      'Open Security → Advanced security options → App passwords and create one.',
      'Paste it below as the password.',
    ],
    spfInclude: 'spf.protection.outlook.com',
    dkimSelectors: ['selector1', 'selector2'],
    notice:
      'Microsoft is retiring password sign-in for mail apps. When Microsoft sign-in is available here, reconnect with it.',
  },
  zoho: {
    key: 'zoho',
    label: 'Zoho Mail',
    description: 'Zoho Mail with an app-specific password if two-factor sign-in is on.',
    smtp: { host: 'smtp.zoho.com', port: 465, security: 'TLS' },
    imap: { host: 'imap.zoho.com', port: 993, security: 'TLS' },
    savesSent: true,
    appPasswordRequired: false,
    helpUrl: 'https://accounts.zoho.com/home#security/app_password',
    helpSteps: [
      'In Zoho Mail settings, make sure IMAP access is on.',
      'If two-factor sign-in is on, create an app-specific password and use it below.',
      'Accounts in the EU or India data centre use smtp.zoho.eu / imap.zoho.eu or .in instead.',
    ],
    spfInclude: 'zohomail.com',
    dkimSelectors: ['zmail'],
  },
  hostinger: {
    key: 'hostinger',
    label: 'Hostinger Email',
    description: 'Hostinger business email with your mailbox password.',
    smtp: { host: 'smtp.hostinger.com', port: 465, security: 'TLS' },
    imap: { host: 'imap.hostinger.com', port: 993, security: 'TLS' },
    savesSent: null,
    appPasswordRequired: false,
    helpUrl: null,
    helpSteps: ['Use the full email address as the username and the mailbox password.'],
    spfInclude: '_spf.mail.hostinger.com',
    // Hostinger publishes its DKIM keys as CNAMEs at hostingermail-a/-b/-c; the numbered
    // selectors are kept for older setups.
    dkimSelectors: [
      'hostingermail-a',
      'hostingermail-b',
      'hostingermail-c',
      'hostingermail1',
      'hostingermail2',
      'hostingermail3',
    ],
  },
  fastmail: {
    key: 'fastmail',
    label: 'Fastmail',
    description: 'Fastmail with an app password.',
    smtp: { host: 'smtp.fastmail.com', port: 465, security: 'TLS' },
    imap: { host: 'imap.fastmail.com', port: 993, security: 'TLS' },
    savesSent: null,
    appPasswordRequired: true,
    helpUrl: 'https://app.fastmail.com/settings/security/apppasswords',
    helpSteps: [
      'Open Settings → Privacy & Security → App passwords.',
      'Create one with IMAP and SMTP access and paste it below.',
    ],
    spfInclude: 'spf.messagingengine.com',
    dkimSelectors: ['fm1', 'fm2', 'fm3'],
  },
  generic: {
    key: 'generic',
    label: 'Other SMTP/IMAP',
    description: 'Any provider that supports SMTP and IMAP with TLS.',
    smtp: { host: '', port: 587, security: 'STARTTLS' },
    imap: { host: '', port: 993, security: 'TLS' },
    savesSent: null,
    appPasswordRequired: false,
    helpUrl: null,
    helpSteps: [
      'Find the SMTP and IMAP settings in your provider’s help pages.',
      'Use ports 465 or 587 for SMTP and 993 for IMAP. Unencrypted connections are not allowed.',
    ],
    spfInclude: null,
    dkimSelectors: [],
  },
};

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
export type MailServer = z.infer<typeof MailServerSchema>;

const emailAddress = z
  .string()
  .trim()
  .toLowerCase()
  .max(254, 'That address is too long.')
  .pipe(z.email('Enter a valid email address.'));

const username = z
  .string()
  .trim()
  .min(1, 'Enter the username (usually the email address).')
  .max(254, 'That username is too long.');

const password = z
  .string()
  .min(1, 'Enter the password.')
  .max(512, 'That password is too long.')
  .refine((v) => !/[\r\n\0]/.test(v), 'The password cannot contain line breaks.');

const displayName = z
  .string()
  .trim()
  .max(100, 'Keep the name under 100 characters.')
  .refine((v) => !/[\r\n<>"]/.test(v), 'The name cannot contain line breaks, quotes or < >.');

/** POST /mailboxes: connect an SMTP/IMAP mailbox (MBX-02). Tested before anything is stored. */
export const ConnectSmtpImapRequestSchema = z.strictObject({
  preset: MailboxPresetKeySchema,
  emailAddress,
  displayName: displayName.optional(),
  smtp: MailServerSchema,
  imap: MailServerSchema,
  username,
  password,
});
export type ConnectSmtpImapRequest = z.infer<typeof ConnectSmtpImapRequestSchema>;

/** PUT /mailboxes/:id/credentials: reconnect with a new password (tested first). */
export const ReplaceMailboxCredentialsRequestSchema = z.strictObject({
  username: username.optional(),
  password,
});
export type ReplaceMailboxCredentialsRequest = z.infer<
  typeof ReplaceMailboxCredentialsRequestSchema
>;

/** PATCH /mailboxes/:id (MBX-05). Above 50 a day needs `acknowledgeHighLimit` (AC3). */
export const UpdateMailboxSettingsRequestSchema = z
  .strictObject({
    dailyLimit: z
      .int('Enter a whole number.')
      .min(1, 'The daily limit is at least 1.')
      .max(
        MAILBOX_LIMITS.hardMaxDaily,
        `The daily limit is at most ${MAILBOX_LIMITS.hardMaxDaily}.`,
      )
      .optional(),
    minIntervalSeconds: z
      .int('Enter a whole number of seconds.')
      .min(
        MAILBOX_LIMITS.minIntervalSeconds,
        `Leave at least ${MAILBOX_LIMITS.minIntervalSeconds} seconds between sends.`,
      )
      .max(MAILBOX_LIMITS.maxIntervalSeconds, 'Keep the gap under one hour.')
      .optional(),
    displayName: displayName.nullable().optional(),
    signatureText: z
      .string()
      .max(2000, 'Keep the signature under 2,000 characters.')
      .nullable()
      .optional(),
    acknowledgeHighLimit: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).some((k) => k !== 'acknowledgeHighLimit'), {
    message: 'Nothing to change.',
  });
export type UpdateMailboxSettingsRequest = z.infer<typeof UpdateMailboxSettingsRequestSchema>;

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

// ---------------------------------------------------------------------------------------------
// OAuth mailboxes (MBX-01 Microsoft 365 through Graph, MBX-03 Gmail for allow-listed users;
// ADR-0054). The browser goes to the start route, consents at the provider and comes back to
// `/{workspace}/integrations?mailbox=<result>`.

/** Path names of the OAuth providers (`/mailboxes/oauth/:provider/...`). */
export const MAILBOX_OAUTH_PROVIDERS = ['microsoft', 'google'] as const;
export const MailboxOAuthProviderSchema = z.enum(MAILBOX_OAUTH_PROVIDERS);
export type MailboxOAuthProvider = z.infer<typeof MailboxOAuthProviderSchema>;

export const MAILBOX_OAUTH_PROVIDER_LABELS: Record<MailboxOAuthProvider, string> = {
  microsoft: 'Microsoft 365 or Outlook.com',
  google: 'Gmail or Google Workspace',
};

/**
 * Least-privilege scopes (owner decision 2026-12-05, 07 §3.2/§3.3). No `openid email`: the
 * address comes from Graph `/me` and Gmail `users.getProfile`.
 */
export const MAILBOX_OAUTH_SCOPES: Record<MailboxOAuthProvider, readonly string[]> = {
  microsoft: [
    'https://graph.microsoft.com/Mail.Send',
    'https://graph.microsoft.com/Mail.Read',
    'https://graph.microsoft.com/User.Read',
    'offline_access',
  ],
  google: [
    'https://www.googleapis.com/auth/gmail.send',
    'https://www.googleapis.com/auth/gmail.readonly',
  ],
};

/** `?mailbox=` after the provider redirects back: success, or why it failed. */
export const MAILBOX_OAUTH_RESULTS = [
  'connected',
  'reconnected',
  'STATE_INVALID',
  'NOT_AVAILABLE',
  'NOT_ALLOWED',
  'MAILBOX_NOT_FOUND',
  'CONSENT_DENIED',
  'ADMIN_CONSENT_REQUIRED',
  'SCOPE_MISSING',
  'GMAIL_NOT_ALLOWED',
  'ACCOUNT_MISMATCH',
  'DUPLICATE',
  'QUOTA_EXCEEDED',
  'TEST_FAILED',
  'RATE_LIMITED',
  'OAUTH_FAILED',
] as const;
export const MailboxOAuthResultSchema = z.enum(MAILBOX_OAUTH_RESULTS);
export type MailboxOAuthResult = z.infer<typeof MailboxOAuthResultSchema>;

export const MAILBOX_OAUTH_RESULT_MESSAGES: Record<MailboxOAuthResult, string> = {
  connected: 'Mailbox connected. Its domain is being checked.',
  reconnected: 'Mailbox reconnected.',
  STATE_INVALID: 'The sign-in took too long or was started in another window. Try again.',
  NOT_AVAILABLE: 'This sign-in method is not available on this server.',
  NOT_ALLOWED: 'Your role does not allow connecting mailboxes in this workspace.',
  MAILBOX_NOT_FOUND: 'That mailbox is no longer connected in this workspace.',
  CONSENT_DENIED: 'Access was not granted, so nothing was connected.',
  ADMIN_CONSENT_REQUIRED:
    'Your Microsoft 365 administrator must approve this app before you can connect. Ask them to grant consent, then try again.',
  SCOPE_MISSING:
    'Some permissions were not granted. Connect again and keep every box ticked, including sending email.',
  GMAIL_NOT_ALLOWED:
    'Gmail sign-in is limited to test users for now. Connect Gmail with an app password instead.',
  ACCOUNT_MISMATCH:
    'You signed in with a different account. Reconnect with the account of this mailbox.',
  DUPLICATE: 'This mailbox is already connected in this workspace.',
  QUOTA_EXCEEDED: 'Your plan’s mailbox limit is reached. Disconnect a mailbox or upgrade.',
  TEST_FAILED: 'The connection test failed: the mailbox could not be read. Try again.',
  RATE_LIMITED: 'Several connection attempts in the last minute. Wait a moment and try again.',
  OAUTH_FAILED: 'The sign-in could not be completed. Try again.',
};

/** GET /mailboxes/oauth/providers: which buttons to show (MBX-03 AC1). */
export const MailboxOAuthProvidersSchema = z.object({
  items: z.array(
    z.object({
      provider: MailboxOAuthProviderSchema,
      label: z.string(),
      /** Set up on this server (client id and secret, or fake mode). */
      enabled: z.boolean(),
      /** The signed-in user may use it (Gmail: on the test-user allowlist). */
      allowed: z.boolean(),
      /** Shown under the button, e.g. Gmail's weekly reconnect while in testing mode. */
      notice: z.string().nullable(),
    }),
  ),
});
export type MailboxOAuthProviders = z.infer<typeof MailboxOAuthProvidersSchema>;

export const MailboxOAuthStartQuerySchema = z.strictObject({
  /** Reconnect this mailbox (same account) instead of connecting a new one. */
  mailboxId: z.uuid().optional(),
});
export type MailboxOAuthStartQuery = z.infer<typeof MailboxOAuthStartQuerySchema>;

export const MailboxTestResultSchema = z.object({
  ok: z.boolean(),
  failure: MailboxTestFailureSchema.nullable(),
  mailbox: MailboxSchema,
});
export type MailboxTestResult = z.infer<typeof MailboxTestResultSchema>;

// ---------------------------------------------------------------------------------------------
// Sending domains (MBX-04)

export const DNS_CHECK_STATUSES = ['PASS', 'FAIL', 'MISSING', 'UNKNOWN'] as const;
export const DnsCheckStatusSchema = z.enum(DNS_CHECK_STATUSES);
export type DnsCheckStatusValue = z.infer<typeof DnsCheckStatusSchema>;

export const DNS_RECORD_KINDS = ['SPF', 'DKIM', 'DMARC', 'MX'] as const;
export type DnsRecordKind = (typeof DNS_RECORD_KINDS)[number];

export const DnsProblemSchema = z.object({ code: z.string(), text: z.string() });
export type DnsProblem = z.infer<typeof DnsProblemSchema>;

export const DnsRecordResultSchema = z.object({
  status: DnsCheckStatusSchema,
  /** Records found (TXT values, MX hosts, or `selector: value`). */
  found: z.array(z.string()),
  problems: z.array(DnsProblemSchema),
  advisories: z.array(DnsProblemSchema),
});
export type DnsRecordResult = z.infer<typeof DnsRecordResultSchema>;

/** `sending_domains.check_details`. */
export const DomainCheckDetailsSchema = z.object({
  /** Set for consumer domains (gmail.com, outlook.com, …): the provider manages DNS. */
  managedBy: z.string().nullable(),
  /** The preset whose SPF include and DKIM selectors were checked. */
  preset: MailboxPresetKeySchema.nullable(),
  spf: DnsRecordResultSchema,
  dkim: DnsRecordResultSchema.extend({ selector: z.string().nullable() }),
  dmarc: DnsRecordResultSchema,
  mx: DnsRecordResultSchema,
  schemaVersion: z.literal(1),
});
export type DomainCheckDetails = z.infer<typeof DomainCheckDetailsSchema>;

export const SendingDomainSchema = z.object({
  id,
  domain: z.string(),
  managedBy: z.string().nullable(),
  spfStatus: DnsCheckStatusSchema,
  dkimStatus: DnsCheckStatusSchema,
  dmarcStatus: DnsCheckStatusSchema,
  mxStatus: DnsCheckStatusSchema,
  dmarcPolicy: z.string().nullable(),
  dkimSelectors: z.array(z.string()),
  details: DomainCheckDetailsSchema.nullable(),
  lastCheckedAt: iso.nullable(),
  /** SPF, DKIM and DMARC all pass: campaigns may launch from it (MBX-04 AC2). */
  readyToSend: z.boolean(),
  mailboxCount: z.int(),
  /** The signed-in user may re-check it (owns a mailbox on it, or manages domains). */
  canCheck: z.boolean(),
});
export type SendingDomain = z.infer<typeof SendingDomainSchema>;

export const SendingDomainListSchema = z.object({ items: z.array(SendingDomainSchema) });
export type SendingDomainList = z.infer<typeof SendingDomainListSchema>;

export const DkimSelectorSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9]([a-z0-9-_]{0,61}[a-z0-9])?$/, 'Use letters, digits, - and _ only.');

/** PATCH /sending-domains/:id: extra DKIM selectors to check (07 §9). */
export const UpdateSendingDomainRequestSchema = z.strictObject({
  dkimSelectors: z.array(DkimSelectorSchema).max(10, 'Add at most 10 selectors.'),
});
export type UpdateSendingDomainRequest = z.infer<typeof UpdateSendingDomainRequestSchema>;

/** DKIM selectors always checked (07 §9), after the preset's own and the user's. */
export const COMMON_DKIM_SELECTORS = [
  'google',
  'selector1',
  'selector2',
  'default',
  's1',
  's2',
  'k1',
] as const;
