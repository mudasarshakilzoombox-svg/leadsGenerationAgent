import { z } from 'zod';
import { MailboxPresetKeySchema } from './mailbox-view.js';
import { id, iso } from './fields.js';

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
