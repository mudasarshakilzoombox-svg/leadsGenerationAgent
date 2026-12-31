// Read-only dashboard contracts (ADR-0035). The API returns these and the web parses them.
import { z } from 'zod';
import { ProviderCatalogEntrySchema, ProviderConnectionSchema } from './integrations.js';
import { id, iso } from './fields.js';

// ------------------------------------------------------------------------------ account

export const IntegrationsSchema = z.object({
  /** BYOK and other provider connections; never credentials (ADR-0044). */
  providers: z.array(ProviderConnectionSchema),
  /** Providers that can be connected in this environment. */
  catalog: z.array(ProviderCatalogEntrySchema),
  mailboxes: z.array(
    z.object({
      id,
      emailAddress: z.string(),
      provider: z.string(),
      status: z.string(),
      statusReason: z.string().nullable(),
      dailyLimit: z.number().int(),
      lastSyncedAt: iso.nullable(),
    }),
  ),
  calendars: z.array(
    z.object({ id, provider: z.string(), status: z.string(), bookingUrl: z.string().nullable() }),
  ),
  domains: z.array(
    z.object({
      id,
      domain: z.string(),
      spf: z.string(),
      dkim: z.string(),
      dmarc: z.string(),
      mx: z.string(),
      lastCheckedAt: iso.nullable(),
    }),
  ),
});
export type Integrations = z.infer<typeof IntegrationsSchema>;
