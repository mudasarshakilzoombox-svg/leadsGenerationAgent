import { z } from 'zod';

// BYOK provider connections (PRD DISC-01, ADR-0044). Keys are write-only: requests carry them,
// responses never do. Only `secretHint` (last 4 characters) is ever returned.

const id = z.uuid();
const iso = z.iso.datetime();

/**
 * Providers a customer can connect with their own key: Hunter (ADR-0047) and Apollo
 * (owner decision 2026-12-07, ADR-0056; offered in real mode only after Apollo's written OK).
 */
export const BYOK_PROVIDER_KEYS = ['hunter', 'apollo'] as const;
export const ByokProviderKeySchema = z.enum(BYOK_PROVIDER_KEYS);
export type ByokProviderKey = z.infer<typeof ByokProviderKeySchema>;

/**
 * Providers called with the platform's own key and paid for in credits (INTEGRATIONS.md §1,
 * ADR-0050): customers never connect these. MillionVerifier verifies emails (owner decision
 * 2026-12-04); Stripe takes our customers' payments (owner decision 2026-12-30, ADR-0069).
 */
export const PLATFORM_PROVIDER_KEYS = ['millionverifier', 'stripe'] as const;
export type PlatformProviderKey = (typeof PLATFORM_PROVIDER_KEYS)[number];

/**
 * Mailbox APIs reached with the mailbox owner's OAuth tokens (MBX-01, MBX-03, ADR-0054): Microsoft
 * Graph and the Gmail API. Connected from the mailbox screens, never from the provider catalog.
 */
export const MAILBOX_PROVIDER_KEYS = ['microsoft_graph', 'google_gmail'] as const;
export type MailboxProviderKey = (typeof MAILBOX_PROVIDER_KEYS)[number];
export type ProviderKey = ByokProviderKey | PlatformProviderKey | MailboxProviderKey;

export const ProviderCategorySchema = z.enum([
  'DATA',
  'VERIFICATION',
  'SEARCH',
  'MAILBOX',
  'CALENDAR',
  'CRM',
  'PAYMENT',
]);
export type ProviderCategory = z.infer<typeof ProviderCategorySchema>;

export const ConnectionStatusSchema = z.enum(['ACTIVE', 'ERROR', 'EXPIRED', 'REVOKED']);
export type ConnectionStatus = z.infer<typeof ConnectionStatusSchema>;

/**
 * An API key as typed or pasted: surrounding whitespace is trimmed; inside, only printable
 * ASCII without spaces (every provider key format we know fits).
 */
export const ApiKeyInputSchema = z
  .string()
  .trim()
  .min(8, 'Enter the full API key.')
  .max(512, 'That key is too long.')
  .regex(/^[\x21-\x7e]+$/, 'An API key has no spaces or special characters.');

export const CreateConnectionRequestSchema = z.strictObject({
  provider: ByokProviderKeySchema,
  apiKey: ApiKeyInputSchema,
});
export type CreateConnectionRequest = z.infer<typeof CreateConnectionRequestSchema>;

export const RotateCredentialsRequestSchema = z.strictObject({ apiKey: ApiKeyInputSchema });
export type RotateCredentialsRequest = z.infer<typeof RotateCredentialsRequestSchema>;

export const ProviderConnectionSchema = z.object({
  id,
  provider: z.string(),
  category: z.string(),
  status: z.string(),
  /** Last 4 characters of the key, or null for connections without an API key. */
  secretHint: z.string().nullable(),
  lastUsedAt: iso.nullable(),
  lastTestedAt: iso.nullable(),
  lastErrorAt: iso.nullable(),
  lastErrorCode: z.string().nullable(),
  /** Sanitised provider message for the last failure (PRD DISC-01 AC2). */
  lastErrorMessage: z.string().nullable(),
  /**
   * The data provider discovery, Find email and Enrich company use (ADR-0056): the one marked
   * default, else the oldest live data key. Exactly one live data connection is flagged.
   */
  isDefault: z.boolean().default(false),
  createdAt: iso,
});
export type ProviderConnection = z.infer<typeof ProviderConnectionSchema>;

export const ProviderCatalogEntrySchema = z.object({
  key: ByokProviderKeySchema,
  name: z.string(),
  category: ProviderCategorySchema,
  description: z.string(),
  /** Where the customer finds their API key. */
  docsUrl: z.string(),
  keyLabel: z.string(),
});
export type ProviderCatalogEntry = z.infer<typeof ProviderCatalogEntrySchema>;

export const ConnectionTestOutcomeSchema = z.enum([
  'OK',
  'AUTH_FAILED',
  'RATE_LIMITED',
  'UNAVAILABLE',
  'FAILED',
]);
export type ConnectionTestOutcome = z.infer<typeof ConnectionTestOutcomeSchema>;

export const ConnectionTestResultSchema = z.object({
  ok: z.boolean(),
  outcome: ConnectionTestOutcomeSchema,
  /** Human-readable result; for failures, the provider's (sanitised) message when it gave one. */
  message: z.string(),
  connection: ProviderConnectionSchema,
});
export type ConnectionTestResult = z.infer<typeof ConnectionTestResultSchema>;

/**
 * Whose data-provider key discovery, Find email and Enrich company use (owner decision
 * 2026-12-06, ADR-0055): the workspace's own key when connected (`BYOK`, 0 credits), otherwise
 * the platform's key (`PLATFORM`, credits per result found), or none (`NONE`).
 */
export const DATA_CREDENTIAL_SOURCES = ['BYOK', 'PLATFORM'] as const;
export const DataCredentialSourceSchema = z.enum(DATA_CREDENTIAL_SOURCES);
export type DataCredentialSource = z.infer<typeof DataCredentialSourceSchema>;

export const DataSourceInfoSchema = z.object({
  source: z.enum(['BYOK', 'PLATFORM', 'NONE']),
  provider: ByokProviderKeySchema,
  providerName: z.string(),
  /** The workspace's own key status when `BYOK` (an `ERROR` key is never replaced silently). */
  status: ConnectionStatusSchema.nullable(),
  /** Credits per contact found (discovery, Find email) when `PLATFORM`; 0 otherwise. */
  creditsPerContact: z.number().int().nonnegative(),
  /** Credits when Enrich company fills at least one field, when `PLATFORM`; 0 otherwise. */
  creditsPerCompany: z.number().int().nonnegative(),
});
export type DataSourceInfo = z.infer<typeof DataSourceInfoSchema>;
