// Read-only dashboard contracts (ADR-0035). The API returns these and the web parses them.
import { z } from 'zod';
import { LAWFUL_BASES } from './lawful-basis.js';
import { CountryPolicyEvaluationSchema } from './country-policy.js';
import { CompanyFactsSchema } from './enrichment.js';
import { LeadScoreCardSchema, TierSchema } from './scoring.js';
import { COUNTRY_CODES } from './country-codes.js';
import { EMPLOYEE_RANGES, INDUSTRIES, SENIORITIES } from './taxonomy.js';
import { iso, id, multi, dateBound, deletedFlag } from './fields.js';
import { EMAIL_STATUSES, ListQuerySchema } from './paging.js';

export const ProvenanceSchema = z.object({
  field: z.string(),
  provider: z.string(),
  sourceType: z.string(),
  lawfulBasis: z.string(),
  retrievedAt: iso,
  observedAt: iso,
});

export const COMPANY_STATUSES = ['ACTIVE', 'EXCLUDED', 'DO_NOT_CONTACT'] as const;
export const CONTACT_STATUSES = ['ACTIVE', 'DO_NOT_CONTACT'] as const;
export const RECORD_SOURCES = ['DISCOVERY', 'IMPORT', 'MANUAL', 'ENRICHMENT'] as const;
export type RecordSource = (typeof RECORD_SOURCES)[number];

export const CompanyItemSchema = z.object({
  id,
  name: z.string(),
  domain: z.string(),
  industry: z.string().nullable(),
  employeeRange: z.string().nullable(),
  hqCountry: z.string().nullable(),
  status: z.enum(COMPANY_STATUSES),
  contactsCount: z.number().int(),
  /** Company enrichment or homepage research is in progress (ADR-0050). */
  enrichmentPending: z.boolean(),
  researchPending: z.boolean(),
  createdAt: iso,
  /** Set in the "Recently deleted" view (restorable for 30 days, ADR-0049). */
  deletedAt: iso.nullable(),
});
export type CompanyItem = z.infer<typeof CompanyItemSchema>;

export const ContactItemSchema = z.object({
  id,
  fullName: z.string().nullable(),
  title: z.string().nullable(),
  seniority: z.string(),
  email: z.string().nullable(),
  emailStatus: z.enum(EMAIL_STATUSES),
  emailVerifiedAt: iso.nullable(),
  /** Verification or email search is in progress (ADR-0050). */
  verificationPending: z.boolean(),
  emailSearchPending: z.boolean(),
  country: z.string().nullable(),
  /** What the recipient country policy means for this contact (CMP-02, ADR-0051). */
  countryPolicy: CountryPolicyEvaluationSchema.pick({ policy: true, status: true, reason: true }),
  status: z.enum(CONTACT_STATUSES),
  source: z.enum(RECORD_SOURCES),
  company: z.object({ id, name: z.string() }).nullable(),
  createdAt: iso,
  deletedAt: iso.nullable(),
});
export type ContactItem = z.infer<typeof ContactItemSchema>;

/** Allowlisted sorts (ADR-0049): newest first by default. */
export const RECORD_SORTS = ['-createdAt', 'createdAt', 'name', '-name'] as const;
export type RecordSort = (typeof RECORD_SORTS)[number];

export const ContactListQuerySchema = ListQuerySchema.extend({
  sort: z.enum(RECORD_SORTS).default('-createdAt'),
  emailStatus: multi(z.enum(EMAIL_STATUSES)),
  status: z.enum(CONTACT_STATUSES).optional(),
  source: multi(z.enum(RECORD_SOURCES)),
  country: multi(z.enum(COUNTRY_CODES)),
  seniority: multi(z.enum(SENIORITIES)),
  /** The contact's company industry and size (PRD DISC-05 AC1). */
  industry: multi(z.enum(INDUSTRIES)),
  employeeRange: multi(z.enum(EMPLOYEE_RANGES)),
  companyId: id.optional(),
  /** Contacts with a lead for this ICP (and, with `tier`, in these tiers). */
  icpId: id.optional(),
  tier: multi(TierSchema),
  createdFrom: dateBound,
  createdTo: dateBound,
  deleted: deletedFlag,
});
export type ContactListQuery = z.infer<typeof ContactListQuerySchema>;

export const CompanyListQuerySchema = ListQuerySchema.extend({
  sort: z.enum(RECORD_SORTS).default('-createdAt'),
  industry: multi(z.enum(INDUSTRIES)),
  employeeRange: multi(z.enum(EMPLOYEE_RANGES)),
  hqCountry: multi(z.enum(COUNTRY_CODES)),
  status: z.enum(COMPANY_STATUSES).optional(),
  createdFrom: dateBound,
  createdTo: dateBound,
  deleted: deletedFlag,
});
export type CompanyListQuery = z.infer<typeof CompanyListQuerySchema>;

export const CompanyDetailSchema = CompanyItemSchema.extend({
  rowVersion: z.number().int(),
  excludedReason: z.string().nullable(),
  websiteUrl: z.string().nullable(),
  description: z.string().nullable(),
  technologies: z.array(z.string()),
  fundingStage: z.string().nullable(),
  employeeCount: z.number().int().nullable(),
  hqRegion: z.string().nullable(),
  hqCity: z.string().nullable(),
  enrichedAt: iso.nullable(),
  contacts: z.array(ContactItemSchema),
  provenance: z.array(ProvenanceSchema),
  /** Homepage facts (ENR-04). */
  research: CompanyFactsSchema,
});
export type CompanyDetail = z.infer<typeof CompanyDetailSchema>;

export const ContactDetailSchema = ContactItemSchema.extend({
  rowVersion: z.number().int(),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  doNotContactReason: z.string().nullable(),
  linkedinUrl: z.string().nullable(),
  timezone: z.string().nullable(),
  lawfulBasis: z.enum(LAWFUL_BASES),
  /** With the country's note and whether the country is unknown. */
  countryPolicy: CountryPolicyEvaluationSchema,
  /** The address or its domain is on the suppression list (CMP-01): never emailed. */
  suppressed: z.boolean(),
  /** The finder's confidence 0-100 when the email was found by a provider (ENR-01). */
  emailConfidence: z.number().int().nullable(),
  /** The latest verifier check (ENR-02 AC2). */
  verification: z
    .object({ provider: z.string(), checkedAt: iso, subStatus: z.string().nullable() })
    .nullable(),
  /** One score card per ICP the contact is a lead for (SCO-02, SCO-03). */
  leads: z.array(LeadScoreCardSchema),
  provenance: z.array(ProvenanceSchema),
  activity: z.array(z.object({ id, type: z.string(), occurredAt: iso })),
});
export type ContactDetail = z.infer<typeof ContactDetailSchema>;
